import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getReceipt, saveReceiptDetail, upsertReceiptSummary } from "./receipts-db.ts";
import { reparseAfterUpdate } from "./reparse.ts";
import { closeSettingsDb } from "./settings.ts";

let dbPath: string;

beforeEach(() => {
	dbPath = join(tmpdir(), `muona-reparse-test-${randomUUID()}.sqlite`);
	process.env.MUONA_DB_PATH = dbPath;
});

afterEach(() => {
	closeDb();
	closeSettingsDb();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
	delete process.env.MUONA_DB_PATH;
});

const RAW = [
	"TESTIOSUUSKAUPPA 0000000-0",
	"*TESTILEIPÄ                           2,50 *",
	"*YHTEENSÄ                             2,50 *",
	"KORTTIMAKSU                           2,50",
].join("\n");

// The row as the parser that did not know the starred total stored it.
function storeMisparsed(): void {
	upsertReceiptSummary({
		receiptId: "123456_1",
		placeOfBusinessCode: "1",
		placeOfBusinessName: "S-market Testilä",
		transactionStart: "2026-07-01T10:00:00+03:00",
		totalAmount: 2.5,
	});
	saveReceiptDetail("123456_1", RAW, {
		items: ["TESTILEIPÄ", "YHTEENSÄ", "KORTTIMAKSU"].map((name) => ({
			name,
			total: 2.5,
			notes: [],
		})),
		total: null,
		storeHeader: null,
		unparsedLines: [],
	});
}

test("corrects receipts an older parser stored, once", () => {
	storeMisparsed();
	expect(getReceipt("123456_1")?.parserOk).toBe(false);

	expect(reparseAfterUpdate()).toBe(true);
	const receipt = getReceipt("123456_1");
	expect(receipt).toMatchObject({ parsedTotal: 2.5, parserOk: true, rawText: RAW });
	expect(receipt?.items.map((i) => i.name)).toEqual(["TESTILEIPÄ"]);

	expect(reparseAfterUpdate()).toBe(false);
});

test("moves the discounts of stored Lidl receipts into their articles", () => {
	const receiptId = "lidl-T1";
	upsertReceiptSummary(
		{
			receiptId,
			placeOfBusinessCode: "",
			placeOfBusinessName: "Lidl Testilä",
			transactionStart: "2026-07-01T10:00:00+03:00",
			totalAmount: 1.5,
		},
		"main",
		"lidl",
	);
	saveReceiptDetail(receiptId, "Lidl Testilä\nYHTEENSÄ   1,50", {
		items: [
			{ name: "Maito", total: 2, quantity: 1, unit: "KPL", unitPrice: 2, notes: [] },
			{ name: "Alennus: ALENNUS 25%", total: -0.5, notes: [] },
		],
		total: 1.5,
		storeHeader: null,
		unparsedLines: [],
	});
	expect(reparseAfterUpdate()).toBe(true);
	expect(getReceipt(receiptId)).toMatchObject({
		parserOk: true,
		items: [{ name: "Maito", total: 1.5, discount: -0.5, notes: ["ALENNUS 25%"] }],
	});
});
