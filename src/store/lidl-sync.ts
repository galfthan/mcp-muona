// Pulls Lidl's receipts into the local database. Lidl lists them newest first
// and takes no dates, so a sync reads pages until one has nothing new. The
// first runs also work through the history behind it, some at a time.

import * as z from "zod/v4";
import { accountSettingKey, MAIN_ACCOUNT } from "../account.ts";
import type { Account } from "../accounts.ts";
import { LIDL_CHAIN } from "../chain.ts";
import { LidlLoginError, LidlNoAnswerError, LidlRefusedError } from "../lidl/errors.ts";
import {
	fetchLidlPage,
	fetchLidlReceipt,
	type LidlReceiptDetail,
	type LidlReceiptPage,
} from "../lidl/receipts.ts";
import { accountLogger } from "../logger.ts";
import {
	getReceipt,
	idsMissingDetail,
	listReceiptsMissingDetail,
	saveReceiptDetail,
	upsertReceiptSummary,
} from "./receipts-db.ts";
import { getSetting, setSetting } from "./settings.ts";
import { DETAIL_RETRY_MS, type SyncSummary } from "./sync.ts";
import { type AccountFailure, accountFailure } from "./sync-accounts.ts";

// With 0.4 s and an answer's time between requests, a run stays under a minute.
const MAX_DETAILS_PER_RUN = 60;
const MAX_PAGES_PER_RUN = 25;
const GIVE_UP_AFTER_NO_ANSWERS = 3;

const LIDL_SYNC_SETTING_KEY = "lidl.sync";

const ProgressSchema = z.object({
	// The last run that ended well.
	at: z.iso.datetime().nullable(),
	// Everything on the pages before this one is stored; null: everything is.
	// Receipts only ever move to later pages, as new ones come before them.
	nextPage: z.number().int().min(1).nullable(),
});
export type LidlSyncProgress = z.infer<typeof ProgressSchema>;

const NOT_STARTED: LidlSyncProgress = { at: null, nextPage: 1 };

// Apart from the S-group's coverage (sync-coverage.ts): one shop being up to
// date says nothing about the other.
export function getLidlSyncProgress(account = MAIN_ACCOUNT): LidlSyncProgress {
	const raw = getSetting(accountSettingKey(LIDL_SYNC_SETTING_KEY, account));
	if (raw === null) return NOT_STARTED;
	try {
		return ProgressSchema.parse(JSON.parse(raw));
	} catch {
		return NOT_STARTED;
	}
}

export type LidlSyncSummary = Omit<SyncSummary, "months"> & {
	// False while older receipts are still to be fetched by the next runs.
	historyComplete: boolean;
};

export type LidlSyncOptions = {
	account?: string;
	now?: Date;
	maxDetails?: number;
	maxPages?: number;
	fetchPage?: (page: number, account: string) => Promise<LidlReceiptPage>;
	fetchDetail?: (receiptId: string, account: string) => Promise<LidlReceiptDetail>;
};

export async function syncLidlReceipts(options: LidlSyncOptions = {}): Promise<LidlSyncSummary> {
	const {
		account = MAIN_ACCOUNT,
		now = new Date(),
		maxDetails = MAX_DETAILS_PER_RUN,
		maxPages = MAX_PAGES_PER_RUN,
		fetchPage = fetchLidlPage,
		fetchDetail = fetchLidlReceipt,
	} = options;
	const logger = accountLogger(account);
	// As in the S-group's sync: a receipt whose detail keeps failing is left be
	// 14 days after it was first seen.
	const retrySince = new Date(now.getTime() - DETAIL_RETRY_MS);
	const parserMismatches: LidlSyncSummary["parserMismatches"] = [];
	const errors: LidlSyncSummary["errors"] = [];
	const tried = new Set<string>();
	let summariesUpserted = 0;
	let detailsFetched = 0;
	let noAnswers = 0;

	const before = getLidlSyncProgress(account);
	let progress = before;
	const record = (change: Partial<LidlSyncProgress>) => {
		progress = { ...progress, ...change };
		setSetting(accountSettingKey(LIDL_SYNC_SETTING_KEY, account), JSON.stringify(progress));
	};

	async function storeDetail(receiptId: string): Promise<void> {
		tried.add(receiptId);
		try {
			const { rawText, parsed } = await fetchDetail(receiptId, account);
			saveReceiptDetail(receiptId, rawText, parsed);
			detailsFetched += 1;
			noAnswers = 0;
			const stored = getReceipt(receiptId);
			if (stored && !stored.parserOk) {
				const { totalAmount: apiTotal, parsedTotal } = stored;
				parserMismatches.push({ receiptId, apiTotal, parsedTotal });
			}
		} catch (error) {
			if (error instanceof LidlLoginError || error instanceof LidlRefusedError) throw error;
			noAnswers = error instanceof LidlNoAnswerError ? noAnswers + 1 : 0;
			if (noAnswers >= GIVE_UP_AFTER_NO_ANSWERS) throw error;
			const message = error instanceof Error ? error.message : String(error);
			logger.error({ err: error, receiptId }, "Failed to sync Lidl receipt detail");
			errors.push({ receiptId, message });
		}
	}

	// False when the run's share is used up before the last of them.
	async function storeDetails(receiptIds: string[]): Promise<boolean> {
		for (const receiptId of receiptIds) {
			if (tried.has(receiptId)) continue;
			if (tried.size >= maxDetails) return false;
			await storeDetail(receiptId);
		}
		return true;
	}

	let page = 1;
	for (let read = 0; read < maxPages; read++) {
		const { receipts, isLast } = await fetchPage(page, account);
		const ids = receipts.map(({ receiptId }) => receiptId);
		const missing = idsMissingDetail(ids, retrySince);
		// Before the details, so that a run cut short still knows of them.
		for (const receipt of receipts) upsertReceiptSummary(receipt, account, LIDL_CHAIN);
		summariesUpserted += receipts.length;

		if (!(await storeDetails(ids.filter((id) => missing.has(id))))) {
			record({ nextPage: page });
			break;
		}
		const nothingNew = missing.size === 0;
		if (isLast || (nothingNew && before.nextPage === null)) {
			record({ nextPage: null });
			break;
		}
		// Past what earlier runs stored, to where they stopped.
		const resumeAt = nothingNew ? (before.nextPage ?? 1) : 1;
		page = Math.max(page + 1, resumeAt);
		record({ nextPage: page });
	}
	await storeDetails(listReceiptsMissingDetail(retrySince, account, LIDL_CHAIN));

	record({ at: now.toISOString() });
	const historyComplete = progress.nextPage === null;
	logger.info({ summariesUpserted, detailsFetched, historyComplete }, "Lidl receipts synced");
	return { summariesUpserted, detailsFetched, parserMismatches, errors, historyComplete };
}

export type LidlAccountResult = {
	account: Account;
	outcome: { ok: true; summary: LidlSyncSummary } | AccountFailure;
};

// Never throws: Lidl's failure is no reason to hide the S-group's result.
export async function syncLidlAccounts(accounts: Account[]): Promise<LidlAccountResult[]> {
	const results: LidlAccountResult[] = [];
	for (const account of accounts) {
		try {
			const summary = await syncLidlReceipts({ account: account.key });
			results.push({ account, outcome: { ok: true, summary } });
		} catch (error) {
			results.push({ account, outcome: accountFailure(account, error) });
		}
	}
	return results;
}
