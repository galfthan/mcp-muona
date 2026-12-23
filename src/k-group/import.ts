// Brings K-ryhmä's receipts from a folder of PDF files into the purchase history.
// The K-Ruoka app shares a receipt as a PDF; how the files get into the folder is
// the user's business. Muona only reads it, and never logs in to K-ryhmä.

import type { Dirent, Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import { K_GROUP_CHAIN } from "../chain.ts";
import { logger } from "../logger.ts";
import { getReceipt, saveReceiptDetail, upsertReceiptSummary } from "../store/receipts-db.ts";
import { getSetting, setSetting } from "../store/settings.ts";
import type { SyncSummary } from "../store/sync.ts";
import { type PdfToText, PdftotextMissingError, pdfToText } from "./pdf-text.ts";
import { K_PARSER_VERSION, parseKReceipt } from "./receipt-text.ts";

const RECEIPT_FILE = /^kuitti_k.*\.pdf$/i;
const MAX_DEPTH = 5;
const MAX_ENTRIES = 20_000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
// A file this fresh may still be on its way into the folder.
const SETTLE_MS = 2000;

const FILES_SETTING_KEY = "k-ryhma.files";

// What became of each file, by its path in the folder. `problem` is null for a
// receipt that was stored.
const FilesSchema = z.record(
	z.string(),
	z.object({ stamp: z.string(), problem: z.string().nullable() }),
);
type Files = z.infer<typeof FilesSchema>;

export type KImport = {
	imported: number;
	parserMismatches: SyncSummary["parserMismatches"];
	// Files named like receipts that gave none, from this and earlier scans.
	unreadable: { file: string; error: string }[];
	// Why the folder could not be gone through, if it could not.
	error: string | null;
};

export function kReceiptsDir(): string | null {
	const dir = process.env.MUONA_K_RECEIPTS_DIR?.trim();
	return dir ? resolve(dir) : null;
}

// What to tell of a scan beside the receipts there are; null when all is well.
export function kImportProblem({ error, unreadable }: KImport): string | null {
	if (error !== null) return error;
	const [first] = unreadable;
	if (!first) return null;
	const others = unreadable.length > 1 ? ` and ${unreadable.length - 1} more` : "";
	return `Not read as a K-ryhmä receipt: ${first.file}${others} (${first.error}).`;
}

type Found = { file: string; path: string; stats: Stats };

// Links are not followed: one could lead out of the folder, or round and round.
// Hidden folders are a sync program's own.
async function findFiles(root: string): Promise<Found[]> {
	const found: Found[] = [];
	const folders = [{ relative: "", depth: 0 }];
	let seen = 0;
	for (let next = folders.shift(); next; next = folders.shift()) {
		const { relative, depth } = next;
		let entries: Dirent[];
		try {
			entries = await readdir(join(root, relative), { withFileTypes: true });
		} catch (err) {
			// A folder inside it may have just been removed.
			if (depth > 0) continue;
			throw err;
		}
		seen += entries.length;
		if (seen > MAX_ENTRIES) {
			throw new Error("it holds too many files; give a folder for the receipts only");
		}
		for (const entry of entries) {
			const file = join(relative, entry.name);
			if (entry.isDirectory()) {
				if (depth < MAX_DEPTH && !entry.name.startsWith(".")) {
					folders.push({ relative: file, depth: depth + 1 });
				}
			} else if (entry.isFile() && RECEIPT_FILE.test(entry.name)) {
				const path = join(root, file);
				const stats = await lstat(path).catch(() => null);
				if (stats?.isFile()) found.push({ file, path, stats });
			}
		}
	}
	return found.sort((a, b) => (a.file < b.file ? -1 : 1));
}

function rememberedFiles(): Files {
	try {
		return FilesSchema.parse(JSON.parse(getSetting(FILES_SETTING_KEY) ?? "{}"));
	} catch {
		return {};
	}
}

// Null when it was stored, else why it was not.
async function importFile(
	{ path, stats }: Found,
	toText: PdfToText,
	result: KImport,
): Promise<string | null> {
	if (stats.size > MAX_FILE_BYTES) return "the file is larger than 5 MB";
	let text: string;
	try {
		text = await toText(path);
	} catch (err) {
		if (err instanceof PdftotextMissingError) throw err;
		return err instanceof Error ? err.message : String(err);
	}
	const receipt = parseKReceipt(text);
	if (receipt === null) return "no purchase was found in it";

	const { receiptId, parsed, totalAmount } = receipt;
	const summary = {
		receiptId,
		placeOfBusinessCode: receipt.businessId,
		placeOfBusinessName: receipt.store,
		transactionStart: receipt.transactionStart,
		totalAmount,
	};
	upsertReceiptSummary(summary, MAIN_ACCOUNT, K_GROUP_CHAIN);
	saveReceiptDetail(receiptId, receipt.rawText, parsed);
	result.imported += 1;
	if (!getReceipt(receiptId)?.parserOk) {
		result.parserMismatches.push({ receiptId, apiTotal: totalAmount, parsedTotal: parsed.total });
	}
	logger.info({ receiptId, items: parsed.items.length }, "K-ryhmä receipt imported");
	return null;
}

export type KImportDeps = { toText?: PdfToText; now?: () => number };

async function scan(root: string, { toText = pdfToText, now = Date.now }: KImportDeps) {
	const result: KImport = { imported: 0, parserMismatches: [], unreadable: [], error: null };
	const before = rememberedFiles();
	const files: Files = {};
	let complete = false;
	try {
		for (const found of await findFiles(root)) {
			const { file, stats } = found;
			const stamp = `${stats.size}:${stats.mtimeMs}`;
			const known = before[file];
			// A better parser may read what an older one could not.
			const unread = `${stamp}:v${K_PARSER_VERSION}`;
			if (known && known.stamp === (known.problem === null ? stamp : unread)) {
				files[file] = known;
			} else if (Math.abs(now() - stats.mtimeMs) >= SETTLE_MS) {
				const problem = await importFile(found, toText, result);
				files[file] = { stamp: problem === null ? stamp : unread, problem };
				if (problem !== null) logger.warn({ file, problem }, "K-ryhmä receipt file not read");
			}
		}
		complete = true;
	} finally {
		// A scan cut short has not seen every file, so the others are not forgotten.
		const after = complete ? files : { ...before, ...files };
		if (JSON.stringify(after) !== JSON.stringify(before)) {
			setSetting(FILES_SETTING_KEY, JSON.stringify(after));
		}
	}
	result.unreadable = Object.entries(files).flatMap(([file, { problem }]) =>
		problem === null ? [] : [{ file, error: problem }],
	);
	return result;
}

function describeFailure(root: string, err: unknown): string {
	if (err instanceof PdftotextMissingError) return err.message;
	const code = z.object({ code: z.string() }).safeParse(err);
	const why = code.success ? code.data.code : err instanceof Error ? err.message : String(err);
	return `Could not go through the folder of K-ryhmä's receipts, ${root}: ${why}.`;
}

let running: Promise<KImport> | null = null;

// Stores the receipts that have come into the folder since the last time. Never
// throws, so that no tool fails on it; null when no folder is set. Calls at the
// same time share one scan.
export function importKReceipts(deps: KImportDeps = {}): Promise<KImport | null> {
	const root = kReceiptsDir();
	if (root === null) return Promise.resolve(null);
	running ??= scan(root, deps)
		.catch((err: unknown): KImport => {
			logger.warn({ err }, "Importing K-ryhmä's receipts failed");
			const error = describeFailure(root, err);
			return { imported: 0, parserMismatches: [], unreadable: [], error };
		})
		.finally(() => {
			running = null;
		});
	return running;
}
