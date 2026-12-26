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
import { helsinkiTodayDate, shiftDate } from "../date-range.ts";
import type { ReceiptItem } from "../receipt-text.ts";
import { saveCategories } from "../store/categories.ts";
import { listUnnamedProducts } from "../store/readable-names.ts";
import { closeDb, saveReceiptDetail, upsertReceiptSummary } from "../store/receipts-db.ts";
import { registerOftenBoughtTools } from "./often-bought.ts";

const daysAgo = (days: number): string => shiftDate(helsinkiTodayDate(), -days);

let dir: string;

beforeEach(() => {
	dir = join(tmpdir(), `muona-categories-tool-test-${randomUUID()}`);
	mkdirSync(dir);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	forgetAccounts();
	storeReceipt("1_1", daysAgo(3), [
		item("RASV MAITO", 1.1),
		item("KYNTTILÄ", 2),
		item("PULLOPANTTI", 0.2),
	]);
	storeReceipt("1_2", daysAgo(10), [item("RASV MAITO", 1.1), item("KYNTTILÄ", 2)]);
	storeReceipt("1_3", daysAgo(20), [item("FETTFRI MJÖLK", 1.2), item("KYNTTILÄ", 2)]);
	storeReceipt("lidl_1", daysAgo(30), [item("Maito rasvaton", 0.99)], "lidl");
	storeReceipt("1_4", daysAgo(90), [item("RASV MAITO", 1.1)]);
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
	registerOftenBoughtTools(server);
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

const milk = { fi: "Rasvaton maito", sv: "Fettfri mjölk" };
const product = { ean: "6400000000017", storeName: "Testi rasvaton maito 1 l" };
const set = (products: Record<string, unknown>[], source = "user") =>
	call("set_product_names", { products, source });

describe("get_often_bought", () => {
	test("unnamed products go by their printed names, each on its own", async () => {
		expect(await call("get_often_bought")).toMatchObject({
			total: 1,
			products: [{ name: "KYNTTILÄ", times: 3, ean: null, storeName: null }],
		});
	});

	test("one product's names are counted together, by EAN or by readable name", async () => {
		await set([
			{ name: "rasv maito", ...milk, ...product },
			{ name: "FETTFRI MJÖLK", ...milk, ...product },
		]);
		expect(await call("get_often_bought", { language: "sv" })).toMatchObject({
			products: [
				{
					name: "Fettfri mjölk",
					printed: ["FETTFRI MJÖLK", "RASV MAITO"],
					times: 3,
					lastDate: daysAgo(3),
					...product,
				},
				{ name: "KYNTTILÄ", times: 3 },
			],
		});
		await set([
			{ name: "RASV MAITO", ...milk },
			{ name: "FETTFRI MJÖLK", ...milk },
			{ name: "Maito rasvaton", fi: "rasvaton maito", sv: "Fettfri mjölk" },
		]);
		expect(await call("get_often_bought", { language: "en", minTimes: 4 })).toMatchObject({
			products: [{ times: 4, chains: ["lidl", "s-ryhma"], ean: null }],
		});
	});

	test("categories can be left out, and older purchases asked for", async () => {
		saveCategories([{ name: "KYNTTILÄ", category: "household" }], "user");
		expect(await call("get_often_bought", { leaveOut: ["household"] })).toMatchObject({ total: 0 });
		expect(await call("get_often_bought", { leaveOut: ["household"], days: 100 })).toMatchObject({
			products: [{ name: "RASV MAITO", times: 3 }],
		});
	});
});

describe("set_product_names", () => {
	test("a model's name never replaces a user's", async () => {
		await set([{ name: "RASV MAITO", ...milk }]);
		expect(
			await set([{ name: "RASV MAITO", fi: "Muu", sv: "Annan", ...product }], "model"),
		).toEqual({ saved: 0, keptUserChoices: ["RASV MAITO"] });
	});

	test("an unknown name, a name twice or an EAN alone writes nothing", async () => {
		const good = { name: "KYNTTILÄ", fi: "Kynttilä", sv: "Ljus" };
		for (const bad of [
			{ name: "EI OLE", ...milk },
			{ name: "kynttilä", ...milk },
			{ name: "RASV MAITO", ...milk, ean: product.ean },
		]) {
			expect(
				(await callRaw("set_product_names", { products: [good, bad], source: "user" })).isError,
			).toBe(true);
		}
		expect(await call("get_often_bought")).toMatchObject({ products: [{ name: "KYNTTILÄ" }] });
	});
});

test("what is worth a name: bought three times in a year, with the usual price, and not named yet", async () => {
	expect(listUnnamedProducts(helsinkiTodayDate())).toEqual([
		{ name: "KYNTTILÄ", chain: "s-ryhma", times: 3, price: 2, unit: "KPL" },
		{ name: "RASV MAITO", chain: "s-ryhma", times: 3, price: 1.1, unit: "KPL" },
	]);
	await set([{ name: "RASV MAITO", ...milk }]);
	expect(listUnnamedProducts(helsinkiTodayDate()).map(({ name }) => name)).toEqual(["KYNTTILÄ"]);
});
