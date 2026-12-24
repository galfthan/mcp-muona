// CLI wrapper around syncAccounts (see `bun run sync`). Fetches every account's
// receipt summaries and details from the S-Etukortti API into the local database
// (see src/store/receipts-db.ts), then the new Lidl receipts of those with a
// Lidl login and the files in the folder of K-ryhmä's receipts, and prints a human-readable summary.
//
// Usage: bun run scripts/sync-receipts.ts [--start YYYY-MM-DD] [--end YYYY-MM-DD]
// Without dates: from the day before the last successfully synced day through
// today, or from the 1st of the month two months ago when nothing is synced
// yet (Europe/Helsinki). A missing --start or --end falls back to the latter.

import { type Account, configuredAccounts } from "../src/accounts.ts";
import { defaultSyncRange, helsinkiTodayDate } from "../src/date-range.ts";
import { importKReceipts, kImportProblem } from "../src/k-group/import.ts";
import { hasLidlLogin } from "../src/lidl/session.ts";
import { logger } from "../src/logger.ts";
import { syncLidlAccounts } from "../src/store/lidl-sync.ts";
import { closeDb } from "../src/store/receipts-db.ts";
import type { SyncSummary } from "../src/store/sync.ts";
import { syncAccounts } from "../src/store/sync-accounts.ts";
import { resolveManualSyncRange } from "../src/store/sync-coverage.ts";

const say = (msg: string) => process.stdout.write(`${msg}\n`);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseArgs(argv: string[]): { startDate?: string; endDate?: string } {
	const result: { startDate?: string; endDate?: string } = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--start") result.startDate = argv[++i];
		else if (arg === "--end") result.endDate = argv[++i];
	}
	return result;
}

function report(summary: Omit<SyncSummary, "months">): void {
	say(`Summaries upserted: ${summary.summariesUpserted}`);
	say(`Details fetched: ${summary.detailsFetched}`);
	say(`Parser mismatches: ${summary.parserMismatches.length}`);
	for (const mismatch of summary.parserMismatches) {
		say(
			`  - ${mismatch.receiptId}: api=${mismatch.apiTotal} parsed=${mismatch.parsedTotal ?? "null"}` +
				(mismatch.itemsTotal === undefined ? "" : ` items=${mismatch.itemsTotal}`),
		);
	}
	say(`Errors: ${summary.errors.length}`);
	for (const err of summary.errors) say(`  - ${err.receiptId}: ${err.message}`);
}

async function importK(): Promise<boolean> {
	const result = await importKReceipts();
	if (result === null) return true;
	say(`== K-ryhmä\nNew files imported: ${result.imported}`);
	const problem = kImportProblem(result);
	if (problem !== null) say(problem);
	return problem === null && result.parserMismatches.length === 0;
}

// First, since the S-group's sync ends the run when no account can be read.
async function syncLidl(accounts: Account[]): Promise<boolean> {
	let clean = true;
	const atLidl = accounts.filter(({ key }) => hasLidlLogin(key));
	for (const { account, outcome } of await syncLidlAccounts(atLidl)) {
		say(accounts.length > 1 ? `== Lidl, ${account.name}` : "== Lidl");
		if (!outcome.ok) {
			clean = false;
			say(`Failed: ${outcome.error}`);
			continue;
		}
		const { summary } = outcome;
		report(summary);
		if (!summary.historyComplete) say("Older receipts are left: run this again.");
		clean &&= summary.errors.length === 0 && summary.parserMismatches.length === 0;
	}
	return clean;
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const today = helsinkiTodayDate();
	const fallback = defaultSyncRange();
	const accounts = configuredAccounts();
	const rangeOf = (key: string) => resolveManualSyncRange(args, today, fallback, key);
	// Taken before the sync, which moves the day it starts from.
	const ranges = new Map(accounts.map(({ key }) => [key, rangeOf(key)]));

	for (const { startDate, endDate } of ranges.values()) {
		if (DATE_RE.test(startDate) && DATE_RE.test(endDate)) continue;
		process.stderr.write(
			"Usage: bun run scripts/sync-receipts.ts [--start YYYY-MM-DD] [--end YYYY-MM-DD]\n",
		);
		process.exit(1);
	}

	logger.info({ ranges: [...ranges] }, "Starting receipt sync");
	const kClean = await importK();
	let clean = (await syncLidl(accounts)) && kClean;
	const results = await syncAccounts({
		accounts,
		optionsFor(key) {
			const { startDate, endDate } = ranges.get(key) ?? rangeOf(key);
			return { startDate, endDate, today };
		},
	});

	for (const { account, outcome } of results) {
		if (accounts.length > 1) say(`\n== ${account.name}`);
		if (!outcome.ok) {
			clean = false;
			say(`Failed: ${outcome.error}`);
			continue;
		}
		const { summary } = outcome;
		const range = ranges.get(account.key);
		say(
			`Range: ${range?.startDate}..${range?.endDate}, ${range?.basis} (${summary.months.join(", ")})`,
		);
		report(summary);
		clean &&= summary.errors.length === 0 && summary.parserMismatches.length === 0;
	}

	closeDb();
	process.exit(clean ? 0 : 1);
}

await main();
