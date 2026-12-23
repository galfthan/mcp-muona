// Lidl's receipts, in the S-Etukortti ones' form.

import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import type { ReceiptSummary } from "../browser/s-etukortti.ts";
import { wallClockInFinland } from "../date-range.ts";
import { accountLogger } from "../logger.ts";
import { LidlError } from "./errors.ts";
import { type LidlReceiptText, parseLidlReceipt } from "./receipt-html.ts";
import { lidlSession } from "./session.ts";

const TICKETS = "/mre/api/v1/tickets";
// Some five years of weekly shopping, read in about half a minute.
const MAX_LISTED_PAGES = 30;

// Muona's own id for a Lidl receipt: the prefix keeps it apart from the
// S-group's and tells which shop to ask.
const ID_PREFIX = "lidl-";
export const isLidlReceiptId = (receiptId: string): boolean => receiptId.startsWith(ID_PREFIX);

// Lidl marks its times as UTC, but they are the shop's own clock. That is known
// from its British site and taken to hold here.
const TimeSchema = z.string().transform(wallClockInFinland);
const StoreNameSchema = z
	.string()
	.nullish()
	.transform((name) => {
		const known = name?.trim();
		if (!known) return "Lidl";
		return /\blidl\b/i.test(known) ? known : `Lidl ${known}`;
	});

const IdSchema = z.union([z.string().min(1), z.number()]).transform(String);

const ListSchema = z.object({
	size: z.number().nullish(),
	totalCount: z.number(),
	items: z.array(
		z.object({ id: IdSchema, date: TimeSchema, totalAmount: z.number(), store: StoreNameSchema }),
	),
});

const DetailSchema = z.object({
	ticket: z.object({
		date: TimeSchema,
		store: z.object({ name: StoreNameSchema }).nullish(),
		htmlPrintedReceipt: z.string().nullish(),
	}),
});

export type LidlReceiptPage = { receipts: ReceiptSummary[]; isLast: boolean };

// Newest first, ten to a page, from page 1.
export async function fetchLidlPage(
	page: number,
	account = MAIN_ACCOUNT,
): Promise<LidlReceiptPage> {
	const params = { country: "FI", page: String(page) };
	const list = await lidlSession(account).getJson(TICKETS, params, ListSchema);
	accountLogger(account).info({ page, count: list.items.length }, "Lidl receipts listed");
	const receipts = list.items.map(({ id, date, totalAmount, store }) => ({
		receiptId: `${ID_PREFIX}${id}`,
		// Only a receipt's own page has more of its shop than the name.
		placeOfBusinessCode: "",
		placeOfBusinessName: store,
		transactionStart: date,
		totalAmount,
	}));
	const size = list.size || receipts.length;
	return { receipts, isLast: receipts.length === 0 || page * size >= list.totalCount };
}

// The API takes no dates, so an older period costs every page after it.
export async function fetchLidlReceipts(
	startDate: string,
	endDate: string,
	account = MAIN_ACCOUNT,
): Promise<ReceiptSummary[]> {
	const found = new Map<string, ReceiptSummary>();
	for (let page = 1; page <= MAX_LISTED_PAGES; page++) {
		const { receipts, isLast } = await fetchLidlPage(page, account);
		const days = receipts.map(({ transactionStart }) => transactionStart.slice(0, 10));
		receipts.forEach((receipt, index) => {
			const day = days[index] ?? "";
			if (day >= startDate && day <= endDate) found.set(receipt.receiptId, receipt);
		});
		if (isLast || days.some((day) => day < startDate)) return [...found.values()];
	}
	throw new LidlError(
		`Lidl has too many receipts after ${startDate} to list here. Use the purchase history ` +
			"(get_purchased_items, search_purchases) for a period this old.",
	);
}

export type LidlReceiptDetail = LidlReceiptText & { store: string; transactionStart: string };

export async function fetchLidlReceipt(
	receiptId: string,
	account = MAIN_ACCOUNT,
): Promise<LidlReceiptDetail> {
	accountLogger(account).info({ receiptId }, "Fetching Lidl receipt detail");
	const id = receiptId.slice(ID_PREFIX.length);
	const { ticket } = await lidlSession(account).getJson(
		`${TICKETS}/${encodeURIComponent(id)}`,
		{ country: "FI", languageCode: "fi-FI" },
		DetailSchema,
	);
	if (!ticket.htmlPrintedReceipt) {
		throw new LidlError("Lidl has no printed text for this receipt, only its total.");
	}
	return {
		store: ticket.store?.name ?? "Lidl",
		transactionStart: ticket.date,
		...parseLidlReceipt(ticket.htmlPrintedReceipt),
	};
}
