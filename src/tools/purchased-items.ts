import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { hasSeveralAccounts } from "../accounts.ts";
import { S_GROUP_CHAIN } from "../chain.ts";
import { helsinkiTodayDate, shiftDate } from "../date-range.ts";
import { importKReceipts } from "../k-group/import.ts";
import {
	CATEGORY_IDS,
	isFood,
	type ProductCategory,
	UNKNOWN_CATEGORY,
} from "../store/categories.ts";
import {
	type PurchasedLine,
	type PurchasesInPeriod,
	readPurchases,
	sumEuros,
	totalsPerCategory,
	totalsPerProduct,
	weekOf,
} from "../store/purchased-items.ts";
import { listStoredChains } from "../store/receipts-db.ts";
import { accountField, accountInput, findStoredAccount, ONLY_THIS_ACCOUNT } from "./accounts.ts";
import { LOCAL_READ } from "./annotations.ts";
import { chainInput, ONLY_THIS_CHAIN } from "./chains.ts";
import { okCompact, run } from "./tool-result.ts";

const DATE = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
	.refine((date) => shiftDate(date, 0) === date, "No such day in the calendar");

// A hundred products come to some eight thousand characters, less than most
// clients show a model of one result.
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

const PRODUCT_COLUMNS = [
	"name",
	"times",
	"weeks",
	"quantities",
	"total",
	"firstDate",
	"lastDate",
	"category",
];

const LINE_COLUMNS = [
	"date",
	"receiptId",
	"store",
	"kind",
	"name",
	"quantity",
	"unit",
	"total",
	"category",
];

const CATEGORY_FILTERS = ["food", "not_food", UNKNOWN_CATEGORY, ...CATEGORY_IDS] as const;
type CategoryFilter = (typeof CATEGORY_FILTERS)[number];

export function registerPurchasedItemsTool(server: McpServer): void {
	server.registerTool(
		"get_purchased_items",
		{
			title: "Purchase history: everything bought in a period",
			annotations: LOCAL_READ,
			description:
				"Everything bought between two dates in one call, from the local purchase history (no " +
				"network or login). Use this, not get_receipt one by one, for what is bought weekly or " +
				"rarely and for totals per product; search_purchases finds a product by name. Covers " +
				"S-ryhmä, Lidl and K-ryhmä; once the others' purchases are stored, each row's `chain` " +
				"says which.\n" +
				"`view: products` (default) has one row per product, most often bought first: `times` = " +
				"purchases it was in, `weeks` = different weeks (Mon-Sun) it was bought in, to compare " +
				"with `weeksInPeriod`, `quantities` per unit (KPL = pieces), `total` in euros, first and " +
				"last date. `view: lines` has every line, oldest first. `rows` are arrays in the order " +
				"of `columns`. At most `limit` rows come at once: `notShown` says what is left out and " +
				"`nextOffset` how to go on. The figures before the rows always cover the whole period.\n" +
				"Products are joined only by the exact same name in the same chain, since the history has " +
				"no product ids: one product can have several rows. Combine them only when sure, and say so.\n" +
				"Fuel (with car charging), car washes, bottle deposits, delivery, packaging, fees and " +
				"separate discounts are not products: `otherLines` sums each, and `view: lines` tells " +
				"them by `kind` (on receipts recognised by unit or wording). `purchasesTotal` includes " +
				"them, `productsTotal` does not. A discount printed under a product is already in its " +
				"total. A returned product has a negative total and quantity and lowers its product's " +
				"sums, not `times`. A multi-buy's (TASAERÄ, KAMPANJA) products have their own rows, " +
				"its discount shared between them; where the receipt gives no prices for them, one row " +
				"has all their names.\n" +
				"Each product has a `category`. `foodTotals` splits `productsTotal` into `food`, `notFood` " +
				"(detergent, clothes, alcohol, ...) and `unknown`, products nobody has categorised yet: use " +
				"it for what was spent on food, and say how much is unknown. `byCategory` has the same per " +
				"category. Meals in restaurants and cafés are food too, as `eating_out`: leave them out when " +
				"asked about groceries from the shop. Separate discounts and deposits belong to no " +
				"category. `category` picks the rows; the figures before them stay those of everything. " +
				"get_uncategorised_products lists the unknown ones, set_product_categories sets or corrects " +
				"a category.\n" +
				"`purchasesWithoutLines` are in `purchasesTotal` but their items are not known yet; " +
				"sync_receipts for that period may fetch them. `linesNotMatchingTotal` counts purchases " +
				"whose lines do not add up to their total, and by how much in all." +
				(hasSeveralAccounts()
					? " All accounts are added together unless `account` picks one; a line's `account` says " +
						"whose it is."
					: ""),
			inputSchema: z.object({
				startDate: DATE.describe("First day, YYYY-MM-DD, in Finnish time"),
				endDate: DATE.optional().describe("Last day, included, YYYY-MM-DD (default: today)"),
				view: z
					.enum(["products", "lines"])
					.default("products")
					.describe("One row per product (default), or every line"),
				category: z
					.enum(CATEGORY_FILTERS)
					.optional()
					.describe("Only products of this category, or all of food, not_food or unknown, as rows"),
				...accountInput(ONLY_THIS_ACCOUNT),
				...chainInput(ONLY_THIS_CHAIN),
				limit: z
					.number()
					.int()
					.min(1)
					.max(MAX_LIMIT)
					.default(DEFAULT_LIMIT)
					.describe(`Most rows to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})`),
				offset: z
					.number()
					.int()
					.min(0)
					.default(0)
					.describe("Rows to skip: `nextOffset` of the call before"),
			}),
		},
		async ({ startDate, endDate: lastDay, view, category, account, chain, limit, offset }) =>
			run("Error reading purchased items", async () => {
				const endDate = lastDay ?? helsinkiTodayDate();
				if (startDate > endDate) {
					throw new Error(
						`startDate ${startDate} is after endDate ${endDate}: swap or change them.`,
					);
				}
				const only = findStoredAccount(account);
				await importKReceipts();
				const found = readPurchases({ startDate, endDate, account: only, chain });
				const lines = category ? found.lines.filter(isIn(category)) : found.lines;
				const table = view === "lines" ? lineTable(lines) : productTable(lines);
				return okCompact({
					startDate,
					endDate,
					weeksInPeriod: weeksBetween(startDate, endDate),
					...(only ? accountField(only) : {}),
					...(chain ? { chain } : {}),
					...describePeriod(found),
					view,
					...(category ? { category } : {}),
					...page(table.rows, limit, offset),
					columns: table.columns,
					rows: table.rows.slice(offset, offset + limit),
				});
			}),
	);
}

function weeksBetween(startDate: string, endDate: string): number {
	return (Date.parse(weekOf(endDate)) - Date.parse(weekOf(startDate))) / (7 * 86_400_000) + 1;
}

const isIn =
	(filter: CategoryFilter) =>
	({ category }: PurchasedLine): boolean => {
		if (category === null) return false;
		if (filter === "food") return isFood(category) === true;
		if (filter === "not_food") return isFood(category) === false;
		return category === filter;
	};

function describePeriod(found: PurchasesInPeriod) {
	const { withoutLines, mismatched, lines } = found;
	const products = lines.filter(({ kind }) => kind === "product");
	return {
		purchases: found.purchases,
		purchasesTotal: found.total,
		firstPurchase: found.firstDate,
		lastPurchase: found.lastDate,
		productsTotal: sumEuros(products.map(({ total }) => total)),
		...categoryFigures(lines),
		otherLines: otherLines(lines),
		...(withoutLines.count > 0 ? { purchasesWithoutLines: withoutLines } : {}),
		...(mismatched.count > 0 ? { linesNotMatchingTotal: mismatched } : {}),
		...(found.purchases === 0
			? {
					note:
						"No purchases stored for this period. purchase_history_stats shows what is " +
						"stored; sync_receipts with these dates fetches the period.",
				}
			: {}),
	};
}

function categoryFigures(lines: PurchasedLine[]) {
	const totals = totalsPerCategory(lines);
	const sumWhere = (food: boolean | null) =>
		sumEuros(totals.flatMap((t) => (isFood(t.category) === food ? [t.total] : [])));
	const byCategory: Partial<
		Record<ProductCategory, { food: boolean | null; products: number; total: number }>
	> = {};
	for (const { category, products, total } of totals) {
		byCategory[category] = { food: isFood(category), products, total };
	}
	return {
		foodTotals: { food: sumWhere(true), notFood: sumWhere(false), unknown: sumWhere(null) },
		byCategory,
	};
}

function otherLines(lines: PurchasedLine[]): Record<string, { lines: number; total: number }> {
	const amounts = new Map<string, number[]>();
	for (const { kind, total } of lines) {
		if (kind !== "product") amounts.set(kind, [...(amounts.get(kind) ?? []), total]);
	}
	return Object.fromEntries(
		[...amounts].map(([kind, totals]) => [kind, { lines: totals.length, total: sumEuros(totals) }]),
	);
}

// Like the accounts: a history of the S-group alone does not speak of chains.
const otherChains = (): boolean => listStoredChains().some((chain) => chain !== S_GROUP_CHAIN);

function productTable(lines: PurchasedLine[]) {
	const chains = otherChains();
	const rows = totalsPerProduct(lines).map((p) => [
		p.name,
		p.times,
		p.weeks,
		p.quantities,
		p.total,
		p.firstDate,
		p.lastDate,
		p.category,
		...(chains ? [p.chain] : []),
	]);
	return { columns: chains ? [...PRODUCT_COLUMNS, "chain"] : PRODUCT_COLUMNS, rows };
}

function lineTable(lines: PurchasedLine[]) {
	const several = hasSeveralAccounts();
	const chains = otherChains();
	const rows = lines.map((l) => [
		l.date,
		l.receiptId,
		l.store,
		l.kind,
		l.name,
		l.quantity,
		l.unit,
		l.total,
		l.category,
		...(several ? [accountField(l.account).account] : []),
		...(chains ? [l.chain] : []),
	]);
	const columns = [...LINE_COLUMNS, ...(several ? ["account"] : []), ...(chains ? ["chain"] : [])];
	return { columns, rows };
}

function page(rows: unknown[], limit: number, offset: number) {
	const matching = rows.length;
	const end = Math.min(offset + limit, matching);
	const returned = Math.max(end - offset, 0);
	const counts = { matchingRows: matching, returnedRows: returned, offset };
	if (returned === matching) return counts;
	if (returned === 0) {
		return { ...counts, notShown: `offset ${offset} is past the last of ${matching} rows.` };
	}
	const shown = `Rows ${offset + 1}-${end} of ${matching}.`;
	if (end === matching) return { ...counts, notShown: `${shown} The earlier ones are not here.` };
	return {
		...counts,
		notShown: `${shown} ${matching - end} more follow: call again with offset ${end}.`,
		nextOffset: end,
	};
}
