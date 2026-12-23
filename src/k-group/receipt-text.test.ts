import { describe, expect, test } from "bun:test";
import type { KReceipt } from "./receipt-text.ts";
import { parseKReceipt, parseStoredKReceipt } from "./receipt-text.ts";
import { type FakeKReceipt, kReceiptText, priced } from "./test-fakes.ts";

function read(receipt: FakeKReceipt = {}): KReceipt {
	const parsed = parseKReceipt(kReceiptText(receipt));
	if (!parsed) throw new Error("not read as a receipt");
	return parsed;
}
const linesOf = ({ parsed }: KReceipt) => parsed.items.map((i) => [i.name, i.total]);

test("a whole receipt: shop, time, id, articles and what is off the total", () => {
	const receipt = read();
	expect(receipt).toMatchObject({
		receiptId: "k-1234567-8-20261223-K003-M012345-6789",
		businessId: "1234567-8",
		store: "K-Supermarket Testilä",
		transactionStart: "2026-12-23T18:05:00+02:00",
		totalAmount: 34.78,
	});
	const offer = ["TASAERÄ 2 KPL/3,90 EUR", "KAMPANJA-ETU"];
	expect(receipt.parsed.items).toEqual([
		{ name: "Testi rypäle tumma 500g", total: 1.95, discount: -2.04, notes: offer },
		{ name: "Testi rypäle 500g vihreä", total: 1.95, discount: -2.04, notes: offer },
		{ name: "Testi lanttusose 1kg Suomi", total: 5.95, notes: [] },
		{
			name: "Testi kirsikkatomaatti 250g",
			total: 5.98,
			quantity: 2,
			unit: "KPL",
			unitPrice: 2.99,
			notes: [],
		},
		{
			name: "Testi lohi tapaan",
			total: 20.02,
			quantity: 0.334,
			unit: "KG",
			unitPrice: 59.95,
			notes: [],
		},
		{ name: "Testi olut 2,8% 0,5l", total: 2.2, notes: [] },
		{
			name: "Tölkkipantti 0,15",
			total: 0.15,
			quantity: 1,
			unit: "KPL",
			unitPrice: 0.15,
			notes: [],
		},
		{ name: "Alennus: OMA PLUSSA-ETU ALENNUS%", total: -3.42, notes: [] },
	]);
	expect(receipt.parsed.total).toBe(34.78);
	expect(receipt.parsed.unparsedLines).toEqual([]);
});

test("the kept text ends with the purchase, and parses the same again", () => {
	const { rawText, parsed } = read();
	expect(rawText).toStartWith("           *K-Supermarket");
	expect(rawText).toContain("PLUSSAA KERRYTTÄVÄT OSTOT");
	expect(rawText).not.toMatch(/KORTT|\*{4}|1234$|Varmennus|ALV|TAKUU|vatkain/m);
	expect(parseStoredKReceipt(rawText)).toEqual(parsed);
});

describe("the end of the receipt", () => {
	const articles = [priced("Testimaito", "2,00")];
	const total = priced("YHTEENSÄ", "2,00");

	test("no customer card, and a payment under the total", () => {
		const receipt = read({ articles, sums: [total, priced("KORTTIMAKSU", "2,00")], customer: [] });
		expect(receipt.totalAmount).toBe(2);
		expect(linesOf(receipt)).toEqual([["Testimaito", 2]]);
		expect(receipt.rawText).not.toContain("KORTTIMAKSU");
	});

	test("several sums off the whole receipt", () => {
		const off = [priced("KUPONKI", "0,50-"), priced("OMA PLUSSA-ETU", "0,25-")];
		const receipt = read({ articles, sums: [total, ...off, priced("YHTEENSÄ", "1,25")] });
		expect(receipt.totalAmount).toBe(1.25);
		expect(receipt.parsed.total).toBe(1.25);
	});
});

describe("discounts and returns", () => {
	const sums = [priced("YHTEENSÄ", "1,00")];

	test("an offer's discount is split to the cent, by price", () => {
		const { parsed } = read({
			sums,
			articles: [
				"TASAERÄ 3 KPL/2,00 EUR",
				...["A", "B", "C"].map((name) => priced(`  Testi ${name}`, "1,00")),
				priced("KAMPANJA-ETU", "1,00-"),
				priced("Testileipä", "3,00"),
				priced("ALENNUS 30%", "0,90-"),
			],
		});
		expect(parsed.items.map((i) => [i.total, i.discount])).toEqual([
			[0.67, -0.33],
			[0.67, -0.33],
			[0.66, -0.34],
			[2.1, -0.9],
		]);
		expect(parsed.total).toBe(4.1);
	});

	test("bottles and goods returned are lines of their own", () => {
		const articles = [
			priced("Testimaito", "2,00"),
			priced("PULLOPALAUTUS", "0,80-"),
			priced("Testijuusto 5,5%", "1.004,50-"),
		];
		expect(linesOf(read({ sums, articles }))).toEqual([
			["Testimaito", 2],
			["PULLOPALAUTUS", -0.8],
			["Testijuusto 5,5%", -1004.5],
		]);
	});

	test("more off than the article cost is a line of its own", () => {
		const articles = [priced("Testimaito", "2,00"), priced("KUPONKI", "5,00-")];
		expect(linesOf(read({ sums, articles }))).toEqual([
			["Testimaito", 2],
			["Alennus: KUPONKI", -5],
		]);
	});
});

test("the business id's line may have no colon, and tells shops apart", () => {
	const { receiptId } = read({ businessLine: "Y-tunnus 7654321-0" });
	expect(receiptId).toStartWith("k-7654321-0-");
});

test("what is no purchase is no receipt", () => {
	const text = kReceiptText();
	const slip = text.slice(text.indexOf("\f"));
	for (const other of ["", "Hei", slip, text.replace("Y-tunnus", "Tunnus")]) {
		expect(parseKReceipt(other)).toBeNull();
	}
	expect(parseKReceipt(text.replaceAll("23.12.2026", "45.13.2026"))).toBeNull();
});
