// Parses a Lidl receipt (htmlPrintedReceipt) into the same shape as an S-group
// one: `total` is what the line cost after its discounts and `discount` is
// negative, so the totals add up to the receipt's.
//
// The amounts come from the spans' data attributes. The printed text is cut to
// the paper's width and is only used where there is no attribute.

import type { ParsedReceipt, ReceiptItem } from "../receipt-text.ts";
import { type HtmlToken, plainText, tokenize } from "./html.ts";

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

const cents = (euros: number): number => Math.round(euros * 100) / 100;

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
function addDiscount(items: ReceiptItem[], article: Article | null, label: string, amount: number) {
	const total = article ? cents(article.item.total + amount) : amount;
	if (article === null || (article.item.total >= 0 && total < 0)) {
		// Named so that the purchase history takes it for a discount, not a return.
		items.push({ name: `Alennus: ${label}`, total: amount, notes: [] });
		return;
	}
	article.item.total = total;
	article.item.discount = cents((article.item.discount ?? 0) + amount);
	if (label !== "") article.item.notes.push(label);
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
		if (SUBTOTAL.test(only)) return;
		// Bottles returned, and coupons off the whole receipt after the subtotal:
		// neither belongs to the article above.
		const printed = texts.length === 1 ? PRINTED_LINE.exec(only) : null;
		const taken = parseAmount(printed?.[2] ?? "");
		if (printed && taken !== null && taken < 0) {
			const name = (printed[1] ?? "").trim();
			if (DEPOSIT_REFUND.test(name)) items.push({ name, total: taken, notes: [] });
			else addDiscount(items, null, name, taken);
			return;
		}
		if (texts.length === 1 && QUANTITY_LINE.test(only)) return;
		const amount = parseAmount(texts.at(-1) ?? "");
		const label = texts.slice(0, -1).join(" ");
		const isDiscount = parts.some(({ classes }) => classes.includes("discount"));
		// Older receipts mark a discount only by its bold print and its minus.
		const looksLikeOne = parts.some(({ classes }) => classes.includes("css_bold"));
		if (amount !== null && (isDiscount || (looksLikeOne && amount < 0))) {
			addDiscount(items, article, label, amount);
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
	const total = items.length === 0 ? null : cents(items.reduce((sum, i) => sum + i.total, 0));
	const storeHeader = rawText.split("\n").find((line) => line.trim() !== "");
	return {
		rawText,
		parsed: { items, total, storeHeader: storeHeader?.trim() ?? null, unparsedLines },
	};
}
