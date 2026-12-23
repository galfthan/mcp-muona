// One sync_receipts call over both chains: each runs whatever happens to the
// other.

import { LIDL_CHAIN, type ReceiptChain, S_GROUP_CHAIN } from "../chain.ts";
import type { LidlAccountResult } from "../store/lidl-sync.ts";
import { accountField } from "./accounts.ts";
import { problemOf, problemsOf } from "./chains.ts";

export type SyncBothParams = {
	chain: ReceiptChain | undefined;
	syncSGroup(): Promise<Record<string, unknown>>;
	// Null: no account in question has a Lidl login.
	syncLidl: (() => Promise<LidlAccountResult[]>) | null;
};

export async function syncChains({ chain, syncSGroup, syncLidl }: SyncBothParams) {
	if (chain === S_GROUP_CHAIN || syncLidl === null) return syncSGroup();
	const [sGroup, lidl] = await Promise.all([
		chain === LIDL_CHAIN
			? { result: {}, error: null }
			: syncSGroup().then(
					(result) => ({ result, error: null }),
					(error: unknown) => ({ result: {}, error }),
				),
		syncLidl(),
	]);
	const problems = [
		...(sGroup.error === null ? [] : problemsOf(S_GROUP_CHAIN, sGroup.error)),
		...lidl.flatMap(({ account, outcome }) =>
			outcome.ok ? [] : [problemOf(LIDL_CHAIN)({ account: account.name, ...outcome })],
		),
	];
	const sGroupGaveNothing = chain === LIDL_CHAIN || sGroup.error !== null;
	if (sGroupGaveNothing && lidl.every(({ outcome }) => !outcome.ok)) {
		throw new Error(problems.map(({ error }) => error).join(" "));
	}
	return {
		...sGroup.result,
		lidl: lidl.map(({ account, outcome }) => ({
			...accountField(account.key),
			...(outcome.ok ? outcome.summary : outcome),
		})),
		...(problems.length > 0 ? { problems } : {}),
	};
}
