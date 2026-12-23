// Parses the text of a receipt PDF that K-ryhmä's K-Ruoka app shares (as
// `pdftotext -layout` gives it) into the same shape as an S-group one: `total` is
// what the line cost after its discounts and `discount` is negative.

import { wallClockInFinland } from "../date-range.ts";
import {
	cents,
	discountLine,
	type ParsedReceipt,
	QUANTITY_LINE,
	type ReceiptItem,
} from "../receipt-text.ts";

// Raise this with every change that makes a receipt parse differently: stored
// ones are then parsed again, and files that were no receipts are tried again.
export const K_PARSER_VERSION = 1;

export type KReceipt = {
	// The same however many times the receipt is shared.
	receiptId: string;
	businessId: string;
	store: string;
	transactionStart: string;
	totalAmount: number;
	// The purchase only: no card section, no warranty slips.
	rawText: string;
	parsed: ParsedReceipt;
};

const BUSINESS_ID = /Y-tunnus:?\s*(\d{7}-\d)/i;
const STORE = /^\s*\*\s*(.+?)\s*\*\s*$/;
// "K003     M012345/6789    18.05    23.12.2026": till, number, time, date.
const STAMP =
	/^\s*([A-Z]?\d+)\s+([A-Z]?\d+(?:\/\d+)?)\s+(\d{1,2})[.:](\d{2})\s+(\d{1,2})\.(\d{1,2})\.(\d{4})\s*$/i;
const PRICED_LINE = /^(\s*)(\S.*?)\s+(-?)(\d+(?:\.\d{3})*,\d{2})(-?)\s*$/;
const TOTAL = /^YHTEENSÄ$/i;
const SUBTOTAL = /^VÄLISUMMA$/i;
const SEPARATOR = /^\s*-{5,}\s*$/;
const OFFER = /^(\s*)(TASAERÄ.*?)\s*$/i;
const DISCOUNT = /^(%|KAMPANJA|KUPONKI|PLUSSA)|ALENNUS|ETU(\s|$)/i;
const CUSTOMER = /^\s*KANTA-ASIAKAS/i;
const CUSTOMER_BENEFIT = /^\s+PLUSSA/i;
const WARRANTY = /^\s*TAKUUKUITTI/i;

type PricedLine = { indent: number; name: string; amount: number };

function readPriced(line: string): PricedLine | null {
	const match = PRICED_LINE.exec(line);
	if (!match) return null;
	const [, indent = "", name = "", minusBefore, digits = "", minusAfter] = match;
	const amount = Number(digits.replaceAll(".", "").replace(",", "."));
	return { indent: indent.length, name, amount: minusBefore || minusAfter ? -amount : amount };
}

type Sections = { header: string[]; articles: string[]; afterTotal: string[]; benefits: string[] };

// What comes after the total is read only as far as it is about the purchase:
// the sums off the whole receipt with the total after them, then what the
// customer earned.
function split(text: string): Sections | null {
	const lines = text.split(/\r?\n|\f/).map((line) => line.trimEnd());
	const stamp = lines.findIndex((line) => STAMP.test(line));
	const isTotal = (line: string) => TOTAL.test(readPriced(line)?.name ?? "");
	const total = lines.findIndex((line, index) => index > stamp && isTotal(line));
	const warranty = lines.findIndex((line) => WARRANTY.test(line));
	if (stamp < 0 || total < 0 || (warranty >= 0 && warranty < total)) return null;

	const rest = lines.slice(total);
	const other = rest.findIndex(
		(line) =>
			line !== "" && !SEPARATOR.test(line) && (readPriced(line) === null || CUSTOMER.test(line)),
	);
	const sums = other < 0 ? rest : rest.slice(0, other);
	const customer = other >= 0 && CUSTOMER.test(rest[other] ?? "") ? rest.slice(other) : [];
	const customerEnd = customer.findIndex((line, index) => index > 0 && /^\S/.test(line));
	return {
		header: lines.slice(0, stamp + 1),
		articles: lines.slice(stamp + 1, total),
		// A payment printed under the last total is no part of the purchase.
		afterTotal: sums.slice(0, sums.findLastIndex(isTotal) + 1),
		benefits: customer
			.slice(0, customerEnd < 0 ? undefined : customerEnd)
			.filter((line, index) => index === 0 || CUSTOMER_BENEFIT.test(line)),
	};
}

// Over the articles an offer covers, by what each cost; whole cents, the last
// one taking what rounding leaves. More than they cost is a line of its own.
function applyDiscount(
	items: ReceiptItem[],
	covered: ReceiptItem[],
	label: string,
	amount: number,
) {
	const cost = cents(covered.reduce((sum, { total }) => sum + total, 0));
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

function parseArticles(lines: string[], items: ReceiptItem[]): string[] {
	const unparsedLines: string[] = [];
	let article: ReceiptItem | null = null;
	// What a discount below is off: the article above, or all those of an offer.
	let covered: ReceiptItem[] = [];
	let offer: { indent: number; name: string } | null = null;

	for (const line of lines) {
		if (line === "" || SEPARATOR.test(line)) continue;
		const quantity = QUANTITY_LINE.exec(line);
		if (quantity?.[1] && quantity[2] && quantity[3] && article) {
			article.quantity = Number(quantity[1].replace(",", "."));
			article.unit = quantity[2].toUpperCase();
			article.unitPrice = Number(quantity[3].replace(",", "."));
			continue;
		}
		const priced = readPriced(line);
		const heading = priced ? null : OFFER.exec(line);
		if (heading) {
			offer = { indent: (heading[1] ?? "").length, name: heading[2] ?? "" };
			covered = [];
			article = null;
		} else if (priced === null) {
			unparsedLines.push(line.trim());
		} else if (SUBTOTAL.test(priced.name)) {
		} else if (priced.amount < 0 && DISCOUNT.test(priced.name)) {
			applyDiscount(items, covered, priced.name, priced.amount);
			offer = null;
		} else {
			article = { name: priced.name, total: priced.amount, notes: [] };
			items.push(article);
			if (offer && priced.indent > offer.indent) {
				article.notes.push(offer.name);
				covered.push(article);
			} else {
				offer = null;
				covered = [article];
			}
		}
	}
	return unparsedLines;
}

function parseSections({ articles, afterTotal }: Sections): ParsedReceipt {
	const items: ReceiptItem[] = [];
	const unparsedLines = parseArticles(articles, items);
	for (const line of afterTotal) {
		const priced = readPriced(line);
		if (priced === null || TOTAL.test(priced.name)) continue;
		const { name, amount } = priced;
		items.push(amount < 0 ? discountLine(name, amount) : { name, total: amount, notes: [] });
	}
	// As with Lidl's: the lines' sum, for the store to compare with the printed one.
	const total = items.length === 0 ? null : cents(items.reduce((sum, i) => sum + i.total, 0));
	return { items, total, storeHeader: null, unparsedLines };
}

// Null when the text is no receipt of a purchase.
export function parseKReceipt(text: string): KReceipt | null {
	const sections = split(text);
	if (!sections) return null;
	const { header, articles, afterTotal, benefits } = sections;
	const stamp = STAMP.exec(header.at(-1) ?? "");
	const businessId = BUSINESS_ID.exec(header.join("\n"))?.[1];
	const total = readPriced(afterTotal.at(-1) ?? "");
	if (!stamp || !businessId || !total) return null;
	const [, till = "", number = "", hour = "", minute, day = "", month = "", year] = stamp;
	const date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
	const clock = `${date}T${hour.padStart(2, "0")}:${minute}:00`;
	if (Number.isNaN(Date.parse(clock))) return null;

	const named = header.find((line) => STORE.test(line));
	const store = STORE.exec(named ?? "")?.[1] ?? header.find((line) => line !== "")?.trim();
	const purchase = [...header, ...articles, ...afterTotal].join("\n");
	const rawText = [purchase, ...(benefits.length > 1 ? ["", ...benefits] : [])].join("\n");
	return {
		receiptId: `k-${businessId}-${date.replaceAll("-", "")}-${till}-${number.replace("/", "-")}`,
		businessId,
		store: store || "K-ryhmä",
		transactionStart: wallClockInFinland(clock),
		totalAmount: total.amount,
		rawText: rawText.replace(/^\n+/, ""),
		parsed: { ...parseSections(sections), storeHeader: store ?? null },
	};
}

// For receipts stored earlier: their raw text parses like the PDF's.
export function parseStoredKReceipt(rawText: string): ParsedReceipt {
	return (
		parseKReceipt(rawText)?.parsed ?? {
			items: [],
			total: null,
			storeHeader: null,
			unparsedLines: [],
		}
	);
}
