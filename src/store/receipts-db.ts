// Local long-term purchase history of every chain. The S-Etukortti API only serves each
// receipt's raw text on demand and doesn't offer any cross-receipt search, so
// this mirrors fetched receipts into SQLite: once a receipt's raw text has
// been parsed and stored here, it's available for offline search without
// hitting the API (or a live login session) again.

import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import type { ReceiptSummary } from "../browser/s-etukortti.ts";
import { RECEIPT_CHAINS, type ReceiptChain, S_GROUP_CHAIN } from "../chain.ts";
import { logger } from "../logger.ts";
import { type ParsedReceipt, type ReceiptItem, sumOf } from "../receipt-text.ts";
import { migrate } from "./schema.ts";

// Detail parsing matches the API total exactly in practice; this just allows
// for float rounding noise, not for genuine parser drift.
const PARSER_MATCH_TOLERANCE = 0.005;

// Both the total the parser read and the items: a printed total that is right says
// nothing of a line misread above it.
export function matchesTotal({ items, total }: ParsedReceipt, totalAmount: number): boolean {
	return [total, sumOf(items)].every(
		(sum) => sum !== null && Math.abs(sum - totalAmount) < PARSER_MATCH_TOLERANCE,
	);
}

export interface StoredReceiptItem {
	lineNo: number;
	name: string;
	total: number;
	quantity: number | null;
	unit: string | null;
	unitPrice: number | null;
	discount: number | null;
	notes: string[];
}

export interface StoredReceipt {
	receiptId: string;
	chain: ReceiptChain;
	account: string;
	placeOfBusinessCode: string;
	placeOfBusinessName: string;
	transactionStart: string;
	totalAmount: number;
	rawText: string | null;
	parsedTotal: number | null;
	parserOk: boolean | null;
	detailFetchedAt: string | null;
	createdAt: string;
	items: StoredReceiptItem[];
}

export interface SearchItemsQuery {
	nameLike?: string;
	startDate?: string;
	endDate?: string;
	store?: string;
	limit?: number;
	account?: string;
	chain?: ReceiptChain;
}

export interface SearchItemResult {
	receiptId: string;
	chain: ReceiptChain;
	account: string;
	store: string;
	transactionStart: string;
	name: string;
	total: number;
	quantity: number | null;
	unit: string | null;
	unitPrice: number | null;
	discount: number | null;
	notes: string[];
}

export interface ReceiptStats {
	receiptCount: number;
	itemCount: number;
	earliestDate: string | null;
	latestDate: string | null;
	totalAmountSum: number;
	parserMismatchCount: number;
}

const ChainSchema = z.enum(RECEIPT_CHAINS);

const ReceiptRowSchema = z.object({
	receipt_id: z.string(),
	place_of_business_code: z.string(),
	place_of_business_name: z.string(),
	transaction_start: z.string(),
	total_amount: z.number(),
	raw_text: z.string().nullable(),
	parsed_total: z.number().nullable(),
	parser_ok: z.number().nullable(),
	detail_fetched_at: z.string().nullable(),
	created_at: z.string(),
	account: z.string(),
	chain: ChainSchema,
});

const ItemRowSchema = z.object({
	receipt_id: z.string(),
	line_no: z.number(),
	name: z.string(),
	total: z.number(),
	quantity: z.number().nullable(),
	unit: z.string().nullable(),
	unit_price: z.number().nullable(),
	discount: z.number().nullable(),
	notes: z.string().nullable(),
});

const SearchRowSchema = ItemRowSchema.extend({
	place_of_business_name: z.string(),
	transaction_start: z.string(),
	account: z.string(),
	chain: ChainSchema,
});

const StatsRowSchema = z.object({
	receipt_count: z.number(),
	total_amount_sum: z.number().nullable(),
	earliest_date: z.string().nullable(),
	latest_date: z.string().nullable(),
	// SUM() over zero rows yields NULL, not 0.
	parser_mismatch_count: z.number().nullable(),
});

const ItemCountRowSchema = z.object({ item_count: z.number() });

const ReceiptIdRowSchema = z.object({ receipt_id: z.string() });

function parseNotes(raw: string | null): string[] {
	if (raw === null) return [];
	const parsed: unknown = JSON.parse(raw);
	return z.array(z.string()).parse(parsed);
}

function toStoredItem(row: z.infer<typeof ItemRowSchema>): StoredReceiptItem {
	return {
		lineNo: row.line_no,
		name: row.name,
		total: row.total,
		quantity: row.quantity,
		unit: row.unit,
		unitPrice: row.unit_price,
		discount: row.discount,
		notes: parseNotes(row.notes),
	};
}

function toParserOk(value: number | null): boolean | null {
	if (value === null) return null;
	return value !== 0;
}

function defaultDbPath(): string {
	return join(import.meta.dirname, "..", "..", "data", "receipts.sqlite");
}

export function resolveDbPath(): string {
	return process.env.MUONA_DB_PATH ?? defaultDbPath();
}

let db: Database | null = null;

export function getDb(): Database {
	if (db) return db;

	const path = resolveDbPath();
	if (path !== ":memory:") {
		mkdirSync(dirname(path), { recursive: true });
	}

	const instance = new Database(path, { create: true });
	// The settings connection and scripts write to the same file.
	instance.exec("PRAGMA busy_timeout = 5000;");
	instance.exec("PRAGMA journal_mode = WAL;");
	instance.exec("PRAGMA foreign_keys = ON;");
	try {
		migrate(instance);
	} catch (err) {
		instance.close();
		throw err;
	}

	logger.info({ path }, "Opened receipts database");
	db = instance;
	return instance;
}

export function closeDb(): void {
	db?.close();
	db = null;
}

// A receipt two accounts can both see stays with the one that stored it first.
export function upsertReceiptSummary(
	summary: ReceiptSummary,
	account = MAIN_ACCOUNT,
	chain: ReceiptChain = S_GROUP_CHAIN,
): void {
	getDb()
		.query(
			`INSERT INTO receipts (receipt_id, place_of_business_code, place_of_business_name, transaction_start, total_amount, account, chain)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(receipt_id) DO UPDATE SET
				place_of_business_code = excluded.place_of_business_code,
				place_of_business_name = excluded.place_of_business_name,
				transaction_start = excluded.transaction_start,
				total_amount = excluded.total_amount`,
		)
		.run(
			summary.receiptId,
			summary.placeOfBusinessCode,
			summary.placeOfBusinessName,
			summary.transactionStart,
			summary.totalAmount,
			account,
			chain,
		);
}

export function saveReceiptDetail(receiptId: string, rawText: string, parsed: ParsedReceipt): void {
	const instance = getDb();

	const existing = instance
		.query("SELECT total_amount FROM receipts WHERE receipt_id = ?")
		.get(receiptId);
	if (existing === null) {
		throw new Error(`Cannot save detail for unknown receipt ${receiptId}`);
	}
	const totalAmount = z.object({ total_amount: z.number() }).parse(existing).total_amount;

	const parserOk = matchesTotal(parsed, totalAmount) ? 1 : 0;

	const save = instance.transaction(() => {
		instance.query("DELETE FROM receipt_items WHERE receipt_id = ?").run(receiptId);

		const insertItem = instance.query(
			`INSERT INTO receipt_items (receipt_id, line_no, name, total, quantity, unit, unit_price, discount, notes)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		parsed.items.forEach((item, index) => {
			const params: SQLQueryBindings[] = [
				receiptId,
				index,
				item.name,
				item.total,
				item.quantity ?? null,
				item.unit ?? null,
				item.unitPrice ?? null,
				item.discount ?? null,
				item.notes.length > 0 ? JSON.stringify(item.notes) : null,
			];
			insertItem.run(...params);
		});

		instance
			.query(
				`UPDATE receipts
				 SET raw_text = ?, parsed_total = ?, parser_ok = ?,
					 detail_fetched_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
				 WHERE receipt_id = ?`,
			)
			.run(rawText, parsed.total, parserOk, receiptId);
	});
	save();
}

export function getReceipt(receiptId: string): StoredReceipt | null {
	const instance = getDb();
	const row = instance.query("SELECT * FROM receipts WHERE receipt_id = ?").get(receiptId);
	if (row === null) return null;
	const receipt = ReceiptRowSchema.parse(row);

	const itemRows = instance
		.query("SELECT * FROM receipt_items WHERE receipt_id = ? ORDER BY line_no")
		.all(receiptId);
	const items = itemRows.map((itemRow) => toStoredItem(ItemRowSchema.parse(itemRow)));

	return {
		receiptId: receipt.receipt_id,
		chain: receipt.chain,
		account: receipt.account,
		placeOfBusinessCode: receipt.place_of_business_code,
		placeOfBusinessName: receipt.place_of_business_name,
		transactionStart: receipt.transaction_start,
		totalAmount: receipt.total_amount,
		rawText: receipt.raw_text,
		parsedTotal: receipt.parsed_total,
		parserOk: toParserOk(receipt.parser_ok),
		detailFetchedAt: receipt.detail_fetched_at,
		createdAt: receipt.created_at,
		items,
	};
}

// `firstSeenSince` limits to receipts whose summary was first stored at or
// after that instant; created_at and toISOString() share one UTC format, so
// they compare as strings.
export function listReceiptsMissingDetail(
	firstSeenSince?: Date,
	account = MAIN_ACCOUNT,
	chain: ReceiptChain = S_GROUP_CHAIN,
): string[] {
	const rows = getDb()
		.query(
			`SELECT receipt_id FROM receipts
			 WHERE raw_text IS NULL AND account = ? AND chain = ? AND created_at >= ?`,
		)
		.all(account, chain, firstSeenSince?.toISOString() ?? "");
	return rows.map((row) => ReceiptIdRowSchema.parse(row).receipt_id);
}

// Those of the given receipts whose detail is still to be fetched: the ones not
// stored at all, and those without it that were first seen since then.
export function idsMissingDetail(receiptIds: string[], firstSeenSince: Date): Set<string> {
	const settled = getDb().query(
		"SELECT 1 FROM receipts WHERE receipt_id = ? AND (raw_text IS NOT NULL OR created_at < ?)",
	);
	const since = firstSeenSince.toISOString();
	return new Set(receiptIds.filter((id) => settled.get(id, since) === null));
}

const toReceiptItem = (item: StoredReceiptItem): ReceiptItem => ({
	name: item.name,
	total: item.total,
	...(item.quantity === null ? {} : { quantity: item.quantity }),
	...(item.unit === null ? {} : { unit: item.unit }),
	...(item.unitPrice === null ? {} : { unitPrice: item.unitPrice }),
	...(item.discount === null ? {} : { discount: item.discount }),
	notes: item.notes,
});

// Re-runs a chain's parser over its receipts that already have raw text and
// rewrites its items and parser_ok. The parser is also given the stored items:
// Lidl's reads markup, which is not stored, so it can only correct those. Used after parser improvements so stored history
// benefits without re-fetching from the API. The parser is injected to keep
// this module free of a dependency on each chain's.
export function reparseStored(
	parse: (rawText: string, stored: ReceiptItem[]) => ParsedReceipt,
	chain: ReceiptChain = S_GROUP_CHAIN,
): {
	reparsed: number;
	parserOk: number;
} {
	const instance = getDb();
	const rows = instance
		.query("SELECT receipt_id, raw_text FROM receipts WHERE raw_text IS NOT NULL AND chain = ?")
		.all(chain);
	const parsed = z.array(z.object({ receipt_id: z.string(), raw_text: z.string() })).parse(rows);

	let parserOk = 0;
	for (const row of parsed) {
		const stored = getReceipt(row.receipt_id)?.items ?? [];
		const result = parse(row.raw_text, stored.map(toReceiptItem));
		saveReceiptDetail(row.receipt_id, row.raw_text, result);
		if (getReceipt(row.receipt_id)?.parserOk) parserOk++;
	}
	return { reparsed: parsed.length, parserOk };
}

// SQLite's LOWER() and LIKE fold case for ASCII only, so "jää" would never match
// the receipts' "JÄÄ". Fold the Finnish/Swedish letters in SQL and lowercase the
// needle in JS, which handles all of Unicode.
function foldedLower(column: string): string {
	return `REPLACE(REPLACE(REPLACE(LOWER(${column}), 'Ä', 'ä'), 'Ö', 'ö'), 'Å', 'å')`;
}

export function searchItems(query: SearchItemsQuery): SearchItemResult[] {
	const conditions: string[] = [];
	const params: SQLQueryBindings[] = [];

	if (query.nameLike) {
		conditions.push(`${foldedLower("ri.name")} LIKE ?`);
		params.push(`%${query.nameLike.toLowerCase()}%`);
	}
	if (query.store) {
		conditions.push(`${foldedLower("r.place_of_business_name")} LIKE ?`);
		params.push(`%${query.store.toLowerCase()}%`);
	}
	if (query.account) {
		conditions.push("r.account = ?");
		params.push(query.account);
	}
	if (query.chain) {
		conditions.push("r.chain = ?");
		params.push(query.chain);
	}
	if (query.startDate) {
		conditions.push("r.transaction_start >= ?");
		params.push(query.startDate);
	}
	if (query.endDate) {
		// Exclusive upper bound one day past endDate: since transaction_start
		// is an ISO timestamp, its date prefix always sorts below the next
		// calendar day regardless of the time-of-day or UTC offset suffix.
		conditions.push("r.transaction_start < ?");
		params.push(nextDay(query.endDate));
	}

	const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
	const limit = query.limit ?? 100;
	params.push(limit);

	const rows = getDb()
		.query(
			`SELECT ri.*, r.place_of_business_name, r.transaction_start, r.account, r.chain
			 FROM receipt_items ri
			 JOIN receipts r ON r.receipt_id = ri.receipt_id
			 ${where}
			 ORDER BY r.transaction_start DESC, ri.line_no ASC
			 LIMIT ?`,
		)
		.all(...params);

	return rows.map((row) => {
		const parsed = SearchRowSchema.parse(row);
		return {
			...toStoredItem(parsed),
			receiptId: parsed.receipt_id,
			chain: parsed.chain,
			account: parsed.account,
			store: parsed.place_of_business_name,
			transactionStart: parsed.transaction_start,
		};
	});
}

function nextDay(date: string): string {
	const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
	if (!match?.[1] || !match[2] || !match[3]) {
		throw new Error(`Invalid date: ${date}`);
	}
	const next = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1));
	const y = next.getUTCFullYear();
	const m = String(next.getUTCMonth() + 1).padStart(2, "0");
	const d = String(next.getUTCDate()).padStart(2, "0");
	return `${y}-${m}-${d}`;
}

export function getStats(account?: string, chain?: ReceiptChain): ReceiptStats {
	const instance = getDb();
	const where = "WHERE (?1 IS NULL OR r.account = ?1) AND (?2 IS NULL OR r.chain = ?2)";
	const statsRow = instance
		.query(
			`SELECT
				COUNT(*) AS receipt_count,
				SUM(total_amount) AS total_amount_sum,
				MIN(transaction_start) AS earliest_date,
				MAX(transaction_start) AS latest_date,
				SUM(CASE WHEN parser_ok = 0 THEN 1 ELSE 0 END) AS parser_mismatch_count
			 FROM receipts r ${where}`,
		)
		.get(account ?? null, chain ?? null);
	const stats = StatsRowSchema.parse(statsRow);

	const itemCountRow = instance
		.query(
			`SELECT COUNT(*) AS item_count FROM receipt_items ri
			 JOIN receipts r ON r.receipt_id = ri.receipt_id ${where}`,
		)
		.get(account ?? null, chain ?? null);
	const itemCount = ItemCountRowSchema.parse(itemCountRow).item_count;

	return {
		receiptCount: stats.receipt_count,
		itemCount,
		earliestDate: stats.earliest_date,
		latestDate: stats.latest_date,
		totalAmountSum: stats.total_amount_sum ?? 0,
		parserMismatchCount: stats.parser_mismatch_count ?? 0,
	};
}

// Who has purchases stored, which may include accounts no longer configured.
export function listStoredAccounts(): string[] {
	return getDb()
		.query("SELECT DISTINCT account FROM receipts ORDER BY account")
		.all()
		.map((row) => z.object({ account: z.string() }).parse(row).account);
}

// The chains with purchases stored, the S-group first.
export function listStoredChains(): ReceiptChain[] {
	const stored = getDb()
		.query("SELECT DISTINCT chain FROM receipts")
		.all()
		.map((row) => z.object({ chain: ChainSchema }).parse(row).chain);
	return RECEIPT_CHAINS.filter((chain) => stored.includes(chain));
}

// The account each of these receipts is stored under; unknown ids are left out.
export function storedAccountsOf(receiptIds: string[]): Map<string, string> {
	const query = getDb().query("SELECT account FROM receipts WHERE receipt_id = ?");
	const found = new Map<string, string>();
	for (const id of receiptIds) {
		const row = query.get(id);
		if (row !== null) found.set(id, z.object({ account: z.string() }).parse(row).account);
	}
	return found;
}

const ReceiptListRowSchema = ReceiptRowSchema.pick({
	receipt_id: true,
	place_of_business_code: true,
	place_of_business_name: true,
	transaction_start: true,
	total_amount: true,
});

// One account's stored receipts of one chain, for an account that can no longer
// be asked. Both dates inclusive, YYYY-MM-DD.
export function listStoredReceipts(
	startDate: string,
	endDate: string,
	account: string,
	chain: ReceiptChain = S_GROUP_CHAIN,
): ReceiptSummary[] {
	return getDb()
		.query(
			`SELECT * FROM receipts
			 WHERE account = ? AND chain = ?
				AND substr(transaction_start, 1, 10) BETWEEN ? AND ?
			 ORDER BY transaction_start DESC`,
		)
		.all(account, chain, startDate, endDate)
		.map((raw) => {
			const row = ReceiptListRowSchema.parse(raw);
			return {
				receiptId: row.receipt_id,
				placeOfBusinessCode: row.place_of_business_code,
				placeOfBusinessName: row.place_of_business_name,
				transactionStart: row.transaction_start,
				totalAmount: row.total_amount,
			};
		});
}
