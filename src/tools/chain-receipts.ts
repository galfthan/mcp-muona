// The receipts of every chain in one answer.

import { MAIN_ACCOUNT } from "../account.ts";
import { type Account, isConfiguredAccount } from "../accounts.ts";
import type { ReceiptSummary } from "../browser/s-etukortti.ts";
import { K_GROUP_CHAIN, LIDL_CHAIN, type ReceiptChain, S_GROUP_CHAIN } from "../chain.ts";
import { importKReceipts, type KImport, kImportProblem } from "../k-group/import.ts";
import type { fetchLidlReceipt } from "../lidl/receipts.ts";
import { getReceipt, listStoredReceipts, type StoredReceipt } from "../store/receipts-db.ts";
import { type ListReceiptsParams, listReceipts } from "./account-receipts.ts";
import { accountField } from "./accounts.ts";
import { accountsAtLidl, kImportFor, problemOf, problemsOf } from "./chains.ts";

export type ListChainsParams = ListReceiptsParams & {
	only: ReceiptChain | undefined;
	fetchLidlReceipts: ListReceiptsParams["fetchReceipts"];
	importK?: typeof importKReceipts;
};

type Listed = Pick<
	Awaited<ReturnType<typeof listReceipts>>,
	"count" | "receipts" | "storedUnderOtherAccount" | "failedAccounts"
>;
// `problem`: something is missing though the chain could be read.
type Part = {
	chain: ReceiptChain;
	listed: Listed | null;
	error?: unknown;
	problem?: string | null;
};

const startOf = ({ transactionStart }: ReceiptSummary) => Date.parse(transactionStart);

// These come only from files, so once imported the database has them all.
async function listKReceipts(
	{ startDate, endDate }: ListReceiptsParams,
	importing: Promise<KImport | null>,
): Promise<Part> {
	const imported = await importing;
	const rows = listStoredReceipts(startDate, endDate, MAIN_ACCOUNT, K_GROUP_CHAIN);
	const problem = imported && kImportProblem(imported);
	if (imported?.error && rows.length === 0) {
		return { chain: K_GROUP_CHAIN, listed: null, error: new Error(imported.error) };
	}
	const receipts = rows.map((row) => ({ ...row, ...accountField(MAIN_ACCOUNT) }));
	return { chain: K_GROUP_CHAIN, listed: { count: rows.length, receipts }, problem };
}

// The S-group's answer as it has always been, with the other chains' receipts
// among them. A chain that fails is a problem beside the others' receipts, and an
// error only when nothing could be read. One that is not set up is not mentioned.
export async function listChains(params: ListChainsParams) {
	const { only, fetchLidlReceipts, importK, ...asked } = params;
	const wants = (chain: ReceiptChain) => only === undefined || only === chain;
	const atLidl = wants(LIDL_CHAIN) ? accountsAtLidl(asked.account?.key, only) : [];
	const importing = kImportFor(asked.account?.key, only, importK);
	const part = (chain: ReceiptChain, listing: Promise<Listed>): Promise<Part> =>
		listing.then(
			(listed) => ({ chain, listed }),
			(error: unknown) => ({ chain, listed: null, error }),
		);
	const lidl = () =>
		listReceipts({ ...asked, chain: LIDL_CHAIN, asked: atLidl, fetchReceipts: fetchLidlReceipts });
	const parts = await Promise.all([
		...(wants(S_GROUP_CHAIN) ? [part(S_GROUP_CHAIN, listReceipts(asked))] : []),
		...(wants(LIDL_CHAIN) ? [part(LIDL_CHAIN, lidl())] : []),
		...(importing ? [listKReceipts(asked, importing())] : []),
	]);
	const read = parts.flatMap(({ chain, listed, problem }) =>
		listed ? [{ chain, listed, problem }] : [],
	);
	const failed = parts.filter(({ listed }) => listed === null);
	// Lidl without a login has nothing to say, so it does not soften the failure.
	const hasOthers = atLidl.length > 0 || importing !== null;
	const readable = read.filter(({ chain }) => chain !== LIDL_CHAIN || atLidl.length > 0);
	const [first] = failed;
	if (first && readable.length === 0) {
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
		...read.flatMap(({ chain, listed, problem }) => [
			...(listed.failedAccounts ?? []).map(problemOf(chain)),
			...(problem ? problemsOf(chain, problem) : []),
		]),
	];
	return {
		startDate: params.startDate,
		endDate: params.endDate,
		count: receipts.length,
		receipts,
		...(others > 0 ? { storedUnderOtherAccount: others } : {}),
		...(sGroup?.failedAccounts ? { failedAccounts: sGroup.failedAccounts } : {}),
		...(hasOthers && problems.length > 0 ? { problems } : {}),
	};
}

const describeStored = (stored: StoredReceipt) => ({
	receiptId: stored.receiptId,
	chain: stored.chain,
	...accountField(stored.account),
	store: stored.placeOfBusinessName,
	transactionStart: stored.transactionStart,
	totalAmount: stored.totalAmount,
	items: stored.items,
	parsedTotal: stored.parsedTotal,
	rawText: stored.rawText,
});

export const isKReceiptId = (receiptId: string): boolean => receiptId.startsWith("k-");

export async function readKReceipt(receiptId: string, importK = importKReceipts) {
	const imported = await importK();
	const stored = getReceipt(receiptId);
	if (stored) return describeStored(stored);
	const problem = imported && kImportProblem(imported);
	throw new Error(
		`No K-ryhmä receipt ${receiptId} is stored. They come only from the PDF files the user puts ` +
			`in the folder MUONA_K_RECEIPTS_DIR names.${problem ? ` ${problem}` : ""}`,
	);
}

export type FetchLidlReceipt = typeof fetchLidlReceipt;

// From the database once synced, which needs no login; else from Lidl.
export async function readLidlReceipt(
	receiptId: string,
	account: Account | null,
	fetchReceipt: FetchLidlReceipt,
) {
	const stored = getReceipt(receiptId);
	if (stored?.rawText) return describeStored(stored);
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
