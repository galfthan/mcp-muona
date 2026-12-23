// One sync_receipts call over the chains: each runs whatever happens to the
// others.

import { K_GROUP_CHAIN, LIDL_CHAIN, type ReceiptChain, S_GROUP_CHAIN } from "../chain.ts";
import { type KImport, kImportProblem } from "../k-group/import.ts";
import type { LidlAccountResult } from "../store/lidl-sync.ts";
import { accountField } from "./accounts.ts";
import { problemOf, problemsOf } from "./chains.ts";

export type SyncChainsParams = {
	chain: ReceiptChain | undefined;
	syncSGroup(): Promise<Record<string, unknown>>;
	// Null: no account in question has a Lidl login.
	syncLidl: (() => Promise<LidlAccountResult[]>) | null;
	// Null: there is no folder of K-ryhmä's receipts.
	importK?: (() => Promise<KImport | null>) | null;
};

export async function syncChains(params: SyncChainsParams) {
	const { chain, syncSGroup } = params;
	const wants = (one: ReceiptChain) => chain === undefined || chain === one;
	const syncLidl = wants(LIDL_CHAIN) ? params.syncLidl : null;
	const importK = wants(K_GROUP_CHAIN) ? (params.importK ?? null) : null;
	if (syncLidl === null && importK === null) return syncSGroup();

	const [sGroup, lidl, kGroup] = await Promise.all([
		wants(S_GROUP_CHAIN)
			? syncSGroup().then(
					(result) => ({ result, error: null }),
					(error: unknown) => ({ result: null, error }),
				)
			: null,
		syncLidl?.() ?? null,
		importK?.() ?? null,
	]);
	const kProblem = kGroup && kImportProblem(kGroup);
	const problems = [
		...(sGroup && sGroup.result === null ? problemsOf(S_GROUP_CHAIN, sGroup.error) : []),
		...(lidl ?? []).flatMap(({ account, outcome }) =>
			outcome.ok ? [] : [problemOf(LIDL_CHAIN)({ account: account.name, ...outcome })],
		),
		...(kProblem ? problemsOf(K_GROUP_CHAIN, kProblem) : []),
	];
	const gaveSomething =
		(sGroup !== null && sGroup.result !== null) ||
		(lidl ?? []).some(({ outcome }) => outcome.ok) ||
		(kGroup !== null && kGroup.error === null);
	if (!gaveSomething) throw new Error(problems.map(({ error }) => error).join(" "));

	return {
		...sGroup?.result,
		...(lidl
			? {
					lidl: lidl.map(({ account, outcome }) => ({
						...accountField(account.key),
						...(outcome.ok ? outcome.summary : outcome),
					})),
				}
			: {}),
		...(kGroup ? { kRyhma: describeImport(kGroup) } : {}),
		...(problems.length > 0 ? { problems } : {}),
	};
}

function describeImport({ error, ...rest }: KImport) {
	return error === null ? rest : { ok: false, error };
}
