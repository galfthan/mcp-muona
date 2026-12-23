import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { type Account, findAccount, hasSeveralAccounts, selectAccounts } from "../accounts.ts";
import { type AccountSyncStatus, getAutoSyncStatus } from "../auto-sync.ts";
import * as sEtukortti from "../browser/s-etukortti.ts";
import { sGroupAccount } from "../browser/s-group/index.ts";
import { S_GROUP_CHAIN } from "../chain.ts";
import { fetchLidlReceipt, fetchLidlReceipts, isLidlReceiptId } from "../lidl/receipts.ts";
import { getLoginAges } from "../store/login-history.ts";
import { readReceipt } from "./account-receipts.ts";
import {
	accountInput,
	mainAccountNote,
	ONLY_THIS_ACCOUNT,
	severalAccountsNote,
} from "./accounts.ts";
import { READ } from "./annotations.ts";
import { isKReceiptId, listChains, readKReceipt, readLidlReceipt } from "./chain-receipts.ts";
import { chainInput, ONLY_THIS_CHAIN } from "./chains.ts";
import { ok, run } from "./tool-result.ts";

const DATE = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
	.describe("Date in YYYY-MM-DD format");

const PERIOD = z
	.string()
	.regex(/^\d{4}-\d{2}$/, "Use YYYY-MM")
	.describe("Month in YYYY-MM format");

function helsinkiToday(): { year: number; month: number; day: number } {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: "Europe/Helsinki",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(new Date());
	const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
	return { year: get("year"), month: get("month"), day: get("day") };
}

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

function currentMonthRange(): { startDate: string; endDate: string; period: string } {
	const { year, month } = helsinkiToday();
	const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
	return {
		startDate: `${year}-${pad(month)}-01`,
		endDate: `${year}-${pad(month)}-${pad(lastDay)}`,
		period: `${year}-${pad(month)}`,
	};
}

export function registerReceiptTools(server: McpServer): void {
	server.registerTool(
		"get_receipts",
		{
			title: "Receipts: list (S-Etukortti, Lidl and K-ryhmä)",
			annotations: READ,
			description:
				"List purchase receipts of the logged-in S-ryhmä member (S-Etukortti) and, with a Lidl " +
				"login, of Lidl, and those of K-ryhmä's receipts that the user has put in Muona's " +
				"folder as PDFs (not all their purchases there); `chain` says which. " +
				"Returns receipt IDs, store names, timestamps and " +
				"totals. Defaults to the current calendar month. Use get_receipt for full line items. " +
				"Requires an active session (see s_etukortti_session_status or lidl_session_status if " +
				"this fails). When some chain could not be read, `problems` says which one is missing " +
				"and why: tell the user, since the list is then not complete." +
				(hasSeveralAccounts()
					? `${severalAccountsNote()} \`failedAccounts\` names an account whose receipts could ` +
						"not be read. A receipt that several accounts can see is listed once."
					: ""),
			inputSchema: z.object({
				startDate: DATE.optional().describe("First day to include (default: 1st of current month)"),
				endDate: DATE.optional().describe(
					"Last day to include (default: last day of current month)",
				),
				...accountInput(ONLY_THIS_ACCOUNT),
				...chainInput(ONLY_THIS_CHAIN),
			}),
		},
		async ({ startDate, endDate, account, chain }) =>
			run("Error fetching receipts", async () => {
				const defaults = currentMonthRange();
				return ok(
					await listChains({
						startDate: startDate ?? defaults.startDate,
						endDate: endDate ?? defaults.endDate,
						account: account === undefined ? null : findAccount(account),
						only: chain,
						fetchReceipts: sEtukortti.fetchReceipts,
						fetchLidlReceipts,
					}),
				);
			}),
	);

	server.registerTool(
		"get_receipt",
		{
			title: "Receipts: one receipt",
			annotations: READ,
			description:
				"Fetch one S-Etukortti, Lidl or K-ryhmä receipt by receiptId (from get_receipts). " +
				"Returns the raw printed receipt text plus parsed line items (name, price, quantity, discounts).",
			inputSchema: z.object({
				receiptId: z
					.string()
					.min(1)
					.describe("Receipt ID from get_receipts, e.g. '123456_1111111' or 'lidl-1111'"),
				...accountInput("Read it with this account's login; rarely needed."),
			}),
		},
		async ({ receiptId, account }) =>
			run("Error fetching receipt", async () => {
				const asked = account === undefined ? null : findAccount(account);
				if (isLidlReceiptId(receiptId)) {
					return ok(await readLidlReceipt(receiptId, asked, fetchLidlReceipt));
				}
				if (isKReceiptId(receiptId)) return ok(await readKReceipt(receiptId));
				const receipt = await readReceipt(receiptId, asked, sEtukortti.fetchReceipt);
				return ok({ ...receipt, chain: S_GROUP_CHAIN });
			}),
	);

	server.registerTool(
		"get_bonus_summary",
		{
			title: "S-Etukortti: monthly bonus summary",
			annotations: READ,
			description:
				"S-Etukortti bonus summary for one month: bonus percentage, benefit amounts, " +
				"purchase totals, amount needed for the next bonus level, and the per-purchase list. " +
				"Includes the co-op's bonus level table." +
				mainAccountNote(),
			inputSchema: z.object({
				period: PERIOD.optional().describe("Month to summarize (default: current month)"),
			}),
		},
		async ({ period }) =>
			run("Error fetching bonus summary", async () => {
				const resolved = period ?? currentMonthRange().period;
				const [purchases, levels] = await Promise.all([
					sEtukortti.fetchBenefitsPurchases(resolved),
					sEtukortti.fetchBonusLevels(),
				]);
				return ok({ period: resolved, ...purchases, bonusLevels: levels });
			}),
	);

	server.registerTool(
		"get_bonus_status",
		{
			title: "S-Etukortti: current bonus status",
			annotations: READ,
			description:
				"Quick check of the current month's S-Etukortti bonus status: bonus percentage, " +
				"purchase totals, benefit amount so far, and how much more is needed for the next " +
				"bonus level. Lighter than get_bonus_summary (no per-purchase list or level table)." +
				mainAccountNote(),
			inputSchema: z.object({}),
		},
		async () =>
			run("Error fetching bonus status", async () => {
				const period = currentMonthRange().period;
				const purchases = await sEtukortti.fetchBenefitsPurchases(period);
				return ok({
					period,
					bonusPercent: purchases.periodBonusPercent,
					purchasesTotal: purchases.periodPurchasesTotal,
					bonusPurchasesTotal: purchases.periodBonusPurchasesTotal,
					benefitAmount: purchases.periodBenefitAmount,
					purchasesForNextLevel: purchases.periodPurchasesForNextLevel,
				});
			}),
	);

	server.registerTool(
		"get_benefit_totals",
		{
			title: "S-Etukortti: benefit totals",
			annotations: READ,
			description:
				"S-Etukortti benefit totals over a range of months: accumulated bonus, fuel " +
				"discounts, surplus returns and total benefits. Months are YYYY-MM." +
				mainAccountNote(),
			inputSchema: z.object({
				start: PERIOD.describe("First month of the range, e.g. '2025-07'"),
				end: PERIOD.describe("Last month of the range, e.g. '2026-06'"),
			}),
		},
		async ({ start, end }) =>
			run("Error fetching benefit totals", async () => {
				const totals = await sEtukortti.fetchBenefitsTotals(start, end);
				return ok(totals);
			}),
	);

	server.registerTool(
		"get_discounts",
		{
			title: "S-Etukortti: campaign discounts",
			annotations: READ,
			description:
				"S-Etukortti campaign discounts (kampanjaedut) received in a date range, per month " +
				"and per purchase." +
				mainAccountNote(),
			inputSchema: z.object({
				type: z.enum(["month", "year"]).default("month").describe("Aggregation granularity"),
				startDate: DATE.optional().describe("Range start (default: 1st of current month)"),
				endDate: DATE.optional().describe("Range end (default: today)"),
			}),
		},
		async ({ type, startDate, endDate }) =>
			run("Error fetching discounts", async () => {
				const { year, month, day } = helsinkiToday();
				const discounts = await sEtukortti.fetchDiscounts(
					type,
					startDate ?? `${year}-${pad(month)}-01`,
					endDate ?? `${year}-${pad(month)}-${pad(day)}`,
				);
				return ok(discounts);
			}),
	);

	server.registerTool(
		"s_etukortti_session_status",
		{
			title: "S-Etukortti: session status",
			annotations: READ,
			description:
				"Cheap health check for the S-Etukortti login session — call this periodically " +
				"(e.g. once a day) to verify the session is still alive, not only when a receipt tool " +
				"fails. Only start the login flow with the human user (s_etukortti_login_start) when " +
				"this reports loggedIn: false; never try to log in or request one-time codes yourself " +
				"outside that flow. Like the receipt tools, this check renews an expired session by " +
				"itself; if the S-tunnus SSO has expired too, that can email the user one code." +
				(hasSeveralAccounts()
					? " Checks every account: `accounts` has each one's own state, and the other fields " +
						"are the main account's. Pass the account to s_etukortti_login_start to log one in."
					: ""),
			inputSchema: z.object({ ...accountInput("Check only this account (default: all).") }),
		},
		async ({ account }) =>
			run("Error checking session", async () => {
				const selected = selectAccounts(account);
				const sync = getAutoSyncStatus();
				const enabled = sync.config.enabled;
				const [main, ...others] = selected;
				if (!main) throw new Error("No account selected");
				const own = (name: string) => sync.accounts?.find((a) => a.account === name) ?? sync;
				// Each has its own browser, so they do not wait for one another.
				const [mainStatus, ...otherStatuses] = await Promise.all(
					[main, ...others].map((a) => sessionStatus(a, own(a.name), enabled)),
				);
				if (account !== undefined) return ok({ account: main.name, ...mainStatus });
				if (others.length === 0) return ok(mainStatus);
				const all = [mainStatus, ...otherStatuses].map((status, index) => ({
					account: selected[index]?.name,
					...status,
				}));
				return ok({ ...mainStatus, accounts: all });
			}),
	);
}

async function sessionStatus(account: Account, sync: AccountSyncStatus, enabled: boolean) {
	const { session } = sGroupAccount(account.key);
	const [status, login] = await Promise.all([session.probe(), session.login.state()]);
	const report = session.report();
	return {
		...status,
		login,
		keepalive: report.keepalive,
		autoRelogin: report.autoRelogin,
		appSession: report.appSession,
		idpLease: report.idpLease,
		loginHistory: getLoginAges(undefined, account.key),
		autoSync: {
			lastRun: sync.lastRun,
			nextRunInWindowAt: sync.nextRunInWindowAt,
			enabled,
		},
	};
}
