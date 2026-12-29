import { describe, expect, test } from "bun:test";
import { inflateRawSync } from "node:zlib";
import { basketLink, createBasketProducts } from "../browser/s-kaupat-basket.ts";
import type { ShoppingList } from "../browser/s-ostoslista.ts";
import { type BasketSource, linkOfList } from "./basket-link.ts";

function contents(url: string | null): string[] {
	const packed = decodeURIComponent(
		(url ?? "").replace("https://www.s-kaupat.fi/ostoskoriin/", ""),
	);
	const query = inflateRawSync(Buffer.from(packed, "base64")).toString("utf8");
	return new URLSearchParams(query).getAll("id");
}

type Item = ShoppingList["items"][number];
const product = (ean: string, over: Partial<Item> = {}): Item => ({
	id: `item-${ean}`,
	name: `Product ${ean}`,
	ean,
	quantity: 1,
	quantityUnit: "KPL",
	...over,
});

function source(items: Item[], known: string[], unit = "KPL") {
	const asked: string[][] = [];
	const from: BasketSource = {
		list: async (id) => ({
			id,
			name: "Invented",
			shared: false,
			permissions: [],
			modifiedAt: "2026-01-01T00:00:00Z",
			store: { id: "1" },
			items,
		}),
		products: async (_store, eans) => {
			asked.push(eans);
			return eans
				.filter((ean) => known.includes(ean))
				.map((ean) => ({ ean, sokId: `s${ean}`, basicQuantityUnit: unit }));
		},
	};
	return { from, asked };
}

describe("basketLink", () => {
	test("writes each product as the site does", () => {
		const url = basketLink([
			{ sokId: "100", quantity: 2, unit: "KPL" },
			{ sokId: "2_00", quantity: 0.30000000000000004, unit: "KG" },
			{ sokId: "300", quantity: 1, unit: null },
		]);
		expect(contents(url)).toEqual(["100_2_KPL", "2%5f00_0.3_KG", "300_1"]);
	});

	test("is one path segment, whatever base64 gives", () => {
		const lines = Array.from({ length: 80 }, (_, i) => ({
			sokId: `${i * 7919}`,
			quantity: i + 1,
			unit: "KPL",
		}));
		const path = basketLink(lines).replace("https://www.s-kaupat.fi/ostoskoriin/", "");
		expect(path).toMatch(/^[A-Za-z0-9%]+$/);
		expect(contents(basketLink(lines))).toHaveLength(80);
	});
});

describe("linkOfList", () => {
	test("says what the link cannot carry", async () => {
		const { from } = source(
			[
				product("11111111", { quantity: 3 }),
				product("22222222"),
				product("33333333", { quantity: 0.5, quantityUnit: "KG" }),
				{ id: "t", name: "apples" },
			],
			["11111111", "33333333"],
		);
		const result = await linkOfList("l", from);
		expect(contents(result.url)).toEqual(["s11111111_3_KPL"]);
		expect(result.leftOut).toEqual([
			{ name: "Product 22222222", reason: "not_in_web_store" },
			{ name: "Product 33333333", reason: "sold_in_another_unit" },
			{ name: "apples", reason: "text_only" },
		]);
	});

	test("skips what is collected and adds up a product that is there twice", async () => {
		const { from, asked } = source(
			[
				product("11111111", { quantity: 2 }),
				product("11111111", { quantity: 1 }),
				product("22222222", { collected: true }),
			],
			["11111111", "22222222"],
		);
		const result = await linkOfList("l", from);
		expect(asked).toEqual([["11111111"]]);
		expect(contents(result.url)).toEqual(["s11111111_3_KPL"]);
		expect(result.collectedSkipped).toBe(1);
	});

	test("takes the product of a text item that has one", async () => {
		const item = { id: "t", name: "milk", products: [{ ean: "11111111", quantity: 2 }] };
		const result = await linkOfList("l", source([item], ["11111111"]).from);
		expect(contents(result.url)).toEqual(["s11111111_2_KPL"]);
	});

	test("gives no link for a list without products, and asks nothing", async () => {
		const { from, asked } = source([{ id: "t", name: "apples" }], []);
		const result = await linkOfList("l", from);
		expect(result.url).toBeNull();
		expect(asked).toEqual([]);
	});
});

describe("createBasketProducts", () => {
	test("asks fifty at a time, without a login, and passes over gaps", async () => {
		const bodies: { variables: { eans: string[] } }[] = [];
		const lookup = createBasketProducts(async (_url, init) => {
			expect(new Headers(init.headers).has("authorization")).toBe(false);
			bodies.push(JSON.parse(String(init.body)));
			return Response.json({
				data: { store: { products: { items: [null, { ean: "1", sokId: "9" }] } } },
			});
		});
		const found = await lookup(
			"1",
			Array.from({ length: 60 }, (_, i) => `${i}`),
		);
		expect(bodies.map((b) => b.variables.eans.length)).toEqual([50, 10]);
		expect(found).toHaveLength(2);
	});

	test("an error is an error, not an empty store", async () => {
		const lookup = createBasketProducts(async () =>
			Response.json({ data: null, errors: [{ extensions: { code: "BAD" } }] }),
		);
		expect(lookup("1", ["1"])).rejects.toThrow("GetBasketProducts failed");
	});
});
