import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import {
	type BasketLine,
	basketLink,
	basketProducts,
	type ProductLookup,
} from "../browser/s-kaupat-basket.ts";
import type { ShoppingList } from "../browser/s-ostoslista.ts";
import { shoppingListApi } from "../browser/s-ostoslista-lists.ts";
import { READ } from "./annotations.ts";
import { ok, run } from "./tool-result.ts";

export type BasketSource = {
	list(id: string): Promise<ShoppingList>;
	products: ProductLookup;
};

const live: BasketSource = {
	list: (id) => shoppingListApi.fetchShoppingList(id),
	products: basketProducts,
};

type LeftOut = {
	name: string;
	reason: "text_only" | "not_in_web_store" | "sold_in_another_unit";
};

export async function linkOfList(listId: string, source: BasketSource) {
	const list = await source.list(listId);
	// What is collected is in the trolley already.
	const open = list.items.filter((item) => !item.collected);
	const wanted = open.map((item) => ({
		name: item.name,
		ean: item.ean ?? item.products?.[0]?.ean ?? null,
		quantity: item.quantity ?? item.products?.[0]?.quantity ?? 1,
		unit: item.quantityUnit ?? null,
	}));

	const eans = [...new Set(wanted.flatMap(({ ean }) => ean ?? []))];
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

	const included = [...lines.values()];
	return {
		listId: list.id,
		name: list.name,
		url: included.length > 0 ? basketLink(included) : null,
		includedCount: included.length,
		included: included.map(({ name, quantity, unit }) => ({ name, quantity, unit })),
		leftOut,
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
				"changed by this: the user opens the link where they shop, presses 'Lisää kaikki " +
				"ostoskoriin', and orders there. To add to a placed order: fill the basket with the link " +
				"first, then open the order there, choose to edit it, let the site add the basket's " +
				"products, and save the changes. Collected items are skipped. `leftOut` names what the link " +
				"cannot carry, for the user to add by hand: text_only (an item without a product), " +
				"not_in_web_store, or sold_in_another_unit (e.g. kilos on the list, pieces in the store). " +
				"Always tell the user what was left out. url is null when nothing could be included. The " +
				"link holds only product numbers and amounts, not the list or who made it. Prices and stock " +
				"are those of the store the user orders from, not the list's.",
			inputSchema: z.object({
				listId: z.string().min(1).describe("List id from get_shopping_lists"),
			}),
		},
		async ({ listId }) =>
			run("Error making a basket link", async () => ok(await linkOfList(listId, source))),
	);
}
