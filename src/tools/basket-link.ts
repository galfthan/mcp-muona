import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { configuredAccounts } from "../accounts.ts";
import {
	type BasketLine,
	basketLink,
	basketProducts,
	type ProductLookup,
} from "../browser/s-kaupat-basket.ts";
import { deliveryKey, fetchOpenOrders, type OpenOrder } from "../browser/s-kaupat-orders.ts";
import type { ShoppingList } from "../browser/s-ostoslista.ts";
import { shoppingListApi } from "../browser/s-ostoslista-lists.ts";
import { accountLogger } from "../logger.ts";
import { accountField } from "./accounts.ts";
import { READ } from "./annotations.ts";
import { ok, run } from "./tool-result.ts";

export type BasketSource = {
	list(id: string): Promise<ShoppingList>;
	products: ProductLookup;
	accounts(): string[];
	orders(account: string): Promise<OpenOrder[]>;
};

const live: BasketSource = {
	list: (id) => shoppingListApi.fetchShoppingList(id),
	products: basketProducts,
	accounts: () => configuredAccounts().map(({ key }) => key),
	// Not the cached reader: an order saved a moment ago is just what matters here.
	orders: (account) => fetchOpenOrders(account),
};

type LeftOut = {
	name: string;
	reason: "text_only" | "not_in_web_store" | "sold_in_another_unit";
};

type PlacedOrder = { account: string; order: OpenOrder };

// The next order that can still be changed. An account that cannot be asked
// only makes the answer less sure: the link works without it.
async function changeableOrder(source: BasketSource) {
	let checked = true;
	const answers = await Promise.all(
		source.accounts().map(async (account): Promise<PlacedOrder[]> => {
			try {
				return (await source.orders(account)).map((order) => ({ account, order }));
			} catch (err) {
				accountLogger(account).warn({ err }, "Open orders not read for a basket link");
				checked = false;
				return [];
			}
		}),
	);
	const [placed] = answers
		.flat()
		.filter(({ order }) => order.canStillChange)
		.sort((a, b) => deliveryKey(a.order).localeCompare(deliveryKey(b.order)));
	// Its lines unread: what is missing from it is not known.
	if (placed && !placed.order.contents) return { placed: null, checked: false };
	return { placed: placed ?? null, checked };
}

export async function linkOfList(listId: string, onlyMissing: boolean, source: BasketSource) {
	const [list, { placed, checked }] = await Promise.all([
		source.list(listId),
		onlyMissing ? changeableOrder(source) : { placed: null, checked: null },
	]);
	const ordered = placed?.order.contents?.lines ?? [];
	// What is collected is in the trolley already.
	const open = list.items.filter((item) => !item.collected);
	const wanted = open.map((item) => ({
		name: item.name,
		ean: item.ean ?? item.products?.[0]?.ean ?? null,
		quantity: item.quantity ?? item.products?.[0]?.quantity ?? 1,
		unit: item.quantityUnit ?? null,
	}));

	const eans = [...new Set([...wanted, ...ordered].flatMap(({ ean }) => ean ?? []))];
	const storeId = list.store?.id ?? list.storeId;
	if (eans.length > 0 && !storeId)
		throw new Error("The list has no store to look its products up in.");
	const found = storeId && eans.length > 0 ? await source.products(storeId, eans) : [];
	const byEan = new Map(found.map((product) => [product.ean, product]));

	const lines = new Map<string, BasketLine & { name: string }>();
	const leftOut: LeftOut[] = [];
	for (const { name, ean, quantity, unit } of wanted) {
		const product = ean ? byEan.get(ean) : undefined;
		if (!ean) leftOut.push({ name, reason: "text_only" });
		else if (!product) leftOut.push({ name, reason: "not_in_web_store" });
		// The link's number is in the web store's unit: 0.5 KG must not become half a piece.
		else if (unit && product.basicQuantityUnit && unit !== product.basicQuantityUnit)
			leftOut.push({ name, reason: "sold_in_another_unit" });
		else {
			const before = lines.get(product.sokId);
			lines.set(product.sokId, {
				name,
				sokId: product.sokId,
				quantity: quantity + (before?.quantity ?? 0),
				unit: product.basicQuantityUnit ?? unit,
			});
		}
	}

	// By the web store's own number, or else by its own name: it has the same
	// product under several numbers, and may deliver another than the list has.
	const sameName = (text: string) => text.trim().toLowerCase();
	const idByName = new Map<string, string>();
	for (const { ean } of wanted) {
		const product = ean ? byEan.get(ean) : undefined;
		if (product?.name && lines.has(product.sokId)) {
			idByName.set(sameName(product.name), product.sokId);
		}
	}
	const have = new Map<string, number>();
	for (const { ean, name, quantity } of ordered) {
		const product = ean ? byEan.get(ean) : undefined;
		const id =
			product && lines.has(product.sokId)
				? product.sokId
				: idByName.get(sameName(product?.name ?? name));
		if (id) have.set(id, (have.get(id) ?? 0) + quantity);
	}
	const included: (BasketLine & { name: string })[] = [];
	const alreadyOrdered: { name: string; quantity: number }[] = [];
	for (const line of lines.values()) {
		const already = have.get(line.sokId) ?? 0;
		const missing = Math.round((line.quantity - already) * 1000) / 1000;
		if (already > 0) alreadyOrdered.push({ name: line.name, quantity: already });
		if (missing > 0) included.push({ ...line, quantity: missing });
	}
	return {
		listId: list.id,
		name: list.name,
		url: included.length > 0 ? basketLink(included) : null,
		includedCount: included.length,
		included: included.map(({ name, quantity, unit }) => ({ name, quantity, unit })),
		leftOut,
		// Null: not asked. False: some order may be unknown, and its products in the link again.
		ordersChecked: checked,
		order: placed
			? {
					...accountField(placed.account),
					orderNumber: placed.order.orderNumber,
					delivery: placed.order.delivery,
					changeDeadline: placed.order.changeDeadline,
				}
			: null,
		alreadyOrdered,
		collectedSkipped: list.items.length - open.length,
	};
}

export function registerBasketLinkTool(server: McpServer, source: BasketSource = live): void {
	server.registerTool(
		"get_basket_link",
		{
			title: "S-kaupat: a shopping list as a basket link",
			annotations: READ,
			description:
				"Turn an S-ostoslista shopping list into a link to s-kaupat.fi, S-ryhmä's web store, that " +
				"shows the list's products with a button that puts them all in the basket. Use it when the " +
				"user wants to order a list, or to add it to an order already placed. Nothing is ordered or " +
				"changed by this. When an order can still be changed, only what is missing from it is in the " +
				"link (`order`, `alreadyOrdered`), so a list can grow after it was ordered; onlyMissing " +
				"false gives the whole list. The user opens the link where they shop, presses 'Lisää kaikki " +
				"ostoskoriin', and orders there. To add to a placed order: fill the basket with the link " +
				"first, then open the order there, choose to edit it, let the site add the basket's " +
				"products, and save the changes: until it is saved, a second link brings the same products " +
				"again, as a basket cannot be seen from here. With ordersChecked false tell the user that " +
				"the open orders could not be read. Collected items are skipped. `leftOut` names what the link " +
				"cannot carry, for the user to add by hand: text_only (an item without a product), " +
				"not_in_web_store, or sold_in_another_unit (e.g. kilos on the list, pieces in the store). " +
				"Always tell the user what was left out. url is null when nothing is left to include. The " +
				"link holds only product numbers and amounts, not the list or who made it. Prices and stock " +
				"are those of the store the user orders from, not the list's.",
			inputSchema: z.object({
				listId: z.string().min(1).describe("List id from get_shopping_lists"),
				onlyMissing: z
					.boolean()
					.default(true)
					.describe("Leave out what the user's next changeable order already has"),
			}),
		},
		async ({ listId, onlyMissing }) =>
			run("Error making a basket link", async () =>
				ok(await linkOfList(listId, onlyMissing, source)),
			),
	);
}
