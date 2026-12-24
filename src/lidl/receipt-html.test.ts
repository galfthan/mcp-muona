import { describe, expect, test } from "bun:test";
import { decodeEntities } from "./html.ts";
import { correctStoredLidlReceipt, parseLidlReceipt } from "./receipt-html.ts";
import { article, discount, receiptHtml } from "./test-fakes.ts";

const parse = (...lines: string[]) => parseLidlReceipt(receiptHtml(lines)).parsed;

const milk = article({ line: 1, id: "1", name: "Maito", price: "1,00", quantity: "2" });

describe("articles", () => {
	test("pieces, one piece and a weight, each counted once", () => {
		const { items, total, unparsedLines } = parse(
			article({ line: 1, id: "1", name: "Testikaurajuoma", price: "1,29", quantity: "2" }),
			article({ line: 3, id: "2", name: "Testijuusto Emmental", price: "2,49" }),
			article({ line: 4, id: "3", name: "Tomaatti", price: "1,99", quantity: "0,692" }),
		);
		expect(items).toEqual([
			{
				name: "Testikaurajuoma",
				total: 2.58,
				quantity: 2,
				unit: "KPL",
				unitPrice: 1.29,
				notes: [],
			},
			{
				name: "Testijuusto Emmental",
				total: 2.49,
				quantity: 1,
				unit: "KPL",
				unitPrice: 2.49,
				notes: [],
			},
			{ name: "Tomaatti", total: 1.38, quantity: 0.692, unit: "KG", unitPrice: 1.99, notes: [] },
		]);
		expect(total).toBe(6.45);
		expect(unparsedLines).toEqual([]);
	});

	test("the quantity line may share the name line's id", () => {
		const twoLines = article({ line: 1, id: "1", name: "Maito", price: "1,00", quantity: "3" });
		expect(parse(twoLines.replaceAll("line_2", "line_1")).total).toBe(3);
	});

	test("the same article bought twice apart is two lines", () => {
		const { items, total } = parse(
			article({ line: 1, id: "1", name: "Maito", price: "1,00" }),
			article({ line: 2, id: "1", name: "Maito", price: "1,00" }),
			article({ line: 3, id: "1", name: "Maito", price: "1,00", quantity: "2" }),
		);
		expect(items.map((i) => i.quantity)).toEqual([1, 1, 2]);
		expect(total).toBe(4);
	});

	test("a name that begins like a quantity line is a product", () => {
		const { items } = parse(
			article({ line: 1, id: "1", name: "Vesi", price: "1,00" }),
			article({ line: 2, id: "1", name: "2 x 1,5 l vesi", price: "1,00" }),
		);
		expect(items).toHaveLength(2);
	});

	test("deposits, returned bottles and returned goods", () => {
		const { items, total } = parse(
			article({ line: 1, id: "1", name: "Pantti 0,15", price: "0,15", quantity: "6" }),
			article({ line: 3, id: "2", name: "Pullonpalautus", price: "-0,40" }),
			article({ line: 4, id: "3", name: "Leip&auml;", price: "2,00", quantity: "-1" }),
		);
		expect(items.map((i) => [i.name, i.total])).toEqual([
			["Pantti 0,15", 0.9],
			["Pullonpalautus", -0.4],
			["Leipä", -2],
		]);
		expect(total).toBe(-1.5);
	});

	test("half a cent rounds up", () => {
		// 0.5 * 2.01 is 1.00499... as a float.
		expect(
			parse(article({ line: 1, id: "1", name: "X", price: "2,01", quantity: "0,500" })).total,
		).toBe(1.01);
	});

	test("an article without a price is not dropped in silence", () => {
		const { items, unparsedLines } = parse(
			article({ line: 1, id: "1", name: "Outo", price: "" }),
			article({ line: 2, id: "2", name: "Maito", price: "1,00" }),
		);
		expect(items).toHaveLength(1);
		expect(unparsedLines[0]).toStartWith("Outo");
	});
});

describe("discounts", () => {
	test("lower the total of the article above, whatever its minus is", () => {
		for (const minus of ["-", "&#8211;", "&ndash;", "&minus;", "\u2212", "&#x2013;"]) {
			expect(parse(milk, discount(3, "Lidl Plus -alennus", `${minus}0,40`)).items).toEqual([
				{
					name: "Maito",
					total: 1.6,
					quantity: 2,
					unit: "KPL",
					unitPrice: 1,
					discount: -0.4,
					notes: ["Lidl Plus -alennus"],
				},
			]);
		}
	});

	test("several add up", () => {
		const { items } = parse(milk, discount(3, "Kuponki", "-0,40"), discount(4, "-20 %", "-0,32"));
		expect(items).toMatchObject([{ total: 1.28, discount: -0.72, notes: ["Kuponki", "-20 %"] }]);
	});

	test("older receipts mark them only by bold print", () => {
		const old =
			'<span id="purchase_list_line_3"></span><span id="purchase_list_line_3" class="css_bold">Hinnanalennus</span>' +
			'<span id="purchase_list_line_3">      </span><span id="purchase_list_line_3" class="css_bold">-0,04</span>';
		expect(parse(milk, old).items).toMatchObject([{ total: 1.96, notes: ["Hinnanalennus"] }]);
	});

	test("one larger than its article is a line of its own", () => {
		const { items, total } = parse(milk, discount(3, "5 € ostoksista", "-5,00"));
		expect(items.map((i) => [i.name, i.total])).toEqual([
			["Maito", 2],
			["Alennus: 5 € ostoksista", -5],
		]);
		expect(total).toBe(-3);
	});
});

describe("lines printed as one text", () => {
	const line = (n: number, text: string) => `<span id="purchase_list_line_${n}">${text}</span>`;

	test("a bottle refund is a line of its own", () => {
		const { items, total } = parse(milk, line(3, "Panttipalautus            &minus;1,85  A"));
		expect(items.map((i) => [i.name, i.total])).toEqual([
			["Maito", 2],
			["Panttipalautus", -1.85],
		]);
		expect(total).toBe(0.15);
	});

	test("a coupon after the subtotal is off the whole receipt, not the last article", () => {
		const subtotal =
			'<span id="purchase_list_line_4" class="css_bold">V&auml;lisumma</span>' +
			'<span id="purchase_list_line_4">      </span><span id="purchase_list_line_4" class="css_bold">2,00</span>';
		const { items, total, unparsedLines } = parse(
			milk,
			line(3, "          -------"),
			subtotal,
			line(5, "Bonuskuponki                      &minus;1,00"),
		);
		expect(items.map((i) => [i.name, i.total])).toEqual([
			["Maito", 2],
			["Alennus: Bonuskuponki", -1],
		]);
		expect(total).toBe(1);
		expect(unparsedLines).toEqual([]);
	});

	test("on older receipts a discount is one text too, under its article", () => {
		const { items, total } = parse(
			milk,
			line(3, "     2 kpl 1,5 eurolla             -0,50"),
			line(4, "     Bonuskuponki                  -0,10"),
			article({ line: 5, id: "2", name: "Leip&auml;", price: "3,00" }),
		);
		expect(items).toMatchObject([
			{ name: "Maito", total: 1.4, discount: -0.6, notes: ["2 kpl 1,5 eurolla", "Bonuskuponki"] },
			{ name: "Leipä", total: 3 },
		]);
		expect(total).toBe(4.4);
	});

	test("a discount under a bottle refund is not the article's before it", () => {
		const { items } = parse(
			milk,
			line(3, "Panttipalautus            -1,00  A"),
			line(4, "Bonuskuponki              -0,10"),
		);
		expect(items.map((i) => i.total)).toEqual([2, -1, -0.1]);
	});

	test("a weight without attributes is no line of its own", () => {
		expect(parse(milk, line(3, "   0,692 kg x  1,99 EUR/kg")).unparsedLines).toEqual([]);
	});
});

describe("receipts stored with their discounts apart", () => {
	const bought = (name: string, total: number) => ({
		name,
		total,
		quantity: 1,
		unit: "KPL",
		unitPrice: total,
		notes: [],
	});
	const off = (label: string, total: number) => ({ name: `Alennus: ${label}`, total, notes: [] });

	test("get them into the articles, and a second run changes nothing", () => {
		const stored = [bought("Maito", 2), off("ALENNUS 30%", -0.6), off("Bonuskuponki", -0.1)];
		const once = correctStoredLidlReceipt("Lidl Testilä\nYHTEENSÄ    1,30", stored);
		expect(once.items).toEqual([
			{
				...bought("Maito", 1.3),
				unitPrice: 2,
				discount: -0.7,
				notes: ["ALENNUS 30%", "Bonuskuponki"],
			},
		]);
		expect(once.total).toBe(1.3);
		expect(correctStoredLidlReceipt("Lidl Testilä", once.items).items).toEqual(once.items);
	});

	test("one off the whole receipt, or larger than its article, stays apart", () => {
		const text = "Maito   2,00\nVälisumma   1,50\nBonuskuponki   −1,00\nYHTEENSÄ   0,50";
		const stored = [bought("Maito", 2), off("ALENNUS", -0.5), off("Bonuskuponki", -1)];
		expect(correctStoredLidlReceipt(text, stored).items.map((i) => [i.name, i.total])).toEqual([
			["Maito", 1.5],
			["Alennus: Bonuskuponki", -1],
		]);
		const large = [bought("Maito", 2), off("Bonuskuponki", -5)];
		expect(correctStoredLidlReceipt("", large).items).toEqual(large);
	});

	test("a bottle refund takes none", () => {
		const stored = [{ name: "Panttipalautus", total: -1, notes: [] }, off("Bonuskuponki", -0.1)];
		expect(correctStoredLidlReceipt("", stored).items).toEqual(stored);
	});
});

test("the text is what was printed, without the markup", () => {
	const { rawText, parsed } = parseLidlReceipt(
		receiptHtml([article({ line: 1, id: "1", name: "J&auml;&auml;tel&ouml;", price: "1,00" })]),
	);
	expect(rawText).toContain("Jäätelö");
	expect(rawText).not.toMatch(/[<>]|&\w+;|font-weight/);
	expect(rawText.split("\n").length).toBeGreaterThan(5);
	expect(rawText).toContain("\nYHTEENSÄ");
	expect(parsed.storeHeader).toBe("Lidl Testilä");
});

test("something that is no receipt gives nothing, and no total", () => {
	expect(parseLidlReceipt("<p>Ei kuittia</p>")).toMatchObject({
		rawText: "Ei kuittia",
		parsed: { items: [], total: null },
	});
	expect(parseLidlReceipt("")).toMatchObject({ rawText: "", parsed: { items: [], total: null } });
});

test("entities", () => {
	expect(decodeEntities("K&auml;yt&ouml; &#8364; &#xe4; &euro;&nbsp;&amp;lt; &unknown; &")).toBe(
		"Käytö € ä € &lt; &unknown; &",
	);
});
