// Parses the plain-text receiptData returned by the S-Etukortti receipts API
// into structured line items. The text is a fixed-width POS printout; the exact
// layout varies per chain, so parsing is tolerant: anything that doesn't match
// a known line shape is preserved in `unparsedLines` instead of being dropped.

// Raise this with every change that makes stored receipts parse differently:
// they are then parsed again once, at the next start (see store/reparse.ts).
export const PARSER_VERSION = 3;

export interface ReceiptItem {
	name: string;
	total: number;
	quantity?: number;
	unit?: string;
	unitPrice?: number;
	discount?: number;
	notes: string[];
}

export interface ParsedReceipt {
	items: ReceiptItem[];
	total: number | null;
	storeHeader: string | null;
	unparsedLines: string[];
}

export const cents = (euros: number): number => Math.round(euros * 100) / 100;

// A discount that belongs to no article. Named so that the purchase history takes
// it for a discount, not a return.
export const DISCOUNT_PREFIX = "Alennus: ";
export const discountLine = (label: string, amount: number): ReceiptItem => ({
	name: `${DISCOUNT_PREFIX}${label}`,
	total: amount,
	notes: [],
});

export const sumOf = (items: ReceiptItem[]): number =>
	cents(items.reduce((sum, item) => sum + item.total, 0));

// Over the articles an offer covers, by what each cost; whole cents, the last
// one taking what rounding leaves. More than they cost is a line of its own.
export function applyDiscount(
	items: ReceiptItem[],
	covered: ReceiptItem[],
	label: string,
	amount: number,
) {
	const cost = sumOf(covered);
	if (cost <= 0 || cost + amount < 0) {
		items.push(discountLine(label, amount));
		return;
	}
	let left = amount;
	covered.forEach((item, index) => {
		const isLast = index === covered.length - 1;
		const share = isLast ? left : cents((amount * item.total) / cost);
		left = cents(left - share);
		item.total = cents(item.total + share);
		item.discount = cents((item.discount ?? 0) + share);
		item.notes.push(label);
	});
}

function parseAmount(text: string): number {
	return Number.parseFloat(text.replace(",", "."));
}

// Amounts use a comma decimal on newer receipts ("1,56") and a dot on older
// ones (pre-2023, "15.39"); unit prices are marked "€/KG" or the older "EUR/KG".
const AMT = "\\d+[.,]\\d{2}";
const UNIT = "KG|L|KPL|KWH|ST\\.?";
const PER = "(?:€|EUR)";
// e.g. "*BANAANI CHIQUITA    1,56 *", "LIBERO UP&GO 6 MEGA   15.39" or
// fuel-pump "1 BE 95 E10  30,00  2,000      60,00 EUR"
const ITEM_LINE = new RegExp(`^\\*?(\\S.*?)\\s{2,}(-?${AMT})(?:\\s*EUR)?\\s*\\*?\\s*$`);
// e.g. "  0,784 KG   1,99 €/KG", "  10,000 KWH 0,35 €/KWH", "  2 ST.  1,50 €/ST."
// in Swedish or old "     2 KPL       1.15 EUR/KPL" (integer quantity, dot decimals,
// EUR/). A returned product has a negative quantity. Inside TASAERÄ blocks the line's
// sum follows: "2 KPL  1,99 €/KPL  3,98".
const QUANTITY_LINE = new RegExp(
	`^\\s+(-?\\d+(?:[.,]\\d+)?)\\s*(${UNIT})\\s+(${AMT})\\s*${PER}\\/(?:${UNIT})(?:\\s+(${AMT}))?\\s*$`,
	"i",
);

type PrintedQuantity = { quantity: number; unit: string; unitPrice: number };

// The line under a product that says how much of it was bought; `total` only
// where one is printed. Pieces are KPL in either language.
export function readQuantity(line: string): (PrintedQuantity & { total?: number }) | null {
	const [, quantity, unit, unitPrice, total] = line.match(QUANTITY_LINE) ?? [];
	if (!quantity || !unit || !unitPrice) return null;
	return {
		quantity: parseAmount(quantity),
		unit: /^ST/i.test(unit) ? "KPL" : unit.toUpperCase(),
		unitPrice: parseAmount(unitPrice),
		...(total ? { total: parseAmount(total) } : {}),
	};
}

// e.g. "  KAMPANJA                   -0,98" — a discount applied to the item above
const DISCOUNT_LINE = /^\s+(\S.*?)\s{2,}(-\d+[.,]\d{2})\s*$/;
// Older receipts write discounts with the minus after the amount, at column 0:
// "% ALENNUS   30%                    0.42-"
const TRAILING_MINUS_LINE = new RegExp(`^(\\S.*?)\\s{2,}(${AMT})-\\s*$`);
// "YHTEENSÄ   13,38", starred like the item lines on many receipts ("*YHTEENSÄ
//   13,38 *"), "TOTALT" on Swedish ones, "Yhteensä    60,00 EUR" at fuel pumps.
// Exactly one amount: the VAT table ends in a YHTEENSÄ row with three. Returned
// bottles can make it negative.
const TOTAL_LINE = new RegExp(
	`^\\*?(?:YHTEENSÄ|TOTALT)\\s+(-?${AMT})(?:\\s*EUR)?\\s*\\*?\\s*$`,
	"i",
);
const SEPARATOR_LINE = /^-{10,}\s*$/;
// Subtotal/summary rows that would otherwise look like priced item lines
// (VÄLISUMMA on EV-charging receipts would double the item sum). The Swedish
// ones are those seen on real receipts.
const SUMMARY_KEYWORD_LINE =
	/^(VÄLISUMMA|YHT\.|(?:YHTEENSÄ|TOTALT)[\s:]|(?:EUR )?ALV\b|BONUSTA|Bonusostoihin|KORTTITAPAHTUMA|Debit|Veloitus|INKÖP SOM GER BONUS|Kredit\/)/i;
// VAT table rows ("25,50  47,81  12,19  60,00 EUR", "6  13,50%  13,70  1,86")
// carry several amounts and, unlike a real product line, no letters in the part
// before the price. Requiring a letter keeps PANTTI/fuel lines (whose names
// contain digits like "PANTTI KMP0,351-0,999L") while dropping the VAT table.
const AMT_GLOBAL = new RegExp(`${AMT}`, "g");
const HAS_LETTER = /[A-Za-zÅÄÖåäö]/;
function looksLikeVatRow(body: string): boolean {
	return !HAS_LETTER.test(body) && (body.match(AMT_GLOBAL) ?? []).length >= 1;
}

// Litres are printed to two decimals and the price to three, so their product can
// be some cents off what was charged.
function isFuelPrice(euros: number, litres: number, perLitre: number): boolean {
	const rounding = 0.005 * perLitre + 0.0005 * litres + 0.005;
	return Math.abs(euros - litres * perLitre) <= rounding;
}

// An unattended pump prints everything on one line: pump number, fuel, litres and
// price per litre, before the sum ("1 BE 95 E10  30,00  2,000      60,00 EUR").
const PUMP_LINE = /^\d+\s+(\S.*?)\s+(\d+[.,]\d{2})\s+(\d+[.,]\d{3})$/;

function pumpItem(printed: string, total: number): ReceiptItem | null {
	const pump = printed.match(PUMP_LINE);
	if (!pump?.[1] || !pump[2] || !pump[3]) return null;
	const quantity = parseAmount(pump[2]);
	const unitPrice = parseAmount(pump[3]);
	if (!isFuelPrice(total, quantity, unitPrice)) return null;
	return { name: pump[1], total, quantity, unit: "L", unitPrice, notes: [] };
}

// Car washes and fuel at some ABC stations come on a layout of their own, without
// a price on the product's line: "TESTIPESU x 1" / "á 20,00" and "Test Diesel" /
// "Litraa 40,00" / "Hinta EUR/l 1,500". Only its total has "YHTEENSÄ: EUR".
const STATION_TOTAL = new RegExp(`^YHTEENSÄ:\\s*EUR\\s+(${AMT})$`);
const STATION_SERVICE = /^(\S.*?)\s+x\s+(\d+)$/;
const STATION_EACH = new RegExp(`^á\\s+(${AMT})$`);
const STATION_LITRES = /^Litraa\s+(\d+[.,]\d+)$/;
const STATION_PER_LITRE = /^Hinta\s+EUR\/l\s+(\d+[.,]\d+)$/;
// "TESTIETU PESUKAMPANJA EUR 5,00 -", under what it lowers the price of
const STATION_DISCOUNT = new RegExp(`^(\\S.*?)\\s+EUR\\s+(${AMT})\\s*-$`);

function stationItem(lines: string[]): { item: ReceiptItem; used: number } | null {
	const [first = "", second = "", third = ""] = lines;
	const service = first.match(STATION_SERVICE);
	const each = second.match(STATION_EACH);
	if (service?.[1] && service[2] && each?.[1]) {
		const quantity = Number(service[2]);
		const unitPrice = parseAmount(each[1]);
		const total = cents(quantity * unitPrice);
		return {
			item: { name: service[1], total, quantity, unit: "KPL", unitPrice, notes: [] },
			used: 2,
		};
	}
	const litres = second.match(STATION_LITRES);
	const perLitre = third.match(STATION_PER_LITRE);
	if (litres?.[1] && perLitre?.[1]) {
		const quantity = parseAmount(litres[1]);
		const unitPrice = parseAmount(perLitre[1]);
		const total = cents(quantity * unitPrice);
		return { item: { name: first, total, quantity, unit: "L", unitPrice, notes: [] }, used: 3 };
	}
	return null;
}

// Null when the receipt has another layout. The total is given only when the
// items come to it: a line this does not know must show as a mismatch.
function parseStationReceipt(receiptData: string): ParsedReceipt | null {
	const lines = receiptData
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	const end = lines.findIndex((line) => STATION_TOTAL.test(line));
	const printed = lines[end]?.match(STATION_TOTAL)?.[1];
	if (printed === undefined) return null;

	const items: ReceiptItem[] = [];
	const unparsedLines: string[] = [];
	for (let at = 1; at < end; ) {
		const line = lines[at] ?? "";
		const found = stationItem(lines.slice(at, end));
		const discount = line.match(STATION_DISCOUNT);
		const above = items.at(-1);
		if (found) {
			items.push(found.item);
		} else if (discount?.[1] && discount[2] && above) {
			const amount = parseAmount(discount[2]);
			above.total = cents(above.total - amount);
			above.discount = cents((above.discount ?? 0) - amount);
			above.notes.push(discount[1]);
		} else {
			unparsedLines.push(line);
		}
		at += found?.used ?? 1;
	}

	const total = parseAmount(printed);
	const missing = cents(total - sumOf(items));
	const fuel = items.find(({ unit }) => unit === "L");
	if (fuel?.quantity && fuel.unitPrice) {
		const charged = fuel.total - (fuel.discount ?? 0) + missing;
		if (isFuelPrice(charged, fuel.quantity, fuel.unitPrice)) {
			fuel.total = cents(fuel.total + missing);
		}
	}
	return {
		items,
		total: sumOf(items) === total ? total : null,
		storeHeader: lines[0] ?? null,
		unparsedLines,
	};
}

export function parseReceiptText(receiptData: string): ParsedReceipt {
	return parseStationReceipt(receiptData) ?? parsePrintedLines(receiptData);
}

// The offers seen, the last one Swedish. The heading must be known: any discounted
// product has its normal price under it ("NORM.  2,00" / "KAMPANJA  -0,50"), which
// adds up like an offer of one product.
const OFFER_LINE = /^(KAMPANJA|TASAERÄ|YHTEISHINTA|PARTI)(\s|$)/i;
// "  *TESTIJUOMA 0,5L         2,79 *", a product of an offer; the price is missing
// where the quantity line has it. One space may be all a long name leaves.
const MEMBER_LINE = new RegExp(`^\\*?\\s*(\\S.*?)(?:\\s+(${AMT}))?\\s*\\*?$`);
const DEPOSIT_LINE = /^PANTTI?\b/i;

// An offer is printed as a line with what was paid for it, "TASAERÄ 2 KPL / 3,00 €",
// and indented under it the products at their own prices, what the offer takes off,
// and deposits on top. Gives those products, each with its share of the discount, or
// null when this is no offer or its products do not come to the price paid.
function readOffer(offer: string, paid: number, below: string[]): ReceiptItem[] | null {
	if (!OFFER_LINE.test(offer)) return null;
	const members: ReceiptItem[] = [];
	const deposits: ReceiptItem[] = [];
	const discounts: { label: string; amount: number }[] = [];
	let last: ReceiptItem | null = null;

	for (const line of below) {
		const quantity = readQuantity(line);
		const discount = line.match(DISCOUNT_LINE);
		const [, name, price] = line.trim().match(MEMBER_LINE) ?? [];
		if (quantity) {
			if (last === null) return null;
			const { total = last.total, ...printed } = quantity;
			Object.assign(last, printed, { total });
		} else if (discount?.[1] && discount[2]) {
			discounts.push({ label: discount[1].trim(), amount: parseAmount(discount[2]) });
		} else if (name) {
			last = { name, total: price ? parseAmount(price) : 0, notes: [] };
			if (DEPOSIT_LINE.test(name)) {
				deposits.push(last);
			} else {
				// A discount between products may be off some of them only.
				if (discounts.length > 0) return null;
				last.notes.push(offer);
				members.push(last);
			}
		}
	}

	const off = discounts.reduce((sum, { amount }) => sum + amount, 0);
	const priced = members.length > 0 && members.every(({ total }) => total > 0);
	if (!priced || cents(sumOf(members) + off) !== paid) return null;
	const items = [...members];
	for (const { label, amount } of discounts) applyDiscount(items, members, label, amount);
	return [...items, ...deposits];
}

function parsePrintedLines(receiptData: string): ParsedReceipt {
	const lines = receiptData.split("\n");
	const items: ReceiptItem[] = [];
	const unparsedLines: string[] = [];
	let total: number | null = null;
	let storeHeader: string | null = null;
	let currentItem: ReceiptItem | null = null;
	// What a quantity line is about: the item above, or a deposit under it.
	let countedItem: ReceiptItem | null = null;
	// Everything after the total is payment/VAT/footer noise — stop item parsing there.
	let afterTotal = false;

	for (let at = 0; at < lines.length; at++) {
		const rawLine = lines[at] ?? "";
		const line = rawLine.trimEnd();
		if (line.trim() === "") continue;

		if (storeHeader === null) {
			storeHeader = line.trim();
			continue;
		}

		const totalMatch = line.match(TOTAL_LINE);
		if (totalMatch?.[1] && !afterTotal) {
			total = parseAmount(totalMatch[1]);
			afterTotal = true;
			currentItem = null;
			continue;
		}
		if (afterTotal) continue;

		if (SEPARATOR_LINE.test(line)) continue;

		// Older receipts print discounts at column 0 with a trailing minus
		// ("% ALENNUS   30%    0.42-") and gross item prices above them, so the
		// discount is a real reduction — record it as its own negative line to
		// keep the item sum equal to the receipt total.
		const trailingDiscount = line.match(TRAILING_MINUS_LINE);
		if (trailingDiscount?.[1] && trailingDiscount[2]) {
			const entry: ReceiptItem = {
				name: trailingDiscount[1].trim(),
				total: -parseAmount(trailingDiscount[2]),
				notes: [],
			};
			items.push(entry);
			if (currentItem)
				currentItem.discount = (currentItem.discount ?? 0) - parseAmount(trailingDiscount[2]);
			continue;
		}

		const printed = readQuantity(line);
		if (printed && countedItem) {
			countedItem.quantity = printed.quantity;
			countedItem.unit = printed.unit;
			countedItem.unitPrice = printed.unitPrice;
			continue;
		}

		// Item lines start at column 0; indented lines belong to the item above.
		const indented = /^\s/.test(rawLine);

		if (!indented) {
			const item = line.match(ITEM_LINE);
			if (item?.[1] && item[2] && !SUMMARY_KEYWORD_LINE.test(line) && !looksLikeVatRow(item[1])) {
				const name = item[1].trim();
				const price = parseAmount(item[2]);
				const rest = lines.slice(at + 1);
				const end = rest.findIndex((next) => !/^\s+\S/.test(next));
				const below = end < 0 ? rest : rest.slice(0, end);
				const offered = readOffer(name, price, below);
				if (offered) {
					items.push(...offered);
					at += below.length;
					continue;
				}
				currentItem = pumpItem(name, price) ?? { name, total: price, notes: [] };
				countedItem = currentItem;
				items.push(currentItem);
				continue;
			}
		} else if (currentItem) {
			const discount = line.match(DISCOUNT_LINE);
			if (discount?.[1] && discount[2]) {
				currentItem.discount = (currentItem.discount ?? 0) + parseAmount(discount[2]);
				currentItem.notes.push(discount[1].trim());
				continue;
			}
			// Inside a TASAERÄ block, indented PANTTI lines are real charges on
			// top of the group price; other indented priced lines are the group's
			// component unit prices, already covered by the group total.
			const subItem = line.trim().match(ITEM_LINE);
			if (subItem?.[1] && subItem[2] && /^\*?\s*PANTTI/i.test(subItem[1].trim())) {
				countedItem = {
					name: subItem[1].trim().replace(/^\*\s*/, ""),
					total: parseAmount(subItem[2]),
					notes: [],
				};
				items.push(countedItem);
				continue;
			}
			const note = line
				.trim()
				.replace(/^\*|\*$/g, "")
				.trim();
			if (note) currentItem.notes.push(note);
			continue;
		}

		unparsedLines.push(line);
	}

	return { items, total, storeHeader, unparsedLines };
}
