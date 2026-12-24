import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { forgetAccounts } from "../accounts.ts";
import type { ReceiptChain } from "../chain.ts";
import type { ReceiptItem } from "../receipt-text.ts";
import { CATEGORY_IDS } from "../store/categories.ts";
import { closeDb, saveReceiptDetail, upsertReceiptSummary } from "../store/receipts-db.ts";
import { registerCategoryTools } from "./categories.ts";
import { registerHistoryTools } from "./history.ts";
import { registerPurchasedItemsTool } from "./purchased-items.ts";

let dir: string;

beforeEach(() => {
	dir = join(tmpdir(), `muona-categories-tool-test-${randomUUID()}`);
	mkdirSync(dir);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	forgetAccounts();
	storeReceipt("1_1", "2026-08-03", [
		item("LEIPÄ", 1.35),
		item("PESUAINE", 4.2),
		item("OUTO TUOTE", 2),
		item("PULLOPALAUTUS", -0.6),
	]);
	storeReceipt("1_2", "2026-08-12", [item("LEIPÄ", 1.35), item("ALENNUS", -0.5)]);
	storeReceipt("lidl_1", "2026-08-13", [item("Leipä", 0.99)], "lidl");
});

afterEach(() => {
	closeDb();
	forgetAccounts();
	rmSync(dir, { recursive: true, force: true });
	delete process.env.MUONA_DB_PATH;
});

const item = (name: string, total: number): ReceiptItem => ({ name, total, notes: [] });

function storeReceipt(
	id: string,
	day: string,
	items: ReceiptItem[],
	chain: ReceiptChain = "s-ryhma",
): void {
	const total = Math.round(items.reduce((sum, i) => sum + i.total, 0) * 100) / 100;
	upsertReceiptSummary(
		{
			receiptId: id,
			placeOfBusinessCode: "1",
			placeOfBusinessName: "Testikauppa",
			transactionStart: `${day}T10:00:00+03:00`,
			totalAmount: total,
		},
		"main",
		chain,
	);
	saveReceiptDetail(id, "teksti", { items, total, storeHeader: null, unparsedLines: [] });
}

const TextResultSchema = z.object({
	content: z.array(z.object({ text: z.string() })).min(1),
	isError: z.boolean().optional(),
});

async function callRaw(name: string, args: Record<string, unknown>) {
	const server = new McpServer({ name: "test", version: "0" });
	registerCategoryTools(server);
	registerHistoryTools(server);
	registerPurchasedItemsTool(server);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "categories-test", version: "0" });
	await client.connect(clientTransport);
	const result = TextResultSchema.parse(await client.callTool({ name, arguments: args }));
	await client.close();
	return { text: result.content[0]?.text ?? "", isError: result.isError === true };
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
	const { text, isError } = await callRaw(name, args);
	if (isError) throw new Error(text);
	return JSON.parse(text);
}

const set = (categories: Record<string, string>, source = "user") =>
	call("set_product_categories", {
		products: Object.entries(categories).map(([name, category]) => ({ name, category })),
		source,
	});

const august = { startDate: "2026-08-01", endDate: "2026-08-31" };

const FiguresSchema = z.object({
	purchasesTotal: z.number(),
	productsTotal: z.number(),
	foodTotals: z.object({ food: z.number(), notFood: z.number(), unknown: z.number() }),
	byCategory: z.record(z.string(), z.looseObject({ total: z.number() })),
	otherLines: z.record(z.string(), z.object({ total: z.number() })),
	rows: z.array(z.array(z.unknown())),
});
const purchased = async (args: Record<string, unknown> = {}) =>
	FiguresSchema.parse(await call("get_purchased_items", { ...august, ...args }));

describe("get_uncategorised_products", () => {
	test("names in any case are one product; what is no product is not there", async () => {
		expect(await call("get_uncategorised_products")).toEqual({
			total: 3,
			products: [
				{ name: "LEIPÄ", chains: ["s-ryhma", "lidl"], times: 3 },
				{ name: "OUTO TUOTE", chains: ["s-ryhma"], times: 1 },
				{ name: "PESUAINE", chains: ["s-ryhma"], times: 1 },
			],
		});
	});

	test("categorised ones drop out, and the limit leaves the count whole", async () => {
		await set({ LEIPÄ: "bread" }, "model");
		expect(await call("get_uncategorised_products", { limit: 1 })).toEqual({
			total: 2,
			products: [{ name: "OUTO TUOTE", chains: ["s-ryhma"], times: 1 }],
		});
	});
});

describe("set_product_categories", () => {
	test("a user's category stays when a model says otherwise, not the other way round", async () => {
		await set({ LEIPÄ: "pantry" }, "model");
		expect(await set({ " leipä ": "bread" })).toEqual({ saved: 1, keptUserChoices: [] });
		expect(await set({ LEIPÄ: "pantry", PESUAINE: "household" }, "model")).toEqual({
			saved: 1,
			keptUserChoices: ["LEIPÄ"],
		});
		expect((await purchased()).byCategory).toHaveProperty("bread");
	});

	test.each([
		["an unknown name", { LEIPÄ: "bread", LEIVÄT: "bread" }, '"LEIVÄT"'],
		["two categories for one name", { LEIPÄ: "bread", leipä: "pantry" }, "two categories"],
		["a category not listed", { LEIPÄ: "bread", PESUAINE: "soap" }, "category"],
		["unknown, which is no category to set", { LEIPÄ: "unknown" }, "category"],
	])("%s is an error, and nothing is written", async (_, categories, message) => {
		await expect(set(categories)).rejects.toThrow(message);
		expect(await call("get_uncategorised_products")).toMatchObject({ total: 3 });
	});

	test("a receipt that comes later has the category at once", async () => {
		await set({ LEIPÄ: "bread" }, "model");
		storeReceipt("1_3", "2026-08-20", [item("LEIPÄ", 3)]);
		expect((await purchased()).foodTotals.food).toBe(6.69);
	});
});

describe("food in get_purchased_items", () => {
	test("nothing is food before it is categorised", async () => {
		expect((await purchased()).foodTotals).toEqual({ food: 0, notFood: 0, unknown: 9.89 });
	});

	test("the parts add up to the products, and with the other lines to the purchases", async () => {
		await set({ LEIPÄ: "bread", PESUAINE: "household" });
		const { foodTotals, byCategory, otherLines, ...all } = await purchased();
		expect(foodTotals).toEqual({ food: 3.69, notFood: 4.2, unknown: 2 });
		expect(byCategory).toMatchObject({
			household: { food: false, products: 1, total: 4.2 },
			bread: { food: true, products: 2, total: 3.69 },
			unknown: { food: null, products: 1, total: 2 },
		});
		const sum = (parts: { total: number }[]) => parts.reduce((s, { total }) => s + total, 0);
		expect(sum(Object.values(byCategory))).toBeCloseTo(all.productsTotal, 2);
		expect(all.productsTotal + sum(Object.values(otherLines))).toBeCloseTo(all.purchasesTotal, 2);
	});

	test.each([
		["food", ["LEIPÄ", "Leipä"]],
		["not_food", ["PESUAINE"]],
		["household", ["PESUAINE"]],
		["unknown", ["OUTO TUOTE"]],
		["pets", []],
	])("the filter %s picks the rows and leaves the figures", async (category, names) => {
		await set({ LEIPÄ: "bread", PESUAINE: "household" });
		const { rows, ...figures } = await purchased({ category });
		expect(rows.map(([name]) => name).sort()).toEqual([...names].sort());
		const { rows: _, ...unfiltered } = await purchased();
		expect(figures).toEqual(unfiltered);
	});

	test("a filtered view of the lines has products only", async () => {
		const { rows } = await purchased({ category: "unknown", view: "lines" });
		expect(rows).toHaveLength(5);
	});
});

test("search_purchases gives products their category and other lines none", async () => {
	await set({ LEIPÄ: "bread" });
	const found = z
		.object({ items: z.array(z.object({ name: z.string(), category: z.string().optional() })) })
		.parse(await call("search_purchases"));
	expect(new Map(found.items.map(({ name, category }) => [name, category]))).toEqual(
		new Map([
			["Leipä", "bread"],
			["LEIPÄ", "bread"],
			["ALENNUS", undefined],
			["PESUAINE", "unknown"],
			["OUTO TUOTE", "unknown"],
			["PULLOPALAUTUS", undefined],
		]),
	);
});

test("the README names every category", async () => {
	const readme = await Bun.file(join(import.meta.dirname, "..", "..", "README.md")).text();
	expect(CATEGORY_IDS.filter((id) => !readme.includes(`\`${id}\``))).toEqual([]);
});
