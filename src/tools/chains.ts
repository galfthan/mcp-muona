// How the tools speak of the chains whose receipts they give.

import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import { type Account, accountName, hasSeveralAccounts, selectAccounts } from "../accounts.ts";
import { SessionExpiredError } from "../browser/s-group/errors.ts";
import { K_GROUP_CHAIN, LIDL_CHAIN, RECEIPT_CHAINS, type ReceiptChain } from "../chain.ts";
import { importKReceipts, type KImport, kReceiptsDir } from "../k-group/import.ts";
import { LidlLoginError } from "../lidl/errors.ts";
import { hasLidlLogin } from "../lidl/session.ts";
import { AccountsFailedError, type NamedFailure } from "../store/sync-accounts.ts";

// The `chain` parameter, spread into a tool's input schema.
export const chainInput = (what: string) => ({
	chain: z.enum(RECEIPT_CHAINS).optional().describe(what),
});

export const ONLY_THIS_CHAIN =
	"Only this chain's: s-ryhma (Prisma, S-market, ...), lidl or k-ryhma (K-Citymarket, " +
	"K-Market, ...) (default: all).";

// One chain that could not be read, or not whole, beside what the others gave.
export type ChainProblem = {
	chain: ReceiptChain;
	account?: string;
	error: string;
	needsLogin: boolean;
};

export const problemOf =
	(chain: ReceiptChain) =>
	({ account, error, needsLogin }: Omit<NamedFailure, "ok">): ChainProblem => ({
		chain,
		...(hasSeveralAccounts() ? { account } : {}),
		error,
		needsLogin,
	});

// Of an error that means the whole chain gave nothing.
export function problemsOf(chain: ReceiptChain, error: unknown): ChainProblem[] {
	if (error instanceof AccountsFailedError) return error.failures.map(problemOf(chain));
	return [
		{
			chain,
			error: error instanceof Error ? error.message : String(error),
			needsLogin: error instanceof SessionExpiredError || error instanceof LidlLoginError,
		},
	];
}

// The accounts to ask Lidl for. Without any, Lidl is left out in silence, unless
// the call wants just Lidl.
export function accountsAtLidl(
	label: string | undefined,
	chain: ReceiptChain | undefined,
): Account[] {
	const accounts = selectAccounts(label).filter(({ key }) => hasLidlLogin(key));
	if (accounts.length === 0 && chain === LIDL_CHAIN) {
		throw new LidlLoginError("no_login", "Muona has no Lidl login.");
	}
	return accounts;
}

// How to bring in K-ryhmä's new receipts, which are all the main account's. Null
// when the call does not want them or no folder is set, which is an error only if
// the call wants nothing else.
export function kImportFor(
	account: string | undefined,
	chain: ReceiptChain | undefined,
	importK = importKReceipts,
): (() => Promise<KImport | null>) | null {
	if (chain !== undefined && chain !== K_GROUP_CHAIN) return null;
	if (chain === K_GROUP_CHAIN && kReceiptsDir() === null) {
		throw new Error(
			"Muona has no folder of K-ryhmä's receipts. The human must set MUONA_K_RECEIPTS_DIR to the " +
				"folder where they keep the PDFs that the K-Ruoka app shares; see the README.",
		);
	}
	const isTheirs = account === undefined || account === MAIN_ACCOUNT;
	if (chain === K_GROUP_CHAIN && !isTheirs) {
		throw new Error(
			`K-ryhmä's receipts are all ${accountName(MAIN_ACCOUNT)}'s: ask without \`account\`.`,
		);
	}
	return kReceiptsDir() !== null && isTheirs ? () => importK() : null;
}
