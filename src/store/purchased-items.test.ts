import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReceiptText } from "../receipt-text.ts";
import { readPurchases, totalsPerProduct, weekOf } from "./purchased-items.ts";
import { closeDb, saveReceiptDetail, upsertReceiptSummary } from "./receipts-db.ts";

let path: string;

beforeEach(() => {
	path = join(tmpdir(), `muona-items-test-${randomUUID()}.sqlite`);
	process.env.MUONA_DB_PATH = path;
});

afterEach(() => {
	closeDb();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
	delete process.env.MUONA_DB_PATH;
});

// Printed lines, stored the way a sync does it.
function storeReceipt(
	id: string,
	at: string,
	total: number,
	lines: string[] | null,
	store = "S-market Testilä",
): void {
	upsertReceiptSummary({
		receiptId: id,
		placeOfBusinessCode: "1",
		placeOfBusinessName: store,
		transactionStart: at,
		totalAmount: total,
	});
	if (lines === null) return;
	const printed = total.toFixed(2).replace(".", ",");
	const text = ["KAUPPA", ...lines, `YHTEENSÄ    ${printed}`].join("\n");
	saveReceiptDetail(id, text, parseReceiptText(text));
}

const august = { startDate: "2026-08-01", endDate: "2026-08-31" };

describe("the period", () => {
	test("includes both days whole, in Finnish time whatever offset is stored", () => {
		const stored: [string, string][] = [
			["before", "2026-07-31T23:59:59+03:00"],
			["first", "2026-08-01T00:00:00+03:00"],
			["first-utc", "2026-07-31T21:30:00Z"],
			["last", "2026-08-31T23:59:59.999+03:00"],
			["after-utc", "2026-08-31T21:00:00Z"],
			["after", "2026-09-01T00:00:00+03:00"],
		];
		for (const [id, at] of stored) storeReceipt(id, at, 1, ["TESTILEIPÄ    1,00"]);
		const { lines, purchases } = readPurchases(august);
		expect(lines.map((l) => [l.receiptId, l.date]).sort()).toEqual([
			["first", "2026-08-01"],
			["first-utc", "2026-08-01"],
			["last", "2026-08-31"],
		]);
		expect(purchases).toBe(3);
	});

	test("one winter day is one day", () => {
		storeReceipt("a", "2026-12-31T23:30:00+02:00", 1, ["TESTILEIPÄ    1,00"]);
		const day = { startDate: "2026-12-31", endDate: "2026-12-31" };
		expect(readPurchases(day).lines).toHaveLength(1);
	});

	test("weeks start on Monday, also over the new year", () => {
		expect(weekOf("2026-08-03")).toBe("2026-08-03");
		expect(weekOf("2026-08-09")).toBe("2026-08-03");
		expect(weekOf("2027-01-01")).toBe("2026-12-28");
	});
});

describe("what counts", () => {
	test("deposits and discounts printed on a receipt are no products, a return is", () => {
		storeReceipt("a", "2026-08-03T10:00:00+03:00", 3.9, [
			"TESTIJUOMA    2,00",
			"PANTTI KMP0,351-0,999L, K    0,20",
			"PULLOPALAUTUS    -1,00",
			"TESTIJUUSTO    4,00",
			"% ALENNUS   30%    0,30-",
			"TESTIPAITA    -1,00",
		]);
		expect(readPurchases(august).lines.map((l) => [l.kind, l.quantity, l.total])).toEqual([
			["product", 1, 2],
			["deposit", null, 0.2],
			["deposit", null, -1],
			["product", 1, 4],
			["discount", null, -0.3],
			["product", -1, -1],
		]);
	});

	test("fuel and car washes are kept apart from products", () => {
		const pump = ["3 TEST DIES 40,00  1,500      60,00 EUR"];
		storeReceipt("a", "2026-08-03T10:00:00+03:00", 60, pump, "ABC Testilä");
		storeReceipt("b", "2026-08-04T10:00:00+03:00", 20, ["TESTIPESU    20,00"], "ABC Testilä");
		storeReceipt("c", "2026-08-05T10:00:00+03:00", 19, [
			"LATTIAPESU    4,00",
			"TESTI AUTOPESULA    15,00",
		]);
		const { lines } = readPurchases(august);
		expect(lines.map((l) => [l.name, l.kind, l.quantity, l.unit])).toEqual([
			["TEST DIES", "fuel", 40, "L"],
			["TESTIPESU", "car_wash", null, null],
			["LATTIAPESU", "product", 1, "KPL"],
			["TESTI AUTOPESULA", "car_wash", null, null],
		]);
		expect(totalsPerProduct(lines).map((p) => p.name)).toEqual(["LATTIAPESU"]);
	});

	test("web shop charges are no products", () => {
		storeReceipt("a", "2026-08-03T10:00:00+03:00", 15, [
			"VERKKOK.PAKKAUSMATERIAALIMAKSU    1,00",
			"VERKKOK.TOIMITUSMAKSU    2,00",
			"KOTIINKULJETUS    3,00",
			"KERÄILYMAKSU    4,00",
			"VERKKOKASSI PUUVILLA    5,00",
		]);
		expect(readPurchases(august).lines.map((l) => l.kind)).toEqual([
			"packaging",
			"delivery",
			"delivery",
			"fee",
			"product",
		]);
	});

	test("purchases whose lines are missing or do not add up are counted", () => {
		storeReceipt("a", "2026-08-03T10:00:00+03:00", 12.5, null);
		storeReceipt("b", "2026-08-04T10:00:00+03:00", 5, ["TESTILEIPÄ    4,00"]);
		expect(readPurchases(august)).toMatchObject({
			purchases: 2,
			total: 17.5,
			withoutLines: { count: 1, total: 12.5 },
			mismatched: { count: 1, difference: -1 },
		});
	});

	test("nothing stored", () => {
		expect(readPurchases(august)).toEqual({
			purchases: 0,
			total: 0,
			firstDate: null,
			lastDate: null,
			withoutLines: { count: 0, total: 0 },
			mismatched: { count: 0, difference: 0 },
			lines: [],
		});
	});
});

describe("multi-buy offers", () => {
	test("one product goes by its own name, with the pieces bought", () => {
		storeReceipt("a", "2026-08-03T10:00:00+03:00", 8.2, [
			"*TASAERÄ 2 KPL / 3,00 €               3,00 *",
			"  *TESTIMAKKARA                       *",
			"    2 KPL       1,99 €/KPL    3,98",
			"  KAMPANJA                   -0,98",
			"*TESTIMAKKARA                         1,99 *",
			"*TASAERÄ 2 KPL / 3,21 €               3,21 *",
			"  *TESTIJUOMA 0,5L         1,79 *",
			"  *TESTIJUOMA 0,5L         1,79 *",
			"  KAMPANJA                   -0,37",
		]);
		expect(totalsPerProduct(readPurchases(august).lines)).toMatchObject([
			{ name: "TESTIMAKKARA", times: 1, quantities: { KPL: 3 }, total: 4.99 },
			{ name: "TESTIJUOMA 0,5L", times: 1, quantities: { KPL: 2 }, total: 3.21 },
		]);
	});

	test("different products are told apart by their prices", () => {
		storeReceipt("a", "2026-08-03T10:00:00+03:00", 4, [
			"KAMPANJA                    4,00",
			"  TESTIKEKSI                3,00",
			"  TESTISUKLAA               2,00",
			"  ALENNUS                   -1,00",
		]);
		expect(totalsPerProduct(readPurchases(august).lines)).toMatchObject([
			{ name: "TESTIKEKSI", total: 2.4 },
			{ name: "TESTISUKLAA", total: 1.6 },
		]);
	});

	test("without prices that explain the offer they stay together under all their names", () => {
		storeReceipt("a", "2026-08-03T10:00:00+03:00", 4.6, [
			"*TASAERÄ 2 KPL / 4,60 €               4,60 *",
			"  *VADELMAJUOMA 0,5L         2,79 *",
			"  *ANANASJUOMA 0,5L          2,79 *",
			"  KAMPANJA                   -0,50",
		]);
		expect(totalsPerProduct(readPurchases(august).lines)).toMatchObject([
			{ name: "TASAERÄ: ANANASJUOMA 0,5L + VADELMAJUOMA 0,5L", quantities: { KPL: 2 }, total: 4.6 },
		]);
	});
});

describe("totals per product", () => {
	test("count purchases and weeks, not lines, and net a return", () => {
		storeReceipt("a", "2026-08-03T10:00:00+03:00", 2, ["LEIPÄ    1,00", "LEIPÄ    1,00"]);
		storeReceipt("b", "2026-08-05T10:00:00+03:00", 1, ["LEIPÄ    1,00"]);
		storeReceipt("c", "2026-08-10T10:00:00+03:00", 1.1, ["LEIPÄ    1,10"]);
		storeReceipt("d", "2026-08-20T10:00:00+03:00", 0, ["LEIPÄ    -1,00", "SUOLA    1,00"]);
		expect(totalsPerProduct(readPurchases(august).lines)[0]).toEqual({
			name: "LEIPÄ",
			category: "unknown",
			chain: "s-ryhma",
			times: 3,
			weeks: 2,
			quantities: { KPL: 3 },
			total: 3.1,
			firstDate: "2026-08-03",
			lastDate: "2026-08-10",
		});
	});

	test("a return's printed quantity lowers the pieces bought", () => {
		storeReceipt("a", "2026-08-03T10:00:00+03:00", 6, ["PAITA    6,00", "  3 KPL   2,00 €/KPL"]);
		storeReceipt("b", "2026-08-04T10:00:00+03:00", -2, ["PAITA    -2,00", "  -1 KPL   2,00 €/KPL"]);
		expect(totalsPerProduct(readPurchases(august).lines)).toMatchObject([
			{ name: "PAITA", times: 1, quantities: { KPL: 2 }, total: 4 },
		]);
	});

	test("weight and pieces of one product are not added together", () => {
		storeReceipt("a", "2026-08-03T10:00:00+03:00", 3.5, [
			"BANAANI    1,56",
			"  0,784 KG   1,99 €/KG",
			"BANAANI    1,44",
			"  0,722 KG   1,99 €/KG",
			"BANAANI    0,50",
		]);
		expect(totalsPerProduct(readPurchases(august).lines)[0]?.quantities).toEqual({
			KG: 1.506,
			KPL: 1,
		});
	});

	test("only the exact same name is one product", () => {
		storeReceipt("a", "2026-08-03T10:00:00+03:00", 3, [
			"TESTIMAITO 1L    1,00",
			"TESTIMAITO 1 L    1,00",
			"TESTIMAITO 1L    1,00",
		]);
		const rows = totalsPerProduct(readPurchases(august).lines);
		expect(rows.map((r) => [r.name, r.total])).toEqual([
			["TESTIMAITO 1L", 2],
			["TESTIMAITO 1 L", 1],
		]);
	});
});
