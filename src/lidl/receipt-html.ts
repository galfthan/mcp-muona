// Parses a Lidl receipt (htmlPrintedReceipt) into the same shape as an S-group
// one: `total` is what the line cost after its discounts and `discount` is
// negative, so the totals add up to the receipt's.
//
// The amounts come from the spans' data attributes. The printed text is cut to
// the paper's width and is only used where there is no attribute.

import {
	cents,
	DISCOUNT_PREFIX,
	discountLine,
	type ParsedReceipt,
	type ReceiptItem,
	sumOf,
} from "../receipt-text.ts";
import { type HtmlToken, plainText, tokenize } from "./html.ts";

// Raise this when stored receipts are to be corrected again (see store/reparse.ts).
export const LIDL_PARSER_VERSION = 1;

export type LidlReceiptText = { rawText: string; parsed: ParsedReceipt };

type Span = { line: string; classes: string[]; attributes: Map<string, string>; text: string };

const LINE_ID = /^purchase_list_line_\d+$/;
const MINUS = "[-\\u2010-\\u2015\\u2212]";
const AMOUNT = new RegExp(`^(${MINUS}?)\\s*(\\d[\\d ]*[.,]\\d{2})\\s*(${MINUS}?)(?:\\s*[A-Z€])?$`);
// The second line of an article: " 2 x 1,29 " or " 0,692 kg x 1,99 €/kg". The
// whole text, since a product's name may begin like one.
const QUANTITY_LINE =
	/^\s*[-\u2212]?\d+(?:[.,]\d+)?\s*(?:kg|kpl|st|l)?\s*[x×@*]\s*\D?\s*\d+[.,]\d+\s*(?:€|EUR)?\s*(?:\/\s*\w+)?\s*$/i;

// A line printed as one text: "Panttipalautus            −1,85  A".
const PRINTED_LINE = /^(\S.*?)\s{2,}(\S.*)$/;
const SUBTOTAL = /^V[äÄ]lisumma/i;
const DEPOSIT_REFUND = /palautus/i;

function parseNumber(text: string | undefined): number | null {
	if (text === undefined) return null;
	const plain = text
		.replace(new RegExp(MINUS, "g"), "-")
		.replace(/\s/g, "")
		.replace(/\.(?=\d{3},)/g, "")
		.replace(",", ".");
	return /^-?\d+(\.\d+)?$/.test(plain) ? Number(plain) : null;
}

function parseAmount(text: string): number | null {
	const match = AMOUNT.exec(text.trim());
	const value = parseNumber(match?.[2]);
	if (!match || value === null) return null;
	return match[1] || match[3] ? -value : value;
}

// In whole numbers, since 1.005 has no exact float: a half cent rounds up, away
// from zero for a return.
function lineTotal(quantity: number, unitPrice: number): number {
	const product = Math.round(quantity * 1000) * Math.round(unitPrice * 10_000);
	return (Math.sign(product) * Math.round(Math.abs(product) / 100_000)) / 100;
}

// The spans of the purchase list, each with the text directly in it.
function listSpans(tokens: HtmlToken[]): Span[] {
	const spans: Span[] = [];
	const open: (Span | null)[] = [];
	for (const token of tokens) {
		if (token.type === "text") {
			const inside = open.findLast((span) => span !== null);
			if (inside) inside.text += token.text;
		} else if (token.tag !== "span") {
		} else if (token.type === "close") {
			open.pop();
		} else {
			const line = token.attributes.get("id") ?? "";
			const classes = (token.attributes.get("class") ?? "").split(/\s+/);
			const span = LINE_ID.test(line)
				? { line, classes, attributes: token.attributes, text: "" }
				: null;
			if (span) spans.push(span);
			open.push(span);
		}
	}
	return spans;
}

type Article = { item: ReceiptItem; id: string | undefined; line: string };

function startArticle({ line, attributes, text }: Span): Article | null {
	const unitPrice = parseNumber(attributes.get("data-unit-price"));
	const printed = text.replace(/\s{2,}.*$/, "").trim();
	const name = attributes.get("data-art-description")?.trim() || printed;
	if (unitPrice === null || name === "") return null;
	const rawQuantity = attributes.get("data-art-quantity");
	const quantity = rawQuantity === undefined ? 1 : parseNumber(rawQuantity);
	if (quantity === null) return null;
	const unit = /[.,]/.test(rawQuantity ?? "") ? "KG" : "KPL";
	const total = lineTotal(quantity, unitPrice);
	const item: ReceiptItem = { name, total, quantity, unit, unitPrice, notes: [] };
	return { item, id: attributes.get("data-art-id"), line };
}

// An article's attributes are repeated on its quantity line, and may be on
// several spans of one line. The same article bought again has a line of its own.
function continues(span: Span, article: Article | null): boolean {
	if (article === null || span.attributes.get("data-art-id") !== article.id) return false;
	return span.line === article.line || QUANTITY_LINE.test(span.text);
}

// A whole-receipt discount can exceed the article it is printed under.
function addDiscount(
	items: ReceiptItem[],
	item: ReceiptItem | null,
	label: string,
	amount: number,
) {
	const total = item ? cents(item.total + amount) : amount;
	if (item === null || (item.total >= 0 && total < 0)) {
		items.push(discountLine(label, amount));
		return;
	}
	item.total = total;
	item.discount = cents((item.discount ?? 0) + amount);
	if (label !== "") item.notes.push(label);
}

function parseItems(spans: Span[]): { items: ReceiptItem[]; unparsedLines: string[] } {
	const items: ReceiptItem[] = [];
	const unparsedLines: string[] = [];
	let article: Article | null = null;

	// Everything else comes as several spans a line: blanks, a label, an amount.
	const closeLine = (parts: Span[]) => {
		const texts = parts.map(({ text }) => text.trim()).filter((text) => text !== "");
		// Blank, or only the currency above the prices.
		if (!/[\p{L}\d]/u.test(texts.join(""))) return;
		const [only = ""] = texts;
		// What comes after the subtotal is off the whole receipt.
		if (SUBTOTAL.test(only)) {
			article = null;
			return;
		}
		// Bottles returned, coupons after the subtotal, and on receipts before spring
		// 2025 every discount, under its article.
		const printed = texts.length === 1 ? PRINTED_LINE.exec(only) : null;
		const taken = parseAmount(printed?.[2] ?? "");
		if (printed && taken !== null && taken < 0) {
			const name = (printed[1] ?? "").trim();
			if (DEPOSIT_REFUND.test(name)) {
				items.push({ name, total: taken, notes: [] });
				article = null;
			} else {
				addDiscount(items, article?.item ?? null, name, taken);
			}
			return;
		}
		if (texts.length === 1 && QUANTITY_LINE.test(only)) return;
		const amount = parseAmount(texts.at(-1) ?? "");
		const label = texts.slice(0, -1).join(" ");
		const isDiscount = parts.some(({ classes }) => classes.includes("discount"));
		// Older receipts mark a discount only by its bold print and its minus.
		const looksLikeOne = parts.some(({ classes }) => classes.includes("css_bold"));
		if (amount !== null && (isDiscount || (looksLikeOne && amount < 0))) {
			addDiscount(items, article?.item ?? null, label, amount);
		} else {
			unparsedLines.push(texts.join(" "));
		}
	};

	let parts: Span[] = [];
	for (const span of spans) {
		const isArticle = span.classes.includes("article") || span.attributes.has("data-art-id");
		if (parts[0] && (isArticle || parts[0].line !== span.line)) {
			closeLine(parts);
			parts = [];
		}
		if (!isArticle) {
			parts.push(span);
		} else if (!continues(span, article) && span.text.trim() !== "") {
			article = startArticle(span);
			if (article) items.push(article.item);
			else unparsedLines.push(span.text.trim());
		}
	}
	closeLine(parts);
	return { items, unparsedLines };
}

// `total` is the sum of the lines, for the store to compare with the receipt's
// own total from the list: what the parser missed then shows as parser_ok = 0.
export function parseLidlReceipt(html: string): LidlReceiptText {
	const tokens = tokenize(html);
	const rawText = plainText(tokens);
	const { items, unparsedLines } = parseItems(listSpans(tokens));
	const total = items.length === 0 ? null : sumOf(items);
	const storeHeader = rawText.split("\n").find((line) => line.trim() !== "");
	return {
		rawText,
		parsed: { items, total, storeHeader: storeHeader?.trim() ?? null, unparsedLines },
	};
}

// From the first subtotal or total on, a negative line is off the whole receipt.
function countReceiptDiscounts(rawText: string): number {
	const lines = rawText.split("\n").map((line) => line.trim());
	const end = lines.findIndex((line) => SUBTOTAL.test(line) || /^YHTEENS[ÄäA]/i.test(line));
	if (end < 0) return 0;
	return lines.slice(end).filter((line) => {
		const [, name = "", amount = ""] = PRINTED_LINE.exec(line) ?? [];
		return (parseAmount(amount) ?? 0) < 0 && !DEPOSIT_REFUND.test(name);
	}).length;
}

// For receipts stored by a parser that kept the discounts of older receipts apart
// from their articles. The markup is not stored and the text has the names cut, so
// the stored items are corrected instead of being read again.
export function correctStoredLidlReceipt(rawText: string, stored: ReceiptItem[]): ParsedReceipt {
	const isDiscount = ({ name, total }: ReceiptItem) =>
		name.startsWith(DISCOUNT_PREFIX) && total < 0;
	const ofArticles = stored.filter(isDiscount).length - countReceiptDiscounts(rawText);
	const items: ReceiptItem[] = [];
	let article: ReceiptItem | null = null;
	let seen = 0;
	for (const item of stored) {
		if (!isDiscount(item)) {
			// Only articles have a quantity; a bottle refund has none.
			const copy = { ...item, notes: [...item.notes] };
			article = copy.quantity === undefined ? null : copy;
			items.push(copy);
			continue;
		}
		seen += 1;
		const label = item.name.slice(DISCOUNT_PREFIX.length);
		addDiscount(items, seen <= ofArticles ? article : null, label, item.total);
	}
	const total = items.length === 0 ? null : sumOf(items);
	const storeHeader = rawText.split("\n").find((line) => line.trim() !== "");
	return { items, total, storeHeader: storeHeader?.trim() ?? null, unparsedLines: [] };
}
