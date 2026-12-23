// How the tools speak of the chains whose receipts they give.

import * as z from "zod/v4";
import { type Account, selectAccounts } from "../accounts.ts";
import { SessionExpiredError } from "../browser/s-group/errors.ts";
import { LIDL_CHAIN, RECEIPT_CHAINS, type ReceiptChain } from "../chain.ts";
import { LidlLoginError } from "../lidl/errors.ts";
import { hasLidlLogin } from "../lidl/session.ts";
import { AccountsFailedError, type NamedFailure } from "../store/sync-accounts.ts";
import { accountField } from "./accounts.ts";

// The `chain` parameter, spread into a tool's input schema.
export const chainInput = (what: string) => ({
	chain: z.enum(RECEIPT_CHAINS).optional().describe(what),
});

export const ONLY_THIS_CHAIN =
	"Only this chain's: s-ryhma (Prisma, S-market, ...) or lidl (default: both).";

// One chain that could not be read, beside what the other gave.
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
		...(accountField("").account === undefined ? {} : { account }),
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
