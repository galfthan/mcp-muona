import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { configuredAccounts, hasSeveralAccounts, selectAccounts } from "../accounts.ts";
import { LIDL_CHAIN } from "../chain.ts";
import { defaultSyncRange, helsinkiTodayDate } from "../date-range.ts";
import { importKReceipts } from "../k-group/import.ts";
import { categoryKey, readCategories, UNKNOWN_CATEGORY } from "../store/categories.ts";
import { syncLidlAccounts } from "../store/lidl-sync.ts";
import { productNameOf } from "../store/purchased-items.ts";
import {
	getStats,
	listStoredAccounts,
	listStoredChains,
	resolveDbPath,
	searchItems,
} from "../store/receipts-db.ts";
import { type AccountSyncResult, failuresOf, syncAccounts } from "../store/sync-accounts.ts";
import { resolveManualSyncRange } from "../store/sync-coverage.ts";
import {
	accountField,
	accountInput,
	findStoredAccount,
	ONLY_THIS_ACCOUNT,
	severalAccountsNote,
} from "./accounts.ts";
import { LOCAL_READ, WRITE } from "./annotations.ts";
import { accountsAtLidl, chainInput, kImportFor, ONLY_THIS_CHAIN } from "./chains.ts";
import { syncChains } from "./sync-chains.ts";
import { ok, run } from "./tool-result.ts";

const DATE = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
	.describe("Date in YYYY-MM-DD format");

export function registerHistoryTools(server: McpServer): void {
	server.registerTool(
		"sync_receipts",
		{
			title: "Purchase history: sync receipts",
			annotations: { ...WRITE, idempotentHint: true },
			description:
				"Download receipts from S-Etukortti into the local purchase-history database " +
				"(fetches summaries for the date range, then full line-item detail for any receipts " +
				"not already stored). Requires a valid S-Etukortti session — see " +
				"s_etukortti_session_status if this fails. Without dates it fetches only what is new: " +
				"from the day before the last successfully synced day through today (the last ~2 " +
				"months the first time). Pass dates only to backfill an older period; the background " +
				"auto-sync keeps recent days current, so a routine call needs no dates.\n" +
				"With a Lidl login it also fetches Lidl's new receipts, whatever the dates: `lidl` has " +
				"that result. The first runs bring Lidl's older receipts in shares; call again while " +
				"`historyComplete` is false. With a folder of K-ryhmä's receipt PDFs set up " +
				"it imports the new files too (`kRyhma`). A chain that failed is named in `problems`, " +
				"and the others' receipts are stored all the same." +
				(hasSeveralAccounts()
					? " Syncs all accounts, one after the other; `accounts` has the full result of each, " +
						"`failedAccounts` names what failed, and the top-level counts are sums. It is an " +
						"error only when all fail."
					: ""),
			inputSchema: z.object({
				startDate: DATE.optional().describe(
					"First day to sync; give it only for a backfill (default: see description)",
				),
				endDate: DATE.optional().describe("Last day to sync (default: today)"),
				...accountInput(ONLY_THIS_ACCOUNT),
				...chainInput(ONLY_THIS_CHAIN),
			}),
		},
		async ({ startDate, endDate, account, chain }) =>
			run("Error syncing receipts", async () => {
				const wantsLidl = chain === undefined || chain === LIDL_CHAIN;
				const atLidl = wantsLidl ? accountsAtLidl(account, chain) : [];
				const today = helsinkiTodayDate();
				const fallback = defaultSyncRange();
				const rangeOf = (key: string) =>
					resolveManualSyncRange({ startDate, endDate }, today, fallback, key);
				// Taken before the sync, which moves the day it starts from.
				const accounts = selectAccounts(account);
				const [first] = accounts;
				const importK = kImportFor(account === undefined ? undefined : first?.key, chain);
				const ranges = new Map(accounts.map(({ key }) => [key, rangeOf(key)]));
				const syncSGroup = async () => {
					const results = await syncAccounts({
						accounts,
						optionsFor(key) {
							const range = ranges.get(key) ?? rangeOf(key);
							return { startDate: range.startDate, endDate: range.endDate, today };
						},
					});
					return describeSync(results, ranges);
				};
				const syncLidl = atLidl.length > 0 ? () => syncLidlAccounts(atLidl) : null;
				return ok(await syncChains({ chain, syncSGroup, syncLidl, importK }));
			}),
	);

	server.registerTool(
		"search_purchases",
		{
			title: "Purchase history: search",
			annotations: LOCAL_READ,
			description:
				"Search the local purchase-history database (no network access) for previously " +
				"purchased items by name, date range, and/or store. For everything bought in a period or " +
				"totals per product, use get_purchased_items. Use sync_receipts first if the database " +
				"is empty or stale (see purchase_history_stats). Covers S-ryhmä, Lidl and K-ryhmä; " +
				"`chain` says which each item is from. A product's `category` says what goods it is, " +
				"`unknown` until somebody has categorised it (set_product_categories)." +
				severalAccountsNote(),
			inputSchema: z.object({
				query: z.string().optional().describe("Case-insensitive substring match against item name"),
				startDate: DATE.optional().describe("Only include purchases on or after this date"),
				endDate: DATE.optional().describe("Only include purchases on or before this date"),
				store: z
					.string()
					.optional()
					.describe("Case-insensitive substring match against store name"),
				...accountInput(ONLY_THIS_ACCOUNT),
				...chainInput(ONLY_THIS_CHAIN),
				limit: z
					.number()
					.int()
					.min(1)
					.max(200)
					.optional()
					.default(50)
					.describe("Maximum number of items to return (default 50, max 200)"),
			}),
		},
		async ({ query, startDate, endDate, store, account: label, chain, limit }) =>
			run("Error searching purchase history", async () => {
				await importKReceipts();
				const account = findStoredAccount(label);
				const items = searchItems({
					nameLike: query,
					startDate,
					endDate,
					store,
					account,
					chain,
					limit,
				});
				const categories = readCategories();
				return ok({
					count: items.length,
					items: items.map(({ account: key, ...item }) => {
						const product = productNameOf(item, item.store);
						return {
							...item,
							...(product === null
								? {}
								: { category: categories.get(categoryKey(product)) ?? UNKNOWN_CATEGORY }),
							...accountField(key),
						};
					}),
				});
			}),
	);

	server.registerTool(
		"purchase_history_stats",
		{
			title: "Purchase history: coverage",
			annotations: LOCAL_READ,
			description:
				"Summary of the local long-term purchase-history database: receipt and item counts, " +
				"the covered date range, and how many receipts failed to parse cleanly. This database " +
				"is built by sync_receipts and searched by search_purchases; call this to check whether " +
				"it's populated and up to date before relying on it. Covers S-ryhmä, Lidl and K-ryhmä; " +
				"when several have purchases, `byChain` splits the figures." +
				(hasSeveralAccounts()
					? " The figures cover all accounts; `byAccount` splits them the same way."
					: ""),
			inputSchema: z.object({
				...accountInput(ONLY_THIS_ACCOUNT),
				...chainInput(ONLY_THIS_CHAIN),
			}),
		},
		async ({ account, chain }) =>
			run("Error reading purchase history stats", async () => {
				await importKReceipts();
				const only = findStoredAccount(account);
				const chains = chain ? [] : listStoredChains();
				return ok({
					...(only ? accountField(only) : {}),
					...(chain ? { chain } : {}),
					...getStats(only, chain),
					...(hasSeveralAccounts() && !only
						? {
								byAccount: accountsWithStats().map((key) => ({
									...accountField(key),
									...getStats(key, chain),
								})),
							}
						: {}),
					...(chains.length > 1
						? { byChain: chains.map((name) => ({ chain: name, ...getStats(only, name) })) }
						: {}),
					dbPath: resolveDbPath(),
				});
			}),
	);
}

type SyncRange = ReturnType<typeof resolveManualSyncRange>;

// One account's result as it has always been; several as sums, with each
// account's own result beside them.
export function describeSync(results: AccountSyncResult[], ranges: Map<string, SyncRange>) {
	const described = results.map(({ account, outcome }) => ({
		...accountField(account.key),
		range: ranges.get(account.key),
		...(outcome.ok ? outcome.summary : outcome),
	}));
	const [only] = described;
	if (described.length === 1 && only) return only;

	const synced = results.flatMap(({ outcome }) => (outcome.ok ? [outcome.summary] : []));
	return {
		summariesUpserted: synced.reduce((sum, s) => sum + s.summariesUpserted, 0),
		detailsFetched: synced.reduce((sum, s) => sum + s.detailsFetched, 0),
		parserMismatches: synced.flatMap((s) => s.parserMismatches),
		errors: synced.flatMap((s) => s.errors),
		failedAccounts: failuresOf(results),
		accounts: described,
	};
}

// The accounts with purchases and the configured ones, main first.
function accountsWithStats(): string[] {
	const configured = configuredAccounts().map(({ key }) => key);
	return [...configured, ...listStoredAccounts().filter((key) => !configured.includes(key))];
}
