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
import type { ReceiptSummary } from "../browser/s-etukortti.ts";
import { SessionExpiredError } from "../browser/s-group/errors.ts";
import { type LoginState, sGroupAccount } from "../browser/s-group/index.ts";
import { closeDb, saveReceiptDetail, upsertReceiptSummary } from "../store/receipts-db.ts";
import { closeSettingsDb } from "../store/settings.ts";
import { syncAccounts } from "../store/sync-accounts.ts";
import { listReceipts, readReceipt } from "./account-receipts.ts";
import { accountOfLogin, onMainAccount } from "./accounts.ts";
import { registerAutoSyncTools } from "./auto-sync.ts";
import { registerCouponsTools } from "./coupons.ts";
import { describeSync, registerHistoryTools } from "./history.ts";
import { refuseOthersEmail, registerLoginTools } from "./login.ts";
import { registerReceiptTools } from "./receipts.ts";
import { registerShoppingListTools } from "./shopping-list.ts";

const MAIN = { key: "main", name: "Eka" };
const SECOND = { key: "second", name: "Toinen" };
const range = { startDate: "2026-07-01", endDate: "2026-07-31" };

let dir: string;

beforeEach(() => {
	dir = join(tmpdir(), `muona-tools-test-${randomUUID()}`);
	mkdirSync(dir);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	configure([MAIN, SECOND]);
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

const receipt = (receiptId: string, day: string, totalAmount = 5): ReceiptSummary => ({
	receiptId,
	placeOfBusinessCode: "1",
	placeOfBusinessName: "S-market Testilä",
	transactionStart: `2026-07-${day}T10:00:00+03:00`,
	totalAmount,
});

function store(summary: ReceiptSummary, account: string): void {
	upsertReceiptSummary(summary, account);
	saveReceiptDetail(summary.receiptId, "teksti", {
		storeHeader: null,
		unparsedLines: [],
		items: [],
		total: summary.totalAmount,
	});
}

const seenBy =
	(lists: Record<string, ReceiptSummary[] | Error>) =>
	async (_start: string, _end: string, account: string) => {
		const list = lists[account];
		if (list instanceof Error) throw list;
		return list ?? [];
	};
const expired = new SessionExpiredError("blocked", "Blocked.");
const rowsOf = (result: Awaited<ReturnType<typeof listReceipts>>) =>
	result.receipts.map((r) => [r.receiptId, r.account]);

async function connect(): Promise<Client> {
	const server = new McpServer({ name: "test", version: "0" });
	registerReceiptTools(server);
	registerHistoryTools(server);
	registerLoginTools(server);
	registerCouponsTools(server);
	registerAutoSyncTools(server);
	registerShoppingListTools(onMainAccount(server));
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "accounts-test", version: "0" });
	await client.connect(clientTransport);
	return client;
}

const TextResultSchema = z.object({ content: z.array(z.object({ text: z.string() })).min(1) });

async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
	const client = await connect();
	const result = TextResultSchema.parse(await client.callTool({ name, arguments: args }));
	await client.close();
	return result.content[0]?.text ?? "";
}

describe("get_receipts over several accounts", () => {
	test("a receipt both see is listed once, as the stored owner's", async () => {
		store(receipt("shared", "02"), "second");
		const fetchReceipts = seenBy({
			main: [receipt("shared", "02"), receipt("new", "03"), receipt("m", "01")],
			second: [receipt("shared", "02"), receipt("new", "03"), receipt("s", "04")],
		});
		const all = await listReceipts({ ...range, account: null, fetchReceipts });
		expect(rowsOf(all)).toEqual([
			["s", "Toinen"],
			["new", "Eka"],
			["shared", "Toinen"],
			["m", "Eka"],
		]);
		const main = await listReceipts({ ...range, account: MAIN, fetchReceipts });
		expect(rowsOf(main)).toEqual([
			["new", "Eka"],
			["m", "Eka"],
		]);
		expect(main).toMatchObject({ count: 2, storedUnderOtherAccount: 1 });
	});

	test("an account whose login has expired is named beside the other's receipts", async () => {
		const result = await listReceipts({
			...range,
			account: null,
			fetchReceipts: seenBy({ main: expired, second: [receipt("s", "04")] }),
		});
		expect(rowsOf(result)).toEqual([["s", "Toinen"]]);
		expect(result.failedAccounts).toEqual([
			{
				account: "Eka",
				ok: false,
				error: expect.any(String),
				needsLogin: true,
			},
		]);
	});

	test("a failure is named even when the others had nothing to list", async () => {
		const fetchReceipts = seenBy({ main: [], second: expired });
		const result = await listReceipts({ ...range, account: null, fetchReceipts });
		expect(result).toMatchObject({ count: 0, failedAccounts: [{ account: "Toinen" }] });
		await expect(
			listReceipts({
				...range,
				account: null,
				fetchReceipts: seenBy({ main: expired, second: expired }),
			}),
		).rejects.toThrow(/Eka: .*Toinen: /);
	});

	test("a removed account's purchases stay, under its key", async () => {
		store(receipt("old", "05"), "gone");
		// Seen live by another account too, yet one purchase.
		store(receipt("shared", "04"), "gone");
		const fetchReceipts = seenBy({ main: [receipt("shared", "04"), receipt("m", "01")] });
		const result = await listReceipts({ ...range, account: null, fetchReceipts });
		expect(rowsOf(result)).toEqual([
			["old", "gone"],
			["shared", "gone"],
			["m", "Eka"],
		]);
	});
});

describe("get_receipt", () => {
	const detail = (id: string) => ({ ...receipt(id, "02"), receiptData: "YHTEENSÄ   5,00" });

	test("asks the owner of a stored receipt, else each account in turn", async () => {
		const asked: string[] = [];
		const fetchReceipt = async (id: string, account: string) => {
			asked.push(account);
			if (account === "main") throw new Error("not found");
			return detail(id);
		};
		store(receipt("s", "02"), "second");
		expect(await readReceipt("s", null, fetchReceipt)).toMatchObject({ account: "Toinen" });
		expect(asked).toEqual(["second"]);
		expect(await readReceipt("new", null, fetchReceipt)).toMatchObject({ account: "Toinen" });
		expect(asked).toEqual(["second", "main", "second"]);
		await expect(readReceipt("new", MAIN, fetchReceipt)).rejects.toThrow("not found");
	});

	test("reads a removed account's receipt from the database", async () => {
		store(receipt("old", "05"), "gone");
		const never = async () => {
			throw new Error("asked");
		};
		expect(await readReceipt("old", null, never)).toMatchObject({
			account: "gone",
			rawText: "teksti",
		});
	});
});

describe("stats and search", () => {
	test("sums cover everyone, and byAccount splits them", async () => {
		store(receipt("m", "01", 5), "main");
		store(receipt("s", "02", 7), "second");
		store(receipt("old", "03", 11), "gone");
		const stats = JSON.parse(await callTool("purchase_history_stats", {}));
		expect(stats).toMatchObject({
			receiptCount: 3,
			totalAmountSum: 23,
			byAccount: [
				{ account: "Eka", totalAmountSum: 5 },
				{ account: "Toinen", totalAmountSum: 7 },
				{ account: "gone", totalAmountSum: 11 },
			],
		});
		const second = JSON.parse(await callTool("purchase_history_stats", { account: "toinen" }));
		expect(second).toMatchObject({ account: "Toinen", receiptCount: 1 });
		expect(second).not.toHaveProperty("byAccount");
		expect(JSON.parse(await callTool("purchase_history_stats", { account: "gone" }))).toMatchObject(
			{ totalAmountSum: 11 },
		);
		expect(await callTool("search_purchases", { account: "kolmas" })).toContain("Eka, Toinen");
	});
});

describe("sync_receipts' answer", () => {
	const summary = {
		months: ["2026-07"],
		summariesUpserted: 2,
		detailsFetched: 1,
		parserMismatches: [],
		errors: [],
	};
	const failure = { ok: false as const, error: "Blocked.", needsLogin: true };
	const day = { startDate: "2026-07-01", endDate: "2026-07-02", basis: "explicit" as const };
	const ranges = new Map([
		["main", day],
		["second", day],
	]);

	test("sums the accounts and names the one that failed", () => {
		const good = { account: MAIN, outcome: { ok: true as const, summary } };
		const bad = { account: SECOND, outcome: failure };
		expect(describeSync([good, good], ranges)).toMatchObject({ summariesUpserted: 4 });
		expect(describeSync([good, bad], ranges)).toMatchObject({
			summariesUpserted: 2,
			failedAccounts: [{ account: "Toinen", needsLogin: true }],
			accounts: [
				{ account: "Eka", summariesUpserted: 2 },
				{ account: "Toinen", ok: false },
			],
		});
	});

	test("is as before with one account", () => {
		configure([{ key: "main", name: "main" }]);
		const only = { account: MAIN, outcome: { ok: true as const, summary } };
		expect(describeSync([only], ranges)).toEqual({ range: day, ...summary });
	});
});

describe("syncAccounts", () => {
	const summary = {
		months: [],
		summariesUpserted: 1,
		detailsFetched: 0,
		parserMismatches: [],
		errors: [],
	};
	const optionsFor = () => ({ startDate: "2026-07-01", endDate: "2026-07-02" });

	test("one account's failure does not stop the next", async () => {
		const asked: unknown[] = [];
		const results = await syncAccounts({
			accounts: [MAIN, SECOND],
			optionsFor,
			syncFn: async ({ account }) => {
				asked.push(account);
				if (account === "main") throw expired;
				return summary;
			},
		});
		expect(asked).toEqual(["main", "second"]);
		expect(results).toEqual([
			{ account: MAIN, outcome: { ok: false, error: expired.message, needsLogin: true } },
			{ account: SECOND, outcome: { ok: true, summary } },
		]);
	});

	test("it is an error when every account fails", async () => {
		const syncFn = async () => {
			throw expired;
		};
		await expect(syncAccounts({ accounts: [MAIN, SECOND], optionsFor, syncFn })).rejects.toThrow(
			`Eka: ${expired.message} Toinen: ${expired.message}`,
		);
		await expect(syncAccounts({ accounts: [MAIN], optionsFor, syncFn })).rejects.toBe(expired);
	});
});

describe("tool definitions", () => {
	const COVERING = [
		"get_receipts",
		"get_receipt",
		"search_purchases",
		"purchase_history_stats",
		"sync_receipts",
		"s_etukortti_session_status",
		"s_etukortti_login_start",
		"s_etukortti_login_otp",
	];
	const MAIN_ONLY = [
		"get_bonus_summary",
		"get_coupons",
		"get_shopping_lists",
		"add_shopping_list_items",
		"get_past_products",
	];
	const definitions = async () => {
		const client = await connect();
		const { tools } = await client.listTools();
		await client.close();
		return new Map(tools.map((tool) => [tool.name, tool]));
	};

	test("take an account, or say they are the main account's", async () => {
		const tools = await definitions();
		for (const name of COVERING) {
			expect(tools.get(name)?.inputSchema.properties).toHaveProperty("account");
		}
		for (const name of MAIN_ONLY) {
			expect(tools.get(name)?.inputSchema.properties ?? {}).not.toHaveProperty("account");
			expect(tools.get(name)?.description).toEndWith("Only for the main account, Eka.");
		}
	});

	test("never mention accounts when there is one", async () => {
		configure([{ key: "main", name: "Eka" }]);
		store(receipt("m", "01"), "main");
		for (const tool of (await definitions()).values()) {
			expect(tool.inputSchema.properties ?? {}).not.toHaveProperty("account");
			expect(tool.description).not.toContain("Eka");
		}
		expect(await callTool("purchase_history_stats", {})).not.toMatch(/account/i);
		const list = await listReceipts({
			...range,
			account: null,
			fetchReceipts: seenBy({ main: [receipt("m", "01")] }),
		});
		expect(list).toEqual({ ...range, count: 1, receipts: [receipt("m", "01")] });
	});
});

test("a login never takes the email another account logs in with", () => {
	sGroupAccount("second").store.saveEmail("second@example.test");
	expect(() => refuseOthersEmail("Second@example.test", "main")).toThrow("Toinen");
	expect(() => refuseOthersEmail("second@example.test", "second")).not.toThrow();
});

test("a login step goes to the login that is waiting, and never guesses between two", async () => {
	const states =
		(main: LoginState["phase"], second: LoginState["phase"]) => async (account: string) => ({
			phase: account === "main" ? main : second,
		});
	expect(await accountOfLogin(undefined)).toEqual(MAIN);
	expect(await accountOfLogin(undefined, states("idle", "awaiting_otp"))).toEqual(SECOND);
	expect(await accountOfLogin("eka", states("idle", "awaiting_otp"))).toEqual(MAIN);
	const both = states("awaiting_captcha", "awaiting_otp");
	await expect(accountOfLogin(undefined, both)).rejects.toThrow("Eka, Toinen");
});
