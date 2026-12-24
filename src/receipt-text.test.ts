import { describe, expect, test } from "bun:test";
import { parseReceiptText } from "./receipt-text.ts";

// Synthetic receipt modeled on the real S-market POS printout layout
// (starred item lines, weighed items, TASAERÄ multi-buy groups, campaign discounts).
const SAMPLE = `
   TESTIOSUUSKAUPPA 0000000-0
     S-MARKET TESTILÄ 010-0000000

K001   M000001/0001    1.1.2026   12:00

ASIAKASOMISTAJAN edut on huomioitu.
------------------------------------------
*KASVISSEKOITUS PAKASTE               3,77 *
*KANAN KOIPIREISI MARINOI             3,66 *
  1,126 KG          3,25 €/KG
*TASAERÄ 2 KPL / 3,00 €               3,00 *
  *MEETVURSTI                       *
    2 KPL       1,99 €/KPL    3,98
  KAMPANJA                   -0,98
*KEVYTMAITOJUOMA LAKTON               1,39 *
*BANAANI                              1,56 *
  0,784 KG          1,99 €/KG
------------------------------------------
YHTEENSÄ                            13,38

BONUSTA KERRYTTÄVÄT OSTOT    13,38
     Jäsennumero ****  **0000

KORTTITAPAHTUMA
Debit/Veloitus                13,38 EUR

ALV         VEROTON     VERO   VEROLLINEN
6  13,50%     11,79     1,59        13,38
YHTEENSÄ      11,79     1,59        13,38
`;

describe("parseReceiptText", () => {
	const parsed = parseReceiptText(SAMPLE);

	test("finds all item lines", () => {
		expect(parsed.items.map((i) => i.name)).toEqual([
			"KASVISSEKOITUS PAKASTE",
			"KANAN KOIPIREISI MARINOI",
			"MEETVURSTI",
			"KEVYTMAITOJUOMA LAKTON",
			"BANAANI",
		]);
	});

	test("parses item totals as numbers", () => {
		expect(parsed.items.map((i) => i.total)).toEqual([3.77, 3.66, 3.0, 1.39, 1.56]);
	});

	test("attaches weight and unit price to weighed items", () => {
		const chicken = parsed.items[1];
		expect(chicken?.quantity).toBe(1.126);
		expect(chicken?.unit).toBe("KG");
		expect(chicken?.unitPrice).toBe(3.25);

		const banana = parsed.items[4];
		expect(banana?.quantity).toBe(0.784);
		expect(banana?.unitPrice).toBe(1.99);
	});

	test("a TASAERÄ block is its product, with the quantity and the offer's discount", () => {
		const group = parsed.items[2];
		expect(group?.quantity).toBe(2);
		expect(group?.unit).toBe("KPL");
		expect(group?.unitPrice).toBe(1.99);
		expect(group?.discount).toBe(-0.98);
		expect(group?.notes).toContain("TASAERÄ 2 KPL / 3,00 €");
		expect(group?.notes).toContain("KAMPANJA");
	});

	test("reads the receipt total and stops at YHTEENSÄ", () => {
		expect(parsed.total).toBe(13.38);
		// VAT table and card payment lines must not leak into items
		expect(parsed.items).toHaveLength(5);
	});

	test("captures the store header", () => {
		expect(parsed.storeHeader).toBe("TESTIOSUUSKAUPPA 0000000-0");
	});
});

describe("parseReceiptText edge cases", () => {
	test("empty input", () => {
		const parsed = parseReceiptText("");
		expect(parsed.items).toEqual([]);
		expect(parsed.total).toBeNull();
	});

	test("unstarred item lines (other chains)", () => {
		const parsed = parseReceiptText(
			["HEADER", "----------", "KAHVIPAKETTI            4,99", "YHTEENSÄ     4,99"].join("\n"),
		);
		expect(parsed.items).toEqual([{ name: "KAHVIPAKETTI", total: 4.99, notes: [] }]);
		expect(parsed.total).toBe(4.99);
	});

	test("negative item lines (pantti return)", () => {
		const parsed = parseReceiptText(
			["HEADER", "----------", "PULLOPALAUTUS          -1,20", "YHTEENSÄ     0,00"].join("\n"),
		);
		expect(parsed.items[0]?.total).toBe(-1.2);
	});

	test("fuel-pump receipt: mixed-case Yhteensä with EUR suffix, VAT row excluded", () => {
		const parsed = parseReceiptText(
			[
				"ABC TESTI",
				"KORTTIAUTOMAATTI",
				"REF.  111111E  01.01.26 12:00:00  AUT: 00",
				"1 BE 95 E10  30,00  2,000      60,00 EUR",
				"ALV  %   Veroton     Vero Verollinen",
				"25,50      47,81    12,19      60,00 EUR",
				"Yhteensä                       60,00 EUR",
				"Debit/Veloitus                 60,00 EUR",
			].join("\n"),
		);
		expect(parsed.total).toBe(60);
		expect(parsed.items).toEqual([
			{ name: "BE 95 E10", total: 60, quantity: 30, unit: "L", unitPrice: 2, notes: [] },
		]);
	});

	test("a line shaped like a pump's whose figures do not multiply stays as printed", () => {
		const parsed = parseReceiptText(
			["HEADER", "2 TESTILEVY 30,00  2,000      45,00 EUR", "Yhteensä     45,00 EUR"].join("\n"),
		);
		expect(parsed.items).toEqual([{ name: "2 TESTILEVY 30,00  2,000", total: 45, notes: [] }]);
	});

	test("EV-charging receipt: VÄLISUMMA not doubled, KWH quantity attached", () => {
		const parsed = parseReceiptText(
			[
				"ABC",
				"----------------------------------------",
				"SUURTEHOLATAUS KWH                  3,50",
				"  10,000 KWH 0,35 €/KWH",
				"----------------------------------------",
				"VÄLISUMMA                           3,50",
				"YHTEENSÄ                            3,50",
				"MAKSUTAPA                    Korttimaksu",
			].join("\n"),
		);
		expect(parsed.total).toBe(3.5);
		expect(parsed.items).toHaveLength(1);
		expect(parsed.items[0]?.quantity).toBe(10);
		expect(parsed.items[0]?.unit).toBe("KWH");
	});

	test("indented PANTTI lines inside TASAERÄ blocks are real charges", () => {
		const parsed = parseReceiptText(
			[
				"KAUPPA",
				"------------------------------------------",
				"*TASAERÄ 2 KPL / 4,60 €               4,60 *",
				"  *VADELMA-MELONI 0,5L         2,79 *",
				"  *MULTI B+C 0,5L              2,79 *",
				"  KAMPANJA                   -0,98",
				"  *PANTTI KMP 0,351-0,99L, V          0,20 *",
				"*ANANAS SOKERITON 0,5L                1,43 *",
				"*PANTTI KMP0,351-0,999L, K            0,20 *",
				"------------------------------------------",
				"YHTEENSÄ                             6,43",
			].join("\n"),
		);
		const sum = parsed.items.reduce((a, i) => a + i.total, 0);
		expect(sum).toBeCloseTo(6.43, 2);
		expect(parsed.items.map((i) => i.name)).toContain("PANTTI KMP 0,351-0,99L, V");
		expect(parsed.items.slice(0, 2).map((i) => [i.name, i.total, i.discount])).toEqual([
			["VADELMA-MELONI 0,5L", 2.3, -0.49],
			["MULTI B+C 0,5L", 2.3, -0.49],
		]);
	});

	test("old format (pre-2023): dot decimals, EUR/KG unit prices, integer KPL groups", () => {
		const parsed = parseReceiptText(
			[
				"   ETELÄ-KARJALAN OSUUSKAUPPA 0162170-6",
				"    S-MARKET TESTILÄ 010 00 00000",
				"1  K1  M000001/0002   12:00   01-01-2019",
				"MUOVIKASSI 40L VALKOINEN           0.20 ",
				"LIBERO UP&GO 6 MEGA               15.39 ",
				"RASVATON MAITO                     4.50 ",
				"     6 KPL       0.75 EUR/KPL",
				"PAPRIKA PUNAINEN IRTO              1.69 ",
				"  0.490 KG       3.45 EUR/KG",
				"                              ----------",
				"YHTEENSÄ                          21.78 ",
				"KORTTITAPAHTUMA",
			].join("\n"),
		);
		expect(parsed.total).toBe(21.78);
		const sum = parsed.items.reduce((a, i) => a + i.total, 0);
		expect(sum).toBeCloseTo(21.78, 2);
		const milk = parsed.items.find((i) => i.name === "RASVATON MAITO");
		expect(milk?.quantity).toBe(6);
		expect(milk?.unit).toBe("KPL");
		expect(milk?.unitPrice).toBe(0.75);
		const paprika = parsed.items.find((i) => i.name === "PAPRIKA PUNAINEN IRTO");
		expect(paprika?.quantity).toBe(0.49);
		expect(paprika?.unit).toBe("KG");
	});

	test("old format trailing-minus discounts reduce the item sum", () => {
		const parsed = parseReceiptText(
			[
				"   OSUUSKAUPPA",
				"    S-MARKET TESTILÄ",
				"JÄÄSALAATTI PAK.                   2.30 ",
				"% ALENNUS   30%                    0.42-",
				"YHTEENSÄ                           1.88 ",
			].join("\n"),
		);
		expect(parsed.total).toBe(1.88);
		const sum = parsed.items.reduce((a, i) => a + i.total, 0);
		expect(sum).toBeCloseTo(1.88, 2);
		const discount = parsed.items.find((i) => i.name.includes("ALENNUS"));
		expect(discount?.total).toBeCloseTo(-0.42, 2);
	});

	test("VAT table rows are not counted as items (no letters before the price)", () => {
		const parsed = parseReceiptText(
			[
				"   OSUUSKAUPPA",
				"    S-MARKET TESTILÄ",
				"KAHVI                              4.99 ",
				"YHTEENSÄ                           4.99 ",
				"ALV         VEROTON     VERO   VEROLLINEN",
				"6  13,50%      4,39     0,60         4,99",
			].join("\n"),
		);
		expect(parsed.items).toHaveLength(1);
		expect(parsed.items[0]?.name).toBe("KAHVI");
	});

	test("unrecognized top-level lines are preserved", () => {
		const parsed = parseReceiptText(
			["HEADER", "JOTAIN OUTOA ILMAN HINTAA", "YHTEENSÄ     1,00"].join("\n"),
		);
		expect(parsed.unparsedLines).toContain("JOTAIN OUTOA ILMAN HINTAA");
	});
});

test("a receipt in Swedish: pieces, weight, deposit and campaign", () => {
	const parsed = parseReceiptText(
		[
			"TESTHANDELSLAGET 0000000-0",
			"------------------------------------------",
			"*TESTBRÖD                             3,00 *",
			"  2 ST.             1,50 €/ST.",
			"*TESTÄPPLE                            1,00 *",
			"  0,500 KG          2,00 €/KG",
			"*TESTOST                              4,00 *",
			"  KAMPANJ                   -1,00",
			"*PANT 0,15 EUR BURK                   0,30 *",
			"  2 ST              0,15 €/ST",
			"------------------------------------------",
			"TOTALT                               8,30",
		].join("\n"),
	);
	expect(parsed.items).toEqual([
		{ name: "TESTBRÖD", total: 3, quantity: 2, unit: "KPL", unitPrice: 1.5, notes: [] },
		{ name: "TESTÄPPLE", total: 1, quantity: 0.5, unit: "KG", unitPrice: 2, notes: [] },
		{ name: "TESTOST", total: 4, discount: -1, notes: ["KAMPANJ"] },
		{
			name: "PANT 0,15 EUR BURK",
			total: 0.3,
			quantity: 2,
			unit: "KPL",
			unitPrice: 0.15,
			notes: [],
		},
	]);
});

test("a returned product has a negative quantity and total", () => {
	const parsed = parseReceiptText(
		[
			"HEADER",
			"PALAUTUS:",
			"*TESTIPAITA                         -40,00 *",
			"  -2 KPL           20,00 €/KPL",
			"YHTEENSÄ                            -40,00",
		].join("\n"),
	);
	expect(parsed.items).toEqual([
		{ name: "TESTIPAITA", total: -40, quantity: -2, unit: "KPL", unitPrice: 20, notes: [] },
	]);
});

describe("parseReceiptText on offers", () => {
	const parse = (lines: string[], total: string) =>
		parseReceiptText(["HEADER", ...lines, `YHTEENSÄ     ${total}`].join("\n")).items;

	test("the products share the discount by their price, and cents are not lost", () => {
		for (const offer of ["KAMPANJA", "YHTEISHINTA 5,00 €", "PARTI 3 ST. / 5,00 €"]) {
			const items = parse(
				[
					`*${offer}                    5,00 *`,
					"  *TESTISIPSI ERITTÄIN PITKÄ NIMI 250G 3,00 *",
					"  *TESTIDIPPI                  2,00 *",
					"  *TESTIKASTIKE                1,00 *",
					"  KAMPANJA                    -1,00",
				],
				"5,00",
			);
			expect(items).toEqual([
				{
					name: "TESTISIPSI ERITTÄIN PITKÄ NIMI 250G",
					total: 2.5,
					discount: -0.5,
					notes: [offer, "KAMPANJA"],
				},
				{ name: "TESTIDIPPI", total: 1.67, discount: -0.33, notes: [offer, "KAMPANJA"] },
				{ name: "TESTIKASTIKE", total: 0.83, discount: -0.17, notes: [offer, "KAMPANJA"] },
			]);
		}
	});

	test("a deposit under an offer keeps its own quantity", () => {
		const items = parse(
			[
				"*TASAERÄ 2 KPL / 3,00 €               3,00 *",
				"  *TESTIJUOMA 0,25L                 *",
				"    2 KPL       2,00 €/KPL    4,00",
				"  KAMPANJA                   -1,00",
				"  *PANTTI KMP 0 - 0,35L, V            0,30 *",
				"    2 KPL       0,15 €/KPL",
			],
			"3,30",
		);
		expect(items).toMatchObject([
			{ name: "TESTIJUOMA 0,25L", total: 3, quantity: 2, unitPrice: 2, discount: -1 },
			{ name: "PANTTI KMP 0 - 0,35L, V", total: 0.3, quantity: 2, unitPrice: 0.15 },
		]);
	});

	test("one whose products do not come to its price stays as printed", () => {
		const items = parse(
			["*TASAERÄ 2 KPL / 3,00 €               3,00 *", "  *TESTIDIPPI                  2,00 *"],
			"3,00",
		);
		expect(items).toMatchObject([{ name: "TASAERÄ 2 KPL / 3,00 €", total: 3 }]);
	});

	test("a product with its normal price under it is no offer", () => {
		const items = parse(
			[
				"*TESTIKAHVI                           1,50 *",
				"  NORM.                       2,00",
				"  KAMPANJA                   -0,50",
			],
			"1,50",
		);
		expect(items).toMatchObject([{ name: "TESTIKAHVI", total: 1.5, discount: -0.5 }]);
	});

	test("a product with a price in its name is no offer", () => {
		expect(parse(["*TESTIKORTTI 2,50                          2,50 *"], "2,50")).toEqual([
			{ name: "TESTIKORTTI 2,50", total: 2.5, notes: [] },
		]);
	});
});

describe("parseReceiptText totals", () => {
	test("a starred total ends the items, and the VAT table's total row is not the total", () => {
		const parsed = parseReceiptText(
			[
				"TESTIOSUUSKAUPPA 0000000-0",
				"------------------------------------------",
				"*TESTILEIPÄ                           2,50 *",
				"*TESTIJUUSTO                         10,88 *",
				"------------------------------------------",
				"*YHTEENSÄ                            13,38 *",
				"BONUSTA KERRYTTÄVÄT OSTOT            13,38",
				"KORTTIMAKSU                          13,38",
				"Credit/Veloitus                  13,38 EUR",
				"ALV         VEROTON     VERO   VEROLLINEN",
				"6  13,50%     11,79     1,59        13,38",
				"YHTEENSÄ      11,79     1,59        13,38",
			].join("\n"),
		);
		expect(parsed.total).toBe(13.38);
		expect(parsed.items.map((i) => i.name)).toEqual(["TESTILEIPÄ", "TESTIJUUSTO"]);
		expect(parsed.unparsedLines).toEqual([]);
	});

	test.each([
		"TOTALT                              113,38",
		"*TOTALT                           113,38 *",
	])("a receipt in Swedish: %s", (totalLine) => {
		const parsed = parseReceiptText(
			[
				"TESTHANDELSLAGET 0000000-0",
				"------------------------------------------",
				"*TESTBRÖD                             2,50 *",
				"*TESTOST                            110,88 *",
				"------------------------------------------",
				totalLine,
				"INKÖP SOM GER BONUS                 113,38",
				"Kredit/Debitering               113,38 EUR",
				"TOTALT        99,90    13,48       113,38",
			].join("\n"),
		);
		expect(parsed.total).toBe(113.38);
		expect(parsed.items.map((i) => i.name)).toEqual(["TESTBRÖD", "TESTOST"]);
	});

	test("a three-amount row alone never gives a total", () => {
		for (const row of [
			"YHTEENSÄ      11,79     1,59        13,38",
			"*YHTEENSÄ      11,79     1,59        13,38 *",
			"TOTALT        11,79     1,59        13,38",
		]) {
			expect(parseReceiptText(["HEADER", row].join("\n")).total).toBeNull();
		}
	});

	test("the Swedish bonus and card lines are no items even without a readable total", () => {
		const parsed = parseReceiptText(
			["HEADER", "INKÖP SOM GER BONUS    13,38", "Kredit/Debitering    13,38 EUR"].join("\n"),
		);
		expect(parsed.items).toEqual([]);
	});

	test("a product whose name starts like the total stays an item", () => {
		const parsed = parseReceiptText(
			["HEADER", "TOTALTVÄTT TEST       4,00", "YHTEENSÄ     4,00"].join("\n"),
		);
		expect(parsed.items.map((i) => i.name)).toEqual(["TOTALTVÄTT TEST"]);
	});

	test("returned bottles can make the total negative", () => {
		const parsed = parseReceiptText(
			["HEADER", "*PULLOPALAUTUS          -1,20 *", "*YHTEENSÄ     -1,20 *"].join("\n"),
		);
		expect(parsed.total).toBe(-1.2);
		expect(parsed.items).toHaveLength(1);
	});
});

describe("parseReceiptText on ABC station receipts", () => {
	const station = (printed: string[], total: string): string =>
		[
			"ABC TESTILÄ",
			"Testitie 1",
			"00000 TESTILÄ",
			"1.1.2026 12.00.00",
			...printed,
			`YHTEENSÄ: EUR                     ${total}`,
			"",
			"KORTTITAPAHTUMA",
			`Debit/Veloitus                 ${total} EUR`,
			"EUR ALV 0%                        10,00",
			"ALV %                             25,50",
			"ALV EUR                            2,55",
			`Yhteensä:                         ${total}`,
			`Bonusostoihin kirjattu 0000       ${total}`,
			"Viite:                   00000000000000",
		].join("\n");

	test.each(["TESTIETU PESUKAMPANJA", "TESTIETU PESUHINTA"])(
		"a car wash is one item with its discount: %s",
		(campaign) => {
			const parsed = parseReceiptText(
				station(["TESTIPESU x 1", "á 20,00", `${campaign} EUR 3,00 -`], "17,00"),
			);
			expect(parsed.items).toEqual([
				{
					name: "TESTIPESU",
					total: 17,
					quantity: 1,
					unit: "KPL",
					unitPrice: 20,
					discount: -3,
					notes: [campaign],
				},
			]);
			expect(parsed.total).toBe(17);
			expect(parsed.storeHeader).toBe("ABC TESTILÄ");
		},
	);

	test("several washes without a discount", () => {
		const parsed = parseReceiptText(station(["TESTIPESU x 2", "á 20,00"], "40,00"));
		expect(parsed.items).toEqual([
			{ name: "TESTIPESU", total: 40, quantity: 2, unit: "KPL", unitPrice: 20, notes: [] },
		]);
		expect(parsed.total).toBe(40);
	});

	// 33.33 l x 1.501 is 50.03: the litres are rounded, the charge is what was paid.
	test.each([
		["40,00", "1,500", "60,00", 60],
		["33,33", "1,501", "50,02", 50.02],
	])("fuel is one item in litres: %s l at %s", (litres, perLitre, printed, total) => {
		const parsed = parseReceiptText(
			station(
				[
					"Test Diesel",
					`Litraa                            ${litres}`,
					`Hinta  EUR/l                      ${perLitre}`,
				],
				printed,
			),
		);
		expect(parsed.items).toEqual([
			{
				name: "Test Diesel",
				total,
				quantity: Number(litres.replace(",", ".")),
				unit: "L",
				unitPrice: Number(perLitre.replace(",", ".")),
				notes: [],
			},
		]);
		expect(parsed.total).toBe(total);
	});

	test("no total is given when the lines do not come to the printed one", () => {
		const wash = ["TESTIPESU x 1", "á 20,00"];
		const unknown = parseReceiptText(station([...wash, "OUTO RIVI 5"], "25,00"));
		expect(unknown.total).toBeNull();
		expect(unknown.items.map((i) => i.name)).toEqual(["TESTIPESU"]);
		expect(unknown.unparsedLines).toContain("OUTO RIVI 5");

		const fuel = ["Test Diesel", "Litraa    40,00", "Hinta  EUR/l    1,500"];
		expect(parseReceiptText(station(fuel, "65,00")).total).toBeNull();
		expect(parseReceiptText(station([], "25,00")).total).toBeNull();
	});

	test("summary lines are no items even where no total is recognised", () => {
		const text = station([], "17,00").replace("YHTEENSÄ: EUR", "YHTEENSÄ: SEK");
		expect(parseReceiptText(text)).toMatchObject({ items: [], total: null });
	});
});
