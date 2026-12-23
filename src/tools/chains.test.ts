import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { forgetAccounts } from "../accounts.ts";
import type { ReceiptChain } from "../chain.ts";
import { importKReceipts } from "../k-group/import.ts";
import { kReceiptText } from "../k-group/test-fakes.ts";
import {
	closeDb,
	getReceipt,
	listReceiptsMissingDetail,
	reparseStored,
	saveReceiptDetail,
	upsertReceiptSummary,
} from "../store/receipts-db.ts";
import { reparseAfterUpdate } from "../store/reparse.ts";
import { closeSettingsDb } from "../store/settings.ts";
import { registerHistoryTools } from "./history.ts";
import { registerPurchasedItemsTool } from "./purchased-items.ts";

let dir: string;

beforeEach(() => {
	dir = join(tmpdir(), `muona-chains-test-${randomUUID()}`);
	mkdirSync(dir);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	forgetAccounts();
});

afterEach(() => {
	closeDb();
	closeSettingsDb();
	forgetAccounts();
	rmSync(dir, { recursive: true, force: true });
	delete process.env.MUONA_DB_PATH;
});

function store(receiptId: string, chain: ReceiptChain, name: string, total: number): void {
	upsertReceiptSummary(
		{
			receiptId,
			placeOfBusinessCode: "",
			placeOfBusinessName: chain === "lidl" ? "Lidl Testilä" : "S-market Testilä",
			transactionStart: "2026-08-03T10:00:00+03:00",
			totalAmount: total,
		},
		"main",
		chain,
	);
	const items = [{ name, total, notes: [] }];
	saveReceiptDetail(receiptId, "teksti", { items, total, storeHeader: null, unparsedLines: [] });
}

const TextResultSchema = z.object({ content: z.array(z.object({ text: z.string() })).min(1) });

async function call(name: string, args: Record<string, unknown>) {
	const server = new McpServer({ name: "test", version: "0" });
	registerHistoryTools(server);
	registerPurchasedItemsTool(server);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "chains-test", version: "0" });
	await client.connect(clientTransport);
	const result = TextResultSchema.parse(await client.callTool({ name, arguments: args }));
	await client.close();
	return z.looseObject({}).parse(JSON.parse(result.content[0]?.text ?? ""));
}

const august = { startDate: "2026-08-01", endDate: "2026-08-31" };

test("the history covers both chains, says which, and can be cut to one", async () => {
	store("1_1", "s-ryhma", "Banaani", 2);
	store("lidl-1", "lidl", "Banaani", 1);

	const found = await call("search_purchases", { query: "banaani", chain: "lidl" });
	expect(found).toMatchObject({ count: 1, items: [{ receiptId: "lidl-1", chain: "lidl" }] });
	expect(await call("search_purchases", { query: "banaani" })).toMatchObject({ count: 2 });

	expect(await call("purchase_history_stats", {})).toMatchObject({
		receiptCount: 2,
		totalAmountSum: 3,
		byChain: [
			{ chain: "s-ryhma", totalAmountSum: 2 },
			{ chain: "lidl", totalAmountSum: 1 },
		],
	});
	const lidl = await call("purchase_history_stats", { chain: "lidl" });
	expect(lidl).toMatchObject({ chain: "lidl", receiptCount: 1 });
	expect(lidl).not.toHaveProperty("byChain");

	const products = await call("get_purchased_items", august);
	expect(products).toMatchObject({ purchasesTotal: 3 });
	expect(
		z
			.array(z.array(z.unknown()))
			.parse(products.rows)
			.map((row) => row.at(-1)),
	).toEqual(["s-ryhma", "lidl"]);
	expect(
		await call("get_purchased_items", { ...august, view: "lines", chain: "lidl" }),
	).toMatchObject({ chain: "lidl", purchases: 1, columns: expect.arrayContaining(["chain"]) });
});

test("a history of the S-group alone has no chain column", async () => {
	store("1_1", "s-ryhma", "Banaani", 2);
	expect((await call("get_purchased_items", august)).columns).not.toContain("chain");
	expect(await call("purchase_history_stats", {})).not.toHaveProperty("byChain");
});

test("the S-group's sync and parser leave Lidl receipts alone", () => {
	store("1_1", "s-ryhma", "Banaani", 2);
	store("lidl-1", "lidl", "Banaani", 1);
	const missing = { placeOfBusinessCode: "", placeOfBusinessName: "X", totalAmount: 1 };
	const transactionStart = "2026-08-04T10:00:00+03:00";
	upsertReceiptSummary({ ...missing, receiptId: "lidl-2", transactionStart }, "main", "lidl");
	expect(listReceiptsMissingDetail()).toEqual([]);
	expect(listReceiptsMissingDetail(undefined, "main", "lidl")).toEqual(["lidl-2"]);

	const empty = { items: [], total: null, storeHeader: null, unparsedLines: [] };
	expect(reparseStored(() => empty).reparsed).toBe(1);
	expect(getReceipt("lidl-1")).toMatchObject({ parserOk: true, items: [{ name: "Banaani" }] });
});

test("K-ryhmä's receipts are in the history, deposits and discounts apart", async () => {
	process.env.MUONA_K_RECEIPTS_DIR = dir;
	try {
		const file = join(dir, "Kuitti_K-1.pdf");
		writeFileSync(file, kReceiptText({ date: "3.8.2026" }));
		utimesSync(file, 1, 1);
		await importKReceipts({ toText: (path) => Bun.file(path).text() });

		expect(await call("get_purchased_items", { ...august, chain: "k-ryhma" })).toMatchObject({
			purchasesTotal: 34.78,
			productsTotal: 38.05,
			otherLines: { deposit: { lines: 1, total: 0.15 }, discount: { lines: 1, total: -3.42 } },
		});
		expect(await call("purchase_history_stats", { chain: "k-ryhma" })).toMatchObject({
			receiptCount: 1,
			parserMismatchCount: 0,
		});
		expect(await call("search_purchases", { query: "lohi" })).toMatchObject({
			items: [{ chain: "k-ryhma", quantity: 0.334, unit: "KG" }],
		});

		const id = "k-1234567-8-20260803-K003-M012345-6789";
		const before = getReceipt(id)?.items;
		expect(listReceiptsMissingDetail()).toEqual([]);
		expect(reparseAfterUpdate()).toBe(true);
		expect(getReceipt(id)).toMatchObject({ parserOk: true, items: before });
	} finally {
		delete process.env.MUONA_K_RECEIPTS_DIR;
	}
});
