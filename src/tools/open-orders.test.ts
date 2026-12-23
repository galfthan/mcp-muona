import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { forgetAccounts } from "../accounts.ts";
import {
	fetchOpenOrders,
	type OpenOrder,
	ORDER_HISTORY_QUERY,
} from "../browser/s-kaupat-orders.ts";
import { SKaupatLoginError, type SKaupatSession } from "../browser/s-kaupat-session.ts";
import { readPurchases } from "../store/purchased-items.ts";
import {
	closeDb,
	getStats,
	saveReceiptDetail,
	searchItems,
	upsertReceiptSummary,
} from "../store/receipts-db.ts";
import { closeSettingsDb } from "../store/settings.ts";
import { createOpenOrderReader, registerOpenOrdersTool } from "./open-orders.ts";

let dir: string;

beforeEach(() => {
	dir = join(tmpdir(), `muona-open-orders-test-${randomUUID()}`);
	mkdirSync(dir);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	configure([
		{ key: "main", name: "Eka" },
		{ key: "second", name: "Toinen" },
	]);
});

afterEach(() => {
	closeDb();
	closeSettingsDb();
	forgetAccounts();
	rmSync(dir, { recursive: true, force: true });
	delete process.env.MUONA_DB_PATH;
});

function configure(accounts: unknown): void {
	writeFileSync(join(dir, "accounts.json"), JSON.stringify(accounts));
	forgetAccounts();
}

const order = (orderNumber: string, date: string): OpenOrder => ({
	orderNumber,
	store: "Prisma Testilä",
	orderedAt: null,
	modifiedAt: null,
	delivery: { date, from: "16:00", to: "18:00", method: "PICKUP" },
	orderStatus: "OPEN",
	deliveryStatus: null,
	canStillChange: true,
	changeDeadline: null,
	total: 10,
	contents: null,
});

type Answers = Record<string, OpenOrder[] | Error>;

const answering = (answers: Answers) => async (account: string) => {
	const answer = answers[account] ?? [];
	if (answer instanceof Error) throw answer;
	return answer;
};

const ResultSchema = z.object({
	complete: z.boolean(),
	count: z.number(),
	orders: z.array(z.looseObject({ account: z.string().optional(), orderNumber: z.string() })),
	accounts: z.array(
		z.object({
			account: z.string().optional(),
			checked: z.boolean(),
			openOrders: z.number().optional(),
			fetchedAt: z.string().optional(),
			error: z.string().optional(),
			needsLogin: z.boolean().optional(),
		}),
	),
});

async function call(
	fetchOrders: (account: string) => Promise<OpenOrder[]>,
	args: Record<string, unknown> = {},
) {
	const server = new McpServer({ name: "test", version: "0" });
	registerOpenOrdersTool(server, createOpenOrderReader(fetchOrders));
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "open-orders-test", version: "0" });
	await client.connect(clientTransport);
	const raw = await client.callTool({ name: "get_open_orders", arguments: args });
	await client.close();
	const { content, isError } = z
		.object({ content: z.array(z.object({ text: z.string() })), isError: z.boolean().optional() })
		.parse(raw);
	const text = content[0]?.text ?? "";
	return { isError: isError ?? false, result: ResultSchema.parse(JSON.parse(text)) };
}

describe("get_open_orders", () => {
	test("lists every account's orders by delivery, each with its account", async () => {
		const { result } = await call(
			answering({
				main: [order("1", "2026-07-22")],
				second: [order("2", "2026-07-21"), order("3", "2026-07-23")],
			}),
		);
		expect(result.orders.map((o) => [o.orderNumber, o.account])).toEqual([
			["2", "Toinen"],
			["1", "Eka"],
			["3", "Toinen"],
		]);
		expect(result).toMatchObject({ complete: true, count: 3 });
	});

	test("one account's failure is reported and the other's orders still shown", async () => {
		const { result, isError } = await call(
			answering({
				main: new SKaupatLoginError("needs_human", "Stopped at otp."),
				second: [order("2", "2026-07-21")],
			}),
		);
		expect(isError).toBe(false);
		expect(result.complete).toBe(false);
		expect(result.orders.map((o) => o.orderNumber)).toEqual(["2"]);
		expect(result.accounts[0]).toMatchObject({
			account: "Eka",
			checked: false,
			needsLogin: true,
			error: expect.stringContaining("s_etukortti_login_"),
		});
		expect(result.accounts[0]).not.toHaveProperty("openOrders");
		expect(result.accounts[1]).toMatchObject({ account: "Toinen", checked: true, openOrders: 1 });
	});

	test("no open orders is an answer, not being able to ask is an error", async () => {
		const none = await call(answering({}));
		expect(none).toMatchObject({ isError: false, result: { complete: true, count: 0 } });
		expect(none.result.accounts.map((a) => a.openOrders)).toEqual([0, 0]);

		const cooling = new SKaupatLoginError("cooling_down", "Next in 5 minutes.");
		const unknown = await call(answering({ main: cooling, second: cooling }));
		expect(unknown).toMatchObject({ isError: true, result: { complete: false, count: 0 } });
		expect(unknown.result.accounts[0]).toMatchObject({
			error: "Next in 5 minutes.",
			needsLogin: false,
		});
	});

	test("asks only the account it is given", async () => {
		const asked: string[] = [];
		await call(
			async (account) => {
				asked.push(account);
				return [];
			},
			{ account: "toinen" },
		);
		expect(asked).toEqual(["second"]);
	});

	test("does not speak of accounts when there is only one", async () => {
		configure([{ key: "main", name: "Eka" }]);
		const { result } = await call(answering({ main: [order("1", "2026-07-22")] }));
		expect(result.orders[0]).not.toHaveProperty("account");
		expect(result.accounts).toHaveLength(1);
		expect(result.accounts[0]).not.toHaveProperty("account");
	});
});

describe("createOpenOrderReader", () => {
	test("reuses an answer for a minute, and says when it was fetched", async () => {
		let time = Date.parse("2026-07-20T12:00:00Z");
		let asked = 0;
		const read = createOpenOrderReader(
			async () => {
				asked++;
				return [];
			},
			() => time,
		);
		await Promise.all([read("main"), read("main")]);
		time += 59_000;
		expect((await read("main")).fetchedAt).toBe("2026-07-20T15:00:00+03:00");
		expect(asked).toBe(1);
		time += 1_000;
		expect((await read("main")).fetchedAt).toBe("2026-07-20T15:01:00+03:00");
		await read("second");
		expect(asked).toBe(3);
	});

	test("asks again after a failure", async () => {
		let asked = 0;
		const read = createOpenOrderReader(async () => {
			if (++asked === 1) throw new Error("HTTP 502");
			return [];
		});
		await expect(read("main")).rejects.toThrow("HTTP 502");
		expect((await read("main")).orders).toEqual([]);
	});
});

// S-Etukortti lists an order once it is delivered; storing it here as well
// would count it twice.
test("open orders leave the purchase history as it was", async () => {
	upsertReceiptSummary(
		{
			receiptId: "r1",
			placeOfBusinessCode: "1",
			placeOfBusinessName: "S-market Testilä",
			transactionStart: "2026-07-18T10:00:00+03:00",
			totalAmount: 1.25,
		},
		"main",
	);
	saveReceiptDetail("r1", "teksti", {
		items: [{ name: "Testimaito", total: 1.25, notes: [] }],
		total: 1.25,
		storeHeader: null,
		unparsedLines: [],
	});
	const everything = () => {
		const db = new Database(join(dir, "receipts.sqlite"), { readonly: true });
		const names = z
			.array(z.object({ name: z.string(), sql: z.string().nullable() }))
			.parse(db.query("SELECT name, sql FROM sqlite_master ORDER BY name").all());
		const tables = names.filter(({ sql }) => sql?.startsWith("CREATE TABLE"));
		const rows = tables.map(({ name }) => db.query(`SELECT * FROM "${name}"`).all());
		db.close();
		return JSON.stringify({ names, rows });
	};
	const seen = () => ({
		stats: getStats(),
		found: searchItems({ nameLike: "Testimaito" }),
		purchases: readPurchases({ startDate: "2026-01-01", endDate: "2026-12-31" }),
	});
	const [before, seenBefore, filesBefore] = [everything(), seen(), readdirSync(dir).sort()];

	const session: SKaupatSession = {
		async query(document, _variables, schema) {
			const listed = { id: "o1", orderNumber: "100", deliveryDate: "2026-07-21", totalCost: 2.5 };
			if (document === ORDER_HISTORY_QUERY) return schema.parse({ userOrders: [listed] });
			const cartItems = [{ name: "Testimaito", itemCount: "2", price: 1.25 }];
			return schema.parse({ order: { orderStatus: "OPEN", cartItems } });
		},
	};
	const now = new Date("2026-07-20T12:00:00Z");
	const { result } = await call((account) => fetchOpenOrders(account, session, now));
	expect(result.count).toBe(2);

	expect(everything()).toBe(before);
	expect(seen()).toEqual(seenBefore);
	expect(readdirSync(dir).sort()).toEqual(filesBefore);
});
