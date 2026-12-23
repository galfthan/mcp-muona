// The receipts of both chains in one answer.

import { type Account, isConfiguredAccount } from "../accounts.ts";
import type { ReceiptSummary } from "../browser/s-etukortti.ts";
import { LIDL_CHAIN, type ReceiptChain, S_GROUP_CHAIN } from "../chain.ts";
import type { fetchLidlReceipt } from "../lidl/receipts.ts";
import { getReceipt } from "../store/receipts-db.ts";
import { type ListReceiptsParams, listReceipts } from "./account-receipts.ts";
import { accountField } from "./accounts.ts";
import { accountsAtLidl, problemOf, problemsOf } from "./chains.ts";

export type ListBothParams = ListReceiptsParams & {
	only: ReceiptChain | undefined;
	fetchLidlReceipts: ListReceiptsParams["fetchReceipts"];
};

type Listed = Awaited<ReturnType<typeof listReceipts>>;
type Part = { chain: ReceiptChain; listed: Listed | null; error: unknown };

const startOf = ({ transactionStart }: ReceiptSummary) => Date.parse(transactionStart);

// The S-group's answer as it has always been, with Lidl's receipts among them.
// A chain that fails is a problem beside the other's receipts, and an error only
// when nothing could be read. Without a Lidl login Lidl is not mentioned.
export async function listBothChains({ only, fetchLidlReceipts, ...params }: ListBothParams) {
	const atLidl = accountsAtLidl(params.account?.key, only);
	const part = (chain: ReceiptChain, listing: Promise<Listed>): Promise<Part> =>
		listing.then(
			(listed) => ({ chain, listed, error: null }),
			(error: unknown) => ({ chain, listed: null, error }),
		);
	const parts = await Promise.all([
		...(only === LIDL_CHAIN ? [] : [part(S_GROUP_CHAIN, listReceipts(params))]),
		...(only === S_GROUP_CHAIN
			? []
			: [
					part(
						LIDL_CHAIN,
						listReceipts({
							...params,
							chain: LIDL_CHAIN,
							asked: atLidl,
							fetchReceipts: fetchLidlReceipts,
						}),
					),
				]),
	]);
	const read = parts.flatMap(({ chain, listed }) => (listed ? [{ chain, listed }] : []));
	const failed = parts.filter(({ listed }) => listed === null);
	// Lidl without a login has nothing to say, so it does not soften the failure.
	const [first] = failed;
	if (first && (read.length === 0 || atLidl.length === 0)) {
		if (failed.length === 1) throw first.error;
		throw new Error(
			failed.flatMap(({ chain, error }) => problemsOf(chain, error).map((p) => p.error)).join(" "),
		);
	}

	const receipts = read.flatMap(({ chain, listed }) =>
		listed.receipts.map((receipt) => ({ ...receipt, chain })),
	);
	if (read.filter(({ listed }) => listed.count > 0).length > 1) {
		receipts.sort((a, b) => startOf(b) - startOf(a));
	}
	const others = read.reduce((sum, { listed }) => sum + (listed.storedUnderOtherAccount ?? 0), 0);
	const sGroup = read.find(({ chain }) => chain === S_GROUP_CHAIN)?.listed;
	const problems = [
		...failed.flatMap(({ chain, error }) => problemsOf(chain, error)),
		...read.flatMap(({ chain, listed }) => (listed.failedAccounts ?? []).map(problemOf(chain))),
	];
	return {
		startDate: params.startDate,
		endDate: params.endDate,
		count: receipts.length,
		receipts,
		...(others > 0 ? { storedUnderOtherAccount: others } : {}),
		...(sGroup?.failedAccounts ? { failedAccounts: sGroup.failedAccounts } : {}),
		...(atLidl.length > 0 && problems.length > 0 ? { problems } : {}),
	};
}

export type FetchLidlReceipt = typeof fetchLidlReceipt;

// From the database once synced, which needs no login; else from Lidl.
export async function readLidlReceipt(
	receiptId: string,
	account: Account | null,
	fetchReceipt: FetchLidlReceipt,
) {
	const stored = getReceipt(receiptId);
	if (stored?.rawText) {
		return {
			receiptId,
			chain: LIDL_CHAIN,
			...accountField(stored.account),
			store: stored.placeOfBusinessName,
			transactionStart: stored.transactionStart,
			totalAmount: stored.totalAmount,
			items: stored.items,
			parsedTotal: stored.parsedTotal,
			rawText: stored.rawText,
		};
	}
	const owner = stored && isConfiguredAccount(stored.account) ? stored.account : undefined;
	const candidates = accountsAtLidl(account?.key ?? owner, LIDL_CHAIN);
	const errors: { account: Account; error: unknown }[] = [];
	for (const candidate of candidates) {
		try {
			const { store, transactionStart, rawText, parsed } = await fetchReceipt(
				receiptId,
				candidate.key,
			);
			return {
				receiptId,
				chain: LIDL_CHAIN,
				...accountField(stored?.account ?? candidate.key),
				store: stored?.placeOfBusinessName ?? store,
				transactionStart: stored?.transactionStart ?? transactionStart,
				// The receipt's own page has no right total, only the list does.
				totalAmount: stored?.totalAmount ?? parsed.total,
				items: parsed.items,
				parsedTotal: parsed.total,
				rawText,
			};
		} catch (error) {
			errors.push({ account: candidate, error });
		}
	}
	const [first] = errors;
	if (errors.length === 1 && first) throw first.error;
	throw new Error(
		errors
			.map(
				({ account: { name }, error }) =>
					`${name}: ${error instanceof Error ? error.message : error}`,
			)
			.join(" "),
	);
}
