// Everything bought in a period, as lines or summed per product. Reads the local
// database only.

import * as z from "zod/v4";
import { RECEIPT_CHAINS, type ReceiptChain } from "../chain.ts";
import { finnishDay, shiftDate } from "../date-range.ts";
import {
	categoryKey,
	type ProductCategory,
	readCategories,
	UNKNOWN_CATEGORY,
} from "./categories.ts";
import { getDb } from "./receipts-db.ts";

export type PeriodQuery = {
	// Both inclusive, YYYY-MM-DD, days in Finnish time.
	startDate: string;
	endDate: string;
	account?: string;
	chain?: ReceiptChain;
};

export type PurchasedLine = {
	date: string;
	receiptId: string;
	chain: ReceiptChain;
	account: string;
	store: string;
	// product, fuel, car_wash, deposit, delivery, packaging, fee or discount.
	kind: string;
	// Only a product has one.
	category: ProductCategory | null;
	name: string;
	quantity: number | null;
	unit: string | null;
	total: number;
};

export type PurchasesInPeriod = {
	purchases: number;
	total: number;
	firstDate: string | null;
	lastDate: string | null;
	// Known from a list, but their lines have not been downloaded.
	withoutLines: { count: number; total: number };
	// Their lines do not add up to their total; `difference` is the lines' excess.
	mismatched: { count: number; difference: number };
	// Oldest first, as printed within a purchase.
	lines: PurchasedLine[];
};

export type ProductTotal = {
	name: string;
	category: ProductCategory;
	chain: ReceiptChain;
	times: number;
	weeks: number;
	quantities: Record<string, number>;
	total: number;
	firstDate: string;
	lastDate: string;
};

const PurchaseRowSchema = z.object({
	receipt_id: z.string(),
	account: z.string(),
	chain: z.enum(RECEIPT_CHAINS),
	place_of_business_name: z.string(),
	transaction_start: z.string(),
	total_amount: z.number(),
	detail_fetched_at: z.string().nullable(),
});
type PurchaseRow = z.infer<typeof PurchaseRowSchema>;

const LineRowSchema = z.object({
	receipt_id: z.string(),
	name: z.string(),
	total: z.number(),
	quantity: z.number().nullable(),
	unit: z.string().nullable(),
	notes: z
		.string()
		.nullable()
		.transform((raw) => (raw === null ? [] : z.array(z.string()).parse(JSON.parse(raw)))),
});
type LineRow = z.infer<typeof LineRowSchema>;
type PrintedLine = Omit<LineRow, "receipt_id">;

const cents = (euros: number): number => Math.round(euros * 100) / 100;
export const sumEuros = (amounts: number[]): number =>
	cents(amounts.reduce((sum, amount) => sum + amount, 0));

// "Tölkkipantti 0,15" and the like are K-ryhmä's.
const DEPOSIT =
	/^PANTT?I?(\s|$)|^(PULLO|TÖLKKI|KORI)PANTTI(\s|$)|(PULLO|TÖLKKI|PANTTI|KORI).*PALAUTUS|PALAUTUS.*(PULLO|TÖLKKI)/i;
// KAMPANJ is the Swedish receipts' word.
const DISCOUNT = /^(%|KAMPANJA?|KUPONKI)|ALENNUS|RABATT|ETU$/i;

// A charge only a web shop order has, e.g. "VERKKOK.PAKKAUSMATERIAALIMAKSU".
// Not "VERKKOKASSI", which is a bag.
const WEB_SHOP_CHARGE = /^VERKKOK(\.|\s|AUP)/i;

// What the web shop charges for an order beside the goods, as a receipt prints it.
function chargeOf(name: string): string | null {
	const webShop = WEB_SHOP_CHARGE.test(name);
	if (webShop && /PAKKAUS/i.test(name)) return "packaging";
	if (/^(KOTIIN)?KULJETUS(MAKSU)?$|TOIMITUSMAKSU/i.test(name)) return "delivery";
	if (webShop && /KULJETUS|TOIMITUS/i.test(name)) return "delivery";
	return (webShop && /MAKSU/i.test(name)) || /KERÄILYMAKSU/i.test(name) ? "fee" : null;
}

// Only fuel is sold by the litre, and only car charging by the kilowatt-hour.
const FUEL_UNIT = /^(L|KWH)$/i;

// The washes of ABC stations have names of their own ("TESTIPESU"). In a shop such
// a name can be a detergent's.
function isCarWash(name: string, store: string): boolean {
	return /AUTOPESU(LA)?$/i.test(name) || (/^ABC\s/i.test(store) && /PESU$/i.test(name));
}

// A printed receipt does not say what a line is. Fuel is known by its unit, and
// car washes, deposits, web shop charges and discounts by their wording; any other
// negative line is a returned product.
function kindOf(row: PrintedLine, store: string): string {
	if (row.unit !== null && FUEL_UNIT.test(row.unit)) return "fuel";
	if (isCarWash(row.name, store)) return "car_wash";
	if (DEPOSIT.test(row.name)) return "deposit";
	const charge = chargeOf(row.name);
	if (charge) return charge;
	return row.total < 0 && DISCOUNT.test(row.name) ? "discount" : "product";
}

const MULTI_BUY = /^TASAERÄ(?:\s+(\d+)\s*KPL)?/i;

// The parser gives an offer's products as lines of their own. Where their prices do
// not explain what was paid, one line is named after the offer ("TASAERÄ 2 KPL /
// 3,00 €"), and what was bought is in its notes. One product gets its own name; several share a
// price that cannot be divided, so they stay together under all their names.
function namedAfterProducts(row: PrintedLine): Pick<PrintedLine, "name" | "quantity" | "unit"> {
	const offer = MULTI_BUY.exec(row.name);
	const printed = row.notes
		.filter((note) => !DISCOUNT.test(note))
		.map((note) => note.replace(/\s{2,}-?\d+[.,]\d{2}$/, ""));
	const products = [...new Set(printed)].sort();
	const [only] = products;
	if (!offer || only === undefined) return row;
	const pieces = offer[1] ? Number(offer[1]) : printed.length;
	if (products.length > 1) {
		return { name: `TASAERÄ: ${products.join(" + ")}`, quantity: pieces, unit: "KPL" };
	}
	return row.quantity === null
		? { name: only, quantity: pieces, unit: "KPL" }
		: { name: only, quantity: row.quantity, unit: row.unit };
}

// The name a printed line's category goes by, null when it is no product.
export function productNameOf(row: PrintedLine, store: string): string | null {
	return kindOf(row, store) === "product" ? namedAfterProducts(row).name : null;
}

type Categories = ReturnType<typeof readCategories>;

function toLine(row: LineRow, purchase: PurchaseRow, categories: Categories): PurchasedLine {
	const kind = kindOf(row, purchase.place_of_business_name);
	const { name, quantity, unit } = namedAfterProducts(row);
	const category = categories.get(categoryKey(name)) ?? UNKNOWN_CATEGORY;
	// A line without a quantity is one piece.
	const amount = kind === "product" ? (quantity ?? 1) : quantity;
	return {
		date: finnishDay(purchase.transaction_start),
		receiptId: purchase.receipt_id,
		chain: purchase.chain,
		account: purchase.account,
		store: purchase.place_of_business_name,
		kind,
		category: kind === "product" ? category : null,
		name,
		quantity: amount !== null && row.total < 0 ? -Math.abs(amount) : amount,
		unit: amount === null ? null : (unit?.toUpperCase() ?? "KPL"),
		total: row.total,
	};
}

// The lines' excess over the total of each purchase where they differ.
function mismatchesOf(purchases: PurchaseRow[], lines: PurchasedLine[]): number[] {
	const sums = new Map<string, number>();
	for (const { receiptId, total } of lines) {
		sums.set(receiptId, (sums.get(receiptId) ?? 0) + total);
	}
	return purchases.flatMap((row) => {
		if (row.detail_fetched_at === null) return [];
		const difference = cents((sums.get(row.receipt_id) ?? 0) - row.total_amount);
		return difference === 0 ? [] : [difference];
	});
}

export function readPurchases(query: PeriodQuery): PurchasesInPeriod {
	// A day wider at both ends than asked, then cut by the Finnish day: a stored
	// timestamp may carry another offset.
	const where = `r.transaction_start >= ?1 AND r.transaction_start < ?2
		AND (?3 IS NULL OR r.account = ?3) AND (?4 IS NULL OR r.chain = ?4)`;
	const params = [
		shiftDate(query.startDate, -1),
		shiftDate(query.endDate, 2),
		query.account ?? null,
		query.chain ?? null,
	];
	const purchases = getDb()
		.query(
			`SELECT r.* FROM receipts r
			 WHERE ${where} ORDER BY r.transaction_start, r.receipt_id`,
		)
		.all(...params)
		.map((row) => PurchaseRowSchema.parse(row))
		.filter((row) => {
			const day = finnishDay(row.transaction_start);
			return day >= query.startDate && day <= query.endDate;
		});
	const missing = purchases.filter((row) => row.detail_fetched_at === null);
	const byId = new Map(purchases.map((row) => [row.receipt_id, row]));
	const categories = readCategories();
	const lines = getDb()
		.query(
			`SELECT ri.* FROM receipt_items ri JOIN receipts r ON r.receipt_id = ri.receipt_id
			 WHERE ${where} ORDER BY r.transaction_start, r.receipt_id, ri.line_no`,
		)
		.all(...params)
		.flatMap((raw) => {
			const row = LineRowSchema.parse(raw);
			const purchase = byId.get(row.receipt_id);
			return purchase ? [toLine(row, purchase, categories)] : [];
		});
	const mismatches = mismatchesOf(purchases, lines);
	const days = purchases.map((row) => finnishDay(row.transaction_start)).sort();
	return {
		purchases: purchases.length,
		total: sumEuros(purchases.map((row) => row.total_amount)),
		firstDate: days[0] ?? null,
		lastDate: days.at(-1) ?? null,
		withoutLines: {
			count: missing.length,
			total: sumEuros(missing.map((row) => row.total_amount)),
		},
		mismatched: { count: mismatches.length, difference: sumEuros(mismatches) },
		lines,
	};
}

export type CategoryTotal = {
	category: ProductCategory;
	// Different names, counted per chain like the products.
	products: number;
	total: number;
};

// Of the products alone, so the totals add up to theirs. The largest first.
export function totalsPerCategory(lines: PurchasedLine[]): CategoryTotal[] {
	const groups = new Map<ProductCategory, { names: Set<string>; totals: number[] }>();
	for (const { category, chain, name, total } of lines) {
		if (category === null) continue;
		const group = groups.get(category) ?? { names: new Set(), totals: [] };
		group.names.add(`${chain} ${name}`);
		group.totals.push(total);
		groups.set(category, group);
	}
	return [...groups]
		.map(([category, { names, totals }]) => ({
			category,
			products: names.size,
			total: sumEuros(totals),
		}))
		.sort((a, b) => b.total - a.total);
}

// The Monday of a day's week.
export function weekOf(date: string): string {
	return shiftDate(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
}

// The stored lines carry no product ids, so only an equal name in the same chain
// is one product.
export function totalsPerProduct(lines: PurchasedLine[]): ProductTotal[] {
	const groups = new Map<string, PurchasedLine[]>();
	for (const line of lines) {
		if (line.kind !== "product") continue;
		const key = `${line.chain} ${line.name}`;
		const group = groups.get(key);
		if (group) group.push(line);
		else groups.set(key, [line]);
	}
	return [...groups.values()]
		.flatMap((group) => (group[0] ? [productTotal(group[0], group)] : []))
		.sort((a, b) => b.times - a.times || b.total - a.total || (a.name < b.name ? -1 : 1));
}

function productTotal(
	{ name, chain, category }: PurchasedLine,
	group: PurchasedLine[],
): ProductTotal {
	const bought = group.filter(({ total }) => total >= 0);
	// A return lowers the sums but is no time the product was bought; one bought
	// before the period leaves only itself to date the row by.
	const dates = (bought.length > 0 ? bought : group).map(({ date }) => date).sort();
	const quantities: Record<string, number> = {};
	for (const { quantity, unit } of group) {
		if (quantity === null || unit === null) continue;
		quantities[unit] = Math.round(((quantities[unit] ?? 0) + quantity) * 1000) / 1000;
	}
	return {
		name,
		category: category ?? UNKNOWN_CATEGORY,
		chain,
		times: new Set(bought.map(({ receiptId }) => receiptId)).size,
		weeks: new Set(bought.map(({ date }) => weekOf(date))).size,
		quantities,
		total: sumEuros(group.map(({ total }) => total)),
		firstDate: dates[0] ?? "",
		lastDate: dates.at(-1) ?? "",
	};
}
