// How the receipts of several accounts are put on one list, and whose login one
// receipt is read with.

import { type Account, configuredAccounts, findAccount, isConfiguredAccount } from "../accounts.ts";
import type { ReceiptDetail, ReceiptSummary } from "../browser/s-etukortti.ts";
import { type ReceiptChain, S_GROUP_CHAIN } from "../chain.ts";
import { parseReceiptText } from "../receipt-text.ts";
import {
	getReceipt,
	listStoredAccounts,
	listStoredReceipts,
	storedAccountsOf,
} from "../store/receipts-db.ts";
import {
	type AccountFailure,
	AccountsFailedError,
	accountFailure,
} from "../store/sync-accounts.ts";
import { accountField } from "./accounts.ts";

export type ListReceiptsParams = {
	startDate: string;
	endDate: string;
	// Null: every account, those with stored receipts only included.
	account: Account | null;
	chain?: ReceiptChain;
	// Whom to ask the shop for (default: those the account covers).
	asked?: Account[];
	fetchReceipts(startDate: string, endDate: string, account: string): Promise<ReceiptSummary[]>;
};

type ListedReceipt = ReceiptSummary & { account: string };

export async function listReceipts(params: ListReceiptsParams) {
	const { startDate, endDate, account, chain = S_GROUP_CHAIN } = params;
	const asked = params.asked ?? (account ? [account] : configuredAccounts());
	const live = await fetchLive(params, asked);
	const failures = live.flatMap(({ failure }) => (failure ? [failure] : []));
	const { rows: listed, others } = attribute(
		live.flatMap(({ found }) => found),
		account?.key ?? null,
	);
	const known = new Set(listed.map(({ receiptId }) => receiptId));
	const removed = account ? [] : storedOfRemoved(startDate, endDate, chain);
	const rows = [...listed, ...removed.filter(({ receiptId }) => !known.has(receiptId))];
	if (asked.length > 0 && failures.length === asked.length && rows.length === 0) {
		const [only] = failures;
		if (failures.length === 1 && only) throw only.cause;
		throw new AccountsFailedError(failures.map(({ cause, ...failure }) => failure));
	}
	// One account's own list keeps the order the shop gave it.
	if (asked.length > 1 || rows.length > listed.length) {
		rows.sort((a, b) => Date.parse(b.transactionStart) - Date.parse(a.transactionStart));
	}
	return {
		startDate,
		endDate,
		count: rows.length,
		receipts: rows.map(({ account: key, ...row }) => ({ ...row, ...accountField(key) })),
		...(others > 0 ? { storedUnderOtherAccount: others } : {}),
		...(failures.length > 0
			? { failedAccounts: failures.map(({ cause, ...failure }) => failure) }
			: {}),
	};
}

type LiveReceipts = {
	found: ListedReceipt[];
	failure: (AccountFailure & { account: string; cause: unknown }) | null;
};

// At the same time: each account has its own browser and login, and a renewed
// login takes some twenty seconds.
function fetchLive(params: ListReceiptsParams, accounts: Account[]): Promise<LiveReceipts[]> {
	return Promise.all(
		accounts.map(async (account): Promise<LiveReceipts> => {
			try {
				const found = await params.fetchReceipts(params.startDate, params.endDate, account.key);
				return { found: found.map((r) => ({ ...r, account: account.key })), failure: null };
			} catch (cause) {
				const failure = { account: account.name, ...accountFailure(account, cause), cause };
				return { found: [], failure };
			}
		}),
	);
}

// A receipt that two accounts can see is one purchase, of the account it is
// stored under; one not stored yet goes to the first account, as in a sync.
function attribute(
	found: ListedReceipt[],
	only: string | null,
): { rows: ListedReceipt[]; others: number } {
	const stored = storedAccountsOf(found.map(({ receiptId }) => receiptId));
	const unique = new Map<string, ListedReceipt>();
	for (const receipt of found) {
		if (unique.has(receipt.receiptId)) continue;
		const account = stored.get(receipt.receiptId) ?? receipt.account;
		unique.set(receipt.receiptId, { ...receipt, account });
	}
	const rows = [...unique.values()].filter(({ account }) => only === null || account === only);
	return { rows, others: unique.size - rows.length };
}

// Accounts taken out of the configuration cannot be asked, but what they bought
// is still in every sum.
function storedOfRemoved(startDate: string, endDate: string, chain: ReceiptChain): ListedReceipt[] {
	return listStoredAccounts()
		.filter((key) => !isConfiguredAccount(key))
		.flatMap((key) =>
			listStoredReceipts(startDate, endDate, key, chain).map((receipt) => ({
				...receipt,
				account: key,
			})),
		);
}

// From the account it is stored under, else from the first account that has it.
// A removed account's comes from the database.
export async function readReceipt(
	receiptId: string,
	account: Account | null,
	fetchReceipt: (receiptId: string, account: string) => Promise<ReceiptDetail>,
) {
	const stored = getReceipt(receiptId);
	if (stored && !isConfiguredAccount(stored.account)) {
		return {
			receiptId,
			...accountField(stored.account),
			store: stored.placeOfBusinessName,
			transactionStart: stored.transactionStart,
			totalAmount: stored.totalAmount,
			items: stored.items,
			parsedTotal: stored.parsedTotal,
			rawText: stored.rawText,
		};
	}
	const owner = stored ? [findAccount(stored.account)] : configuredAccounts();
	const errors: { account: Account; error: unknown }[] = [];
	for (const candidate of account ? [account] : owner) {
		try {
			const receipt = await fetchReceipt(receiptId, candidate.key);
			const parsed = parseReceiptText(receipt.receiptData);
			return {
				receiptId: receipt.receiptId,
				...accountField(stored?.account ?? candidate.key),
				store: receipt.placeOfBusinessName,
				transactionStart: receipt.transactionStart,
				totalAmount: receipt.totalAmount,
				items: parsed.items,
				parsedTotal: parsed.total,
				rawText: receipt.receiptData,
			};
		} catch (error) {
			errors.push({ account: candidate, error });
		}
	}
	const [only] = errors;
	if (errors.length === 1 && only) throw only.error;
	throw new Error(
		errors
			.map(
				({ account: { name }, error }) =>
					`${name}: ${error instanceof Error ? error.message : String(error)}`,
			)
			.join(" "),
	);
}
