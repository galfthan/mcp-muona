import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetAccounts } from "../accounts.ts";
import type { ReceiptSummary } from "../browser/s-etukortti.ts";
import { SessionExpiredError } from "../browser/s-group/errors.ts";
import { LidlLoginError } from "../lidl/errors.ts";
import { createLidlHttp } from "../lidl/http.ts";
import { fetchLidlReceipt, fetchLidlReceipts } from "../lidl/receipts.ts";
import { adoptLidlSession, resetLidlSessions } from "../lidl/session.ts";
import { FakeLidl, fakeReceipt } from "../lidl/test-fakes.ts";
import { syncLidlAccounts, syncLidlReceipts } from "../store/lidl-sync.ts";
import { closeDb, upsertReceiptSummary } from "../store/receipts-db.ts";
import { closeSettingsDb } from "../store/settings.ts";
import { listBothChains, readLidlReceipt } from "./chain-receipts.ts";
import { syncChains } from "./sync-chains.ts";

let dir: string;
let lidl: FakeLidl;

beforeEach(() => {
	dir = join(tmpdir(), `muona-chain-receipts-test-${randomUUID()}`);
	mkdirSync(dir);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	forgetAccounts();
	lidl = new FakeLidl();
	lidl.receipts = [fakeReceipt("B", "2026-07-20", 2.5), fakeReceipt("A", "2026-07-02", 1.5)];
	resetLidlSessions(createLidlHttp({ fetchFn: lidl.fetch, gapMs: 0 }));
});

afterEach(() => {
	resetLidlSessions();
	closeDb();
	closeSettingsDb();
	forgetAccounts();
	rmSync(dir, { recursive: true, force: true });
	delete process.env.MUONA_DB_PATH;
});

const logIn = (account = "main") => adoptLidlSession(account, lidl.cookies());

const atPrisma = (receiptId: string, day: string): ReceiptSummary => ({
	receiptId,
	placeOfBusinessCode: "1",
	placeOfBusinessName: "Prisma Testilä",
	transactionStart: `2026-07-${day}T10:00:00+03:00`,
	totalAmount: 5,
});
const expired = new SessionExpiredError("blocked", "Blocked.");
const july = { startDate: "2026-07-01", endDate: "2026-07-31", account: null, fetchLidlReceipts };
const prisma = async () => [atPrisma("1_1", "10")];
const noPrisma = async () => {
	throw expired;
};
const list = (params: Partial<Parameters<typeof listBothChains>[0]> = {}) =>
	listBothChains({ ...july, only: undefined, fetchReceipts: prisma, ...params });

describe("get_receipts", () => {
	test("gives both chains' receipts, newest first, each with its chain", async () => {
		await logIn();
		expect(await list()).toEqual({
			startDate: "2026-07-01",
			endDate: "2026-07-31",
			count: 3,
			receipts: [
				{
					receiptId: "lidl-B",
					chain: "lidl",
					placeOfBusinessCode: "",
					placeOfBusinessName: "Lidl Testilä",
					transactionStart: "2026-07-20T13:15:48+03:00",
					totalAmount: 2.5,
				},
				{ ...atPrisma("1_1", "10"), chain: "s-ryhma" },
				expect.objectContaining({ receiptId: "lidl-A", chain: "lidl" }),
			],
		});
		expect(await list({ only: "lidl" })).toMatchObject({ count: 2 });
		expect(await list({ only: "s-ryhma" })).toMatchObject({ count: 1 });
	});

	test("without a Lidl login is as before, failures too", async () => {
		expect(await list()).toEqual({
			startDate: "2026-07-01",
			endDate: "2026-07-31",
			count: 1,
			receipts: [{ ...atPrisma("1_1", "10"), chain: "s-ryhma" }],
		});
		await expect(list({ fetchReceipts: noPrisma })).rejects.toBe(expired);
		await expect(list({ only: "lidl" })).rejects.toThrow("lidl_login");
		expect(lidl.requests).toEqual([]);
	});

	test("one chain failing is named beside the other's receipts", async () => {
		await logIn();
		expect(await list({ fetchReceipts: noPrisma })).toMatchObject({
			count: 2,
			problems: [{ chain: "s-ryhma", needsLogin: true, error: expired.message }],
		});
		lidl.ssoAlive = false;
		lidl.expireToken();
		const result = await list();
		expect(result).toMatchObject({ count: 1, receipts: [{ chain: "s-ryhma" }] });
		expect(result.problems).toEqual([
			{ chain: "lidl", needsLogin: true, error: expect.stringContaining("lidl_login") },
		]);
		await expect(list({ fetchReceipts: noPrisma })).rejects.toThrow(
			/s_etukortti_login.*lidl_login/,
		);
		// A month without purchases is an answer, not a failure.
		expect(await list({ fetchReceipts: async () => [] })).toMatchObject({
			count: 0,
			problems: [{ chain: "lidl" }],
		});
	});

	test("asks only the accounts that have a Lidl login", async () => {
		const accounts = [
			{ key: "main", name: "Eka" },
			{ key: "second", name: "Toinen" },
		];
		writeFileSync(join(dir, "accounts.json"), JSON.stringify(accounts));
		forgetAccounts();
		await logIn("second");
		const result = await list({
			fetchReceipts: async (_start, _end, account) => {
				if (account === "second") throw expired;
				return [atPrisma("1_1", "10")];
			},
		});
		expect(result.receipts.map((r) => [r.receiptId, r.account])).toEqual([
			["lidl-B", "Toinen"],
			["1_1", "Eka"],
			["lidl-A", "Toinen"],
		]);
		expect(result.failedAccounts).toMatchObject([{ account: "Toinen", needsLogin: true }]);
		expect(result.problems).toMatchObject([{ chain: "s-ryhma", account: "Toinen" }]);
		expect(await list({ account: { key: "main", name: "Eka" } })).toMatchObject({ count: 1 });
	});

	test("a removed account's stored Lidl purchases stay", async () => {
		const old = { ...atPrisma("lidl-OLD", "05"), placeOfBusinessName: "Lidl Testilä" };
		upsertReceiptSummary(old, "gone", "lidl");
		expect((await list()).receipts.map((r) => [r.receiptId, r.chain])).toEqual([
			["1_1", "s-ryhma"],
			["lidl-OLD", "lidl"],
		]);
	});
});

describe("get_receipt for Lidl", () => {
	const read = (id: string) => readLidlReceipt(id, null, fetchLidlReceipt);

	test("asks Lidl until the receipt is stored", async () => {
		await logIn();
		const live = await read("lidl-B");
		expect(live).toMatchObject({
			receiptId: "lidl-B",
			chain: "lidl",
			store: "Lidl Testilä",
			transactionStart: "2026-07-20T13:15:48+03:00",
			totalAmount: 2.5,
			items: [{ name: "Testituote B", total: 2.5 }],
			rawText: expect.stringContaining("Testituote B"),
		});
		await syncLidlReceipts();
		lidl.requests = [];
		expect(await read("lidl-B")).toMatchObject({ rawText: live.rawText, totalAmount: 2.5 });
		expect(lidl.requests).toEqual([]);
	});

	test("says what is wrong when it cannot", async () => {
		await expect(read("lidl-B")).rejects.toBeInstanceOf(LidlLoginError);
		await logIn();
		await expect(read("lidl-none")).rejects.toThrow("HTTP 404");
	});
});

describe("sync_receipts", () => {
	const syncLidl = () => syncLidlAccounts([{ key: "main", name: "main" }]);
	const good = async () => ({ detailsFetched: 1 });

	test("keeps the S-group's answer and adds Lidl's", async () => {
		await logIn();
		expect(await syncChains({ chain: undefined, syncSGroup: good, syncLidl })).toEqual({
			detailsFetched: 1,
			lidl: [
				{
					summariesUpserted: 2,
					detailsFetched: 2,
					parserMismatches: [],
					errors: [],
					historyComplete: true,
				},
			],
		});
		expect(await syncChains({ chain: undefined, syncSGroup: good, syncLidl: null })).toEqual({
			detailsFetched: 1,
		});
	});

	test("one chain failing does not lose the other's result, both do", async () => {
		await logIn();
		expect(await syncChains({ chain: undefined, syncSGroup: noPrisma, syncLidl })).toMatchObject({
			lidl: [{ detailsFetched: 2 }],
			problems: [{ chain: "s-ryhma", needsLogin: true }],
		});
		lidl.ssoAlive = false;
		lidl.expireToken();
		expect(await syncChains({ chain: undefined, syncSGroup: good, syncLidl })).toMatchObject({
			detailsFetched: 1,
			lidl: [{ ok: false }],
			problems: [{ chain: "lidl", needsLogin: true }],
		});
		await expect(syncChains({ chain: undefined, syncSGroup: noPrisma, syncLidl })).rejects.toThrow(
			/s_etukortti_login.*lidl_login/,
		);
		await expect(syncChains({ chain: "lidl", syncSGroup: good, syncLidl })).rejects.toThrow(
			"lidl_login",
		);
	});
});
