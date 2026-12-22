import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReceiptSummary } from "../browser/s-etukortti.ts";
import {
	closeDb,
	getReceipt,
	getStats,
	listStoredAccounts,
	searchItems,
	storedAccountsOf,
} from "./receipts-db.ts";
import { closeSettingsDb } from "./settings.ts";
import { syncReceipts } from "./sync.ts";

let path: string;

beforeEach(() => {
	path = join(tmpdir(), `muona-accounts-db-test-${randomUUID()}.sqlite`);
	process.env.MUONA_DB_PATH = path;
});

afterEach(() => {
	closeDb();
	closeSettingsDb();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
	delete process.env.MUONA_DB_PATH;
});

const receipt = (receiptId: string, totalAmount: number): ReceiptSummary => ({
	receiptId,
	placeOfBusinessCode: "1",
	placeOfBusinessName: "S-market Testilä",
	transactionStart: "2026-07-01T10:00:00+03:00",
	totalAmount,
});

// Syncs what this account's S-Etukortti lists, and notes the details it asks for.
async function sync(account: string, receipts: ReceiptSummary[]): Promise<string[]> {
	const details: string[] = [];
	await syncReceipts({
		startDate: "2026-07-01",
		endDate: "2026-07-02",
		today: "2026-07-02",
		account,
		fetchDelayMs: 0,
		fetchReceipts: async () => receipts,
		fetchReceipt: async (id) => {
			details.push(id);
			const found = receipts.find((r) => r.receiptId === id);
			if (!found) throw new Error(`${account} cannot see ${id}`);
			const amount = found.totalAmount.toFixed(2).replace(".", ",");
			return {
				...found,
				receiptData: `KAUPPA\nTUOTE ${account}   ${amount}\nYHTEENSÄ   ${amount}`,
			};
		},
	});
	return details;
}

test("receipts are stored under the account that listed them", async () => {
	await sync("main", [receipt("1_1", 5)]);
	await sync("second", [receipt("2_1", 7)]);
	expect(getReceipt("1_1")?.account).toBe("main");
	expect(getReceipt("2_1")?.account).toBe("second");
	expect(listStoredAccounts()).toEqual(["main", "second"]);
	expect(getStats("second")).toMatchObject({ receiptCount: 1, totalAmountSum: 7 });
	expect(searchItems({ nameLike: "tuote", account: "main" }).map((i) => i.receiptId)).toEqual([
		"1_1",
	]);
});

test("a receipt both can see is counted once and stays with the first", async () => {
	await sync("main", [receipt("1_1", 5)]);
	const details = await sync("second", [receipt("1_1", 5), receipt("2_1", 7)]);
	expect(details).toEqual(["2_1"]);
	expect(getStats()).toMatchObject({ receiptCount: 2, itemCount: 2, totalAmountSum: 12 });
	expect(storedAccountsOf(["1_1", "2_1", "9_9"])).toEqual(
		new Map([
			["1_1", "main"],
			["2_1", "second"],
		]),
	);
});

test("one account never fetches a detail another account is missing", async () => {
	await syncReceipts({
		startDate: "2026-07-01",
		endDate: "2026-07-02",
		account: "second",
		fetchDelayMs: 0,
		fetchReceipts: async () => [receipt("2_1", 7)],
		fetchReceipt: async () => {
			throw new Error("HTTP 502");
		},
	});
	expect(await sync("main", [receipt("1_1", 5)])).toEqual(["1_1"]);
	expect(await sync("second", [receipt("2_1", 7)])).toEqual(["2_1"]);
});
