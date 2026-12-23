// One receipt sync over every account. Each runs whatever happens to the others
// and reports its own outcome.

import type { Account } from "../accounts.ts";
import { SessionExpiredError } from "../browser/s-group/errors.ts";
import { LidlLoginError } from "../lidl/errors.ts";
import { accountLogger } from "../logger.ts";
import { type SyncOptions, type SyncSummary, syncReceipts } from "./sync.ts";

// needsLogin: only the human's login to that shop gets this going again.
export type AccountFailure = { ok: false; error: string; needsLogin: boolean };

export type AccountSyncResult = {
	account: Account;
	outcome: { ok: true; summary: SyncSummary } | AccountFailure;
};

export type NamedFailure = AccountFailure & { account: string };

// Not one account gave anything.
export class AccountsFailedError extends Error {
	override name = "AccountsFailedError";
	readonly failures: NamedFailure[];

	constructor(failures: NamedFailure[]) {
		super(failures.map(({ account, error }) => `${account}: ${error}`).join(" "));
		this.failures = failures;
	}
}

export function accountFailure(account: Account, error: unknown): AccountFailure {
	accountLogger(account.key).warn({ err: error }, "Reading an account's receipts failed");
	return {
		ok: false,
		error: error instanceof Error ? error.message : String(error),
		needsLogin: error instanceof SessionExpiredError || error instanceof LidlLoginError,
	};
}

export function failuresOf(results: AccountSyncResult[]): NamedFailure[] {
	return results.flatMap(({ account, outcome }) =>
		outcome.ok ? [] : [{ account: account.name, ...outcome }],
	);
}

export type SyncAccountsParams = {
	accounts: Account[];
	optionsFor(account: string): SyncOptions;
	syncFn?: typeof syncReceipts;
};

// Throws only when every account failed; a single one's own error as it is. One
// after the other: two accounts at once would keep two browsers busy.
export async function syncAccounts(params: SyncAccountsParams): Promise<AccountSyncResult[]> {
	const { accounts, optionsFor, syncFn = syncReceipts } = params;
	const results: AccountSyncResult[] = [];
	const errors: unknown[] = [];
	for (const account of accounts) {
		try {
			const summary = await syncFn({ ...optionsFor(account.key), account: account.key });
			results.push({ account, outcome: { ok: true, summary } });
		} catch (error) {
			errors.push(error);
			results.push({ account, outcome: accountFailure(account, error) });
		}
	}
	if (errors.length < results.length) return results;
	if (errors.length === 1) throw errors[0];
	throw new AccountsFailedError(failuresOf(results));
}
