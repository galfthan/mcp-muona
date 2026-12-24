import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { forgetAccounts } from "../accounts.ts";
import { shiftDate } from "../date-range.ts";
import type { ReceiptItem } from "../receipt-text.ts";
import { closeDb, saveReceiptDetail, upsertReceiptSummary } from "../store/receipts-db.ts";
import { registerPurchasedItemsTool } from "./purchased-items.ts";

let dir: string;

beforeEach(() => {
	dir = join(tmpdir(), `muona-items-tool-test-${randomUUID()}`);
	mkdirSync(dir);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	forgetAccounts();
});

afterEach(() => {
	closeDb();
	forgetAccounts();
	rmSync(dir, { recursive: true, force: true });
	delete process.env.MUONA_DB_PATH;
});

const item = (name: string, total: number, rest: Partial<ReceiptItem> = {}): ReceiptItem => ({
	name,
	total,
	notes: [],
	...rest,
});

function storeReceipt(id: string, day: string, items: ReceiptItem[], account = "main"): void {
	const total = Math.round(items.reduce((sum, i) => sum + i.total, 0) * 100) / 100;
	upsertReceiptSummary(
		{
			receiptId: id,
			placeOfBusinessCode: "1",
			placeOfBusinessName: "S-market Testilä",
			transactionStart: `${day}T10:00:00+03:00`,
			totalAmount: total,
		},
		account,
	);
	saveReceiptDetail(id, "teksti", { items, total, storeHeader: null, unparsedLines: [] });
}

async function connect(): Promise<Client> {
	const server = new McpServer({ name: "test", version: "0" });
	registerPurchasedItemsTool(server);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "items-test", version: "0" });
	await client.connect(clientTransport);
	return client;
}

const TextResultSchema = z.object({
	content: z.array(z.object({ text: z.string() })).min(1),
	isError: z.boolean().optional(),
});

async function callRaw(args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
	const client = await connect();
	const result = TextResultSchema.parse(
		await client.callTool({ name: "get_purchased_items", arguments: args }),
	);
	await client.close();
	return { text: result.content[0]?.text ?? "", isError: result.isError === true };
}

const ResultSchema = z.looseObject({
	matchingRows: z.number(),
	returnedRows: z.number(),
	productsTotal: z.number(),
	purchasesTotal: z.number(),
	otherLines: z.record(z.string(), z.object({ lines: z.number(), total: z.number() })),
	note: z.string().optional(),
	notShown: z.string().optional(),
	nextOffset: z.number().optional(),
	columns: z.array(z.string()),
	rows: z.array(z.array(z.unknown())),
});

async function call(args: Record<string, unknown>) {
	const { text, isError } = await callRaw(args);
	if (isError) throw new Error(text);
	const result = ResultSchema.parse(JSON.parse(text));
	const column = (name: string) => result.rows.map((row) => row[result.columns.indexOf(name)]);
	return { ...result, column };
}

const sum = (values: unknown[]) =>
	z
		.array(z.number())
		.parse(values)
		.reduce((a, b) => a + b, 0);
const august = { startDate: "2026-08-01", endDate: "2026-08-31" };

describe("get_purchased_items", () => {
	beforeEach(() => {
		storeReceipt("1_1", "2026-08-03", [
			item("LEIPÄ", 1.35),
			item("BANAANI", 1.56, { quantity: 0.784, unit: "KG", unitPrice: 1.99 }),
			item("PULLOPALAUTUS", -0.6),
		]);
		storeReceipt("1_2", "2026-08-12", [item("LEIPÄ", 1.35), item("LEIPÄ", 1.35)]);
		storeReceipt("1_3", "2026-08-20", [item("MAITO", 1), item("VERKKOK.TOIMITUSMAKSU", 8.9)]);
		storeReceipt("1_4", "2026-09-01", [item("SYYSKUU", 1)]);
	});

	test("products by default, with the charges beside them", async () => {
		const result = await call(august);
		expect(result).toMatchObject({
			weeksInPeriod: 6,
			purchases: 3,
			purchasesTotal: 14.91,
			firstPurchase: "2026-08-03",
			lastPurchase: "2026-08-20",
			productsTotal: 6.61,
			otherLines: { deposit: { lines: 1, total: -0.6 }, delivery: { lines: 1, total: 8.9 } },
			matchingRows: 3,
			columns: [
				"name",
				"times",
				"weeks",
				"quantities",
				"total",
				"firstDate",
				"lastDate",
				"category",
			],
			rows: [
				["LEIPÄ", 2, 2, { KPL: 3 }, 4.05, "2026-08-03", "2026-08-12", "unknown"],
				["BANAANI", 1, 1, { KG: 0.784 }, 1.56, "2026-08-03", "2026-08-03", "unknown"],
				["MAITO", 1, 1, { KPL: 1 }, 1, "2026-08-20", "2026-08-20", "unknown"],
			],
		});
		expect(result.notShown).toBeUndefined();
	});

	test("lines, products and charges add up to the purchases", async () => {
		const lines = await call({ ...august, view: "lines" });
		const products = await call(august);
		expect(lines.rows[0]).toEqual([
			"2026-08-03",
			"1_1",
			"S-market Testilä",
			"product",
			"LEIPÄ",
			1,
			"KPL",
			1.35,
			"unknown",
		]);
		expect(lines.matchingRows).toBe(7);
		expect(sum(lines.column("total"))).toBeCloseTo(lines.purchasesTotal, 2);
		const kinds = lines.column("kind");
		const ofProducts = lines.column("total").filter((_, index) => kinds[index] === "product");
		expect(sum(ofProducts)).toBeCloseTo(products.productsTotal, 2);
		expect(sum(products.column("total"))).toBeCloseTo(products.productsTotal, 2);
	});

	test("pages join without a gap or repeat, and each says what is left out", async () => {
		const page = { ...august, view: "lines", limit: 3 };
		const first = await call(page);
		expect(first).toMatchObject({
			matchingRows: 7,
			returnedRows: 3,
			notShown: "Rows 1-3 of 7. 4 more follow: call again with offset 3.",
			nextOffset: 3,
		});
		const second = await call({ ...page, offset: 3 });
		const last = await call({ ...page, offset: 6 });
		expect(last).toMatchObject({
			returnedRows: 1,
			notShown: "Rows 7-7 of 7. The earlier ones are not here.",
		});
		expect(last.nextOffset).toBeUndefined();
		const whole = await call({ ...august, view: "lines" });
		expect([...first.rows, ...second.rows, ...last.rows]).toEqual(whole.rows);
		expect(first.purchasesTotal).toBe(whole.purchasesTotal);
		expect(await call({ ...page, offset: 50 })).toMatchObject({
			returnedRows: 0,
			notShown: "offset 50 is past the last of 7 rows.",
		});
	});

	test("bad input is an error that says what to change", async () => {
		const bad: [Record<string, unknown>, string][] = [
			[{}, "startDate"],
			[{ startDate: "1.8.2026" }, "Use YYYY-MM-DD"],
			[{ startDate: "2026-02-30" }, "No such day"],
			[{ startDate: "2026-09-01", endDate: "2026-08-01" }, "is after endDate"],
			[{ ...august, limit: 0 }, "limit"],
			[{ ...august, limit: 1001 }, "limit"],
			[{ ...august, offset: -1 }, "offset"],
			[{ ...august, view: "weeks" }, "view"],
		];
		for (const [args, message] of bad) {
			const result = await callRaw(args);
			expect(result.isError).toBe(true);
			expect(result.text).toContain(message);
		}
	});

	test("is a local read-only tool", async () => {
		const client = await connect();
		const { tools } = await client.listTools();
		await client.close();
		expect(tools[0]?.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
		expect(tools[0]?.inputSchema.properties).not.toHaveProperty("account");
	});
});

test("an empty database gives no rows and says what to do", async () => {
	const result = await call(august);
	expect(result).toMatchObject({ purchases: 0, purchasesTotal: 0, matchingRows: 0, rows: [] });
	expect(result.note).toContain("sync_receipts");
});

test("several accounts are summed together, or one alone", async () => {
	const accounts = [
		{ key: "main", name: "Eka" },
		{ key: "second", name: "Toinen" },
	];
	writeFileSync(join(dir, "accounts.json"), JSON.stringify(accounts));
	forgetAccounts();
	storeReceipt("1_1", "2026-08-03", [item("LEIPÄ", 1)]);
	storeReceipt("2_1", "2026-08-03", [item("LEIPÄ", 2)], "second");
	storeReceipt("3_1", "2026-08-04", [item("LEIPÄ", 4)], "removed");
	// Seen by the second account too: still one purchase, of the first.
	storeReceipt("1_1", "2026-08-03", [item("LEIPÄ", 1)], "second");

	expect(await call(august)).toMatchObject({ purchases: 3, purchasesTotal: 7, matchingRows: 1 });
	const lines = await call({ ...august, view: "lines" });
	expect(lines.column("account")).toEqual(["Eka", "Toinen", "removed"]);
	expect(await call({ ...august, account: "Toinen" })).toMatchObject({
		account: "Toinen",
		purchases: 1,
		purchasesTotal: 2,
	});
	expect((await call({ ...august, account: "removed" })).purchasesTotal).toBe(4);
	expect((await callRaw({ ...august, account: "Kolmas" })).isError).toBe(true);
});

// Five invented months: two shopping trips a week, some things every time, some once.
test("the default result of a long period stays near what a client shows a model", async () => {
	for (let trip = 0; trip < 44; trip++) {
		const items = Array.from({ length: 22 }, (_, i) =>
			item(`TESTITUOTE ${i < 10 ? i : trip * 9 + i} 500G PAKKAUS`, 1 + i / 10),
		);
		storeReceipt(`123456_${1_000_000 + trip}`, shiftDate("2026-08-01", trip * 3), items);
	}
	const { text } = await callRaw({ startDate: "2026-08-01", endDate: "2026-12-31" });
	const result = ResultSchema.parse(JSON.parse(text));
	expect(result.returnedRows).toBe(100);
	expect(result.nextOffset).toBe(100);
	expect(text.length).toBeLessThan(12_000);
	// What is left out is said before the rows, where a cut result still shows it.
	expect(text.indexOf("notShown")).toBeLessThan(1000);
});
