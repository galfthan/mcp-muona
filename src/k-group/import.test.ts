import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { closeDb, getReceipt, getStats, listReceiptsMissingDetail } from "../store/receipts-db.ts";
import { closeSettingsDb } from "../store/settings.ts";
import { importKReceipts, kImportProblem } from "./import.ts";
import { PdftotextMissingError, pdfToText } from "./pdf-text.ts";
import { kReceiptText, priced } from "./test-fakes.ts";

let dir: string;
let folder: string;
let read: string[];

beforeEach(() => {
	dir = join(tmpdir(), `muona-k-import-test-${randomUUID()}`);
	folder = join(dir, "kuitit");
	mkdirSync(folder, { recursive: true });
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	process.env.MUONA_K_RECEIPTS_DIR = folder;
	read = [];
});

afterEach(() => {
	closeDb();
	closeSettingsDb();
	rmSync(dir, { recursive: true, force: true });
	delete process.env.MUONA_DB_PATH;
	delete process.env.MUONA_K_RECEIPTS_DIR;
});

// The fake files hold their text as it is.
const toText = async (path: string) => {
	read.push(path.slice(folder.length + 1));
	const text = readFileSync(path, "utf8");
	if (text === "broken") throw new Error("pdftotext could not read it");
	return text;
};

let clock = 1_790_000_000;
function put(file: string, text: string): string {
	const path = join(folder, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	clock += 10;
	utimesSync(path, clock, clock);
	return path;
}

const NAME = "Kuitti_K-Supermarket_Testilä_23.12.2026";
async function scan() {
	read = [];
	const result = await importKReceipts({ toText });
	if (!result) throw new Error("not set up");
	return result;
}

test("without a folder there is nothing to do", async () => {
	delete process.env.MUONA_K_RECEIPTS_DIR;
	expect(await importKReceipts({ toText })).toBeNull();
	process.env.MUONA_K_RECEIPTS_DIR = " ";
	expect(await importKReceipts({ toText })).toBeNull();
});

test("stores a new receipt as the main account's, once", async () => {
	put(`${NAME}123.pdf`, kReceiptText());
	put("Muu.pdf", kReceiptText({ number: "M1/1" }));
	expect(await scan()).toEqual({
		imported: 1,
		parserMismatches: [],
		unreadable: [],
		error: null,
	});
	expect(getReceipt("k-1234567-8-20261223-K003-M012345-6789")).toMatchObject({
		chain: "k-ryhma",
		account: "main",
		placeOfBusinessCode: "1234567-8",
		placeOfBusinessName: "K-Supermarket Testilä",
		totalAmount: 34.78,
		parserOk: true,
	});
	expect(listReceiptsMissingDetail()).toEqual([]);

	expect(await scan()).toMatchObject({ imported: 0 });
	expect(read).toEqual([]);

	// Shared again, under another name.
	put(`sub/${NAME}456.PDF`, kReceiptText());
	expect(await scan()).toMatchObject({ imported: 1 });
	expect(read).toHaveLength(1);
	expect(getStats()).toMatchObject({ receiptCount: 1, itemCount: 8 });
});

test("lines that do not add up are stored and marked", async () => {
	put(`${NAME}.pdf`, kReceiptText({ sums: [priced("YHTEENSÄ", "99,00")] }));
	expect(await scan()).toMatchObject({
		imported: 1,
		parserMismatches: [{ apiTotal: 99, parsedTotal: 38.2 }],
	});
	expect(getStats()).toMatchObject({ parserMismatchCount: 1, totalAmountSum: 99 });
});

test("what gives no receipt is told of, and read again only when it changes", async () => {
	put("Kuitti_K-1.pdf", "broken");
	put("Kuitti_K-2.pdf", "Hei");
	truncateSync(put("Kuitti_K-3.pdf", ""), 6 * 1024 * 1024);
	utimesSync(join(folder, "Kuitti_K-3.pdf"), clock, clock);
	const first = await scan();
	expect(first.unreadable.map(({ file }) => file)).toEqual([
		"Kuitti_K-1.pdf",
		"Kuitti_K-2.pdf",
		"Kuitti_K-3.pdf",
	]);
	expect(kImportProblem(first)).toContain("Kuitti_K-1.pdf and 2 more");
	expect(read).toEqual(["Kuitti_K-1.pdf", "Kuitti_K-2.pdf"]);
	expect(await scan()).toEqual(first);
	expect(read).toEqual([]);

	put("Kuitti_K-1.pdf", kReceiptText());
	rmSync(join(folder, "Kuitti_K-2.pdf"));
	rmSync(join(folder, "Kuitti_K-3.pdf"));
	const later = await scan();
	expect(later).toMatchObject({ imported: 1, unreadable: [] });
	expect(kImportProblem(later)).toBeNull();
});

test("a file still being written waits for the next scan", async () => {
	const path = put(`${NAME}.pdf`, "%PDF half");
	const now = Date.now() / 1000;
	utimesSync(path, now, now);
	expect(await scan()).toMatchObject({ imported: 0, unreadable: [] });
	put(`${NAME}.pdf`, kReceiptText());
	expect(await scan()).toMatchObject({ imported: 1 });
});

test("links, hidden folders and very deep ones are left alone", async () => {
	mkdirSync(join(dir, "outside"));
	writeFileSync(join(dir, "outside", "Kuitti_K-1.pdf"), kReceiptText());
	symlinkSync(join(dir, "outside"), join(folder, "linked"));
	symlinkSync(join(dir, "outside", "Kuitti_K-1.pdf"), join(folder, "Kuitti_K-2.pdf"));
	symlinkSync(folder, join(folder, "round"));
	put(".versions/Kuitti_K-3.pdf", kReceiptText());
	put("a/b/c/d/e/f/Kuitti_K-4.pdf", kReceiptText());
	expect(await scan()).toMatchObject({ imported: 0, unreadable: [] });
	expect(read).toEqual([]);
});

test("calls at the same time share one scan, and the folder stays as it was", async () => {
	put(`${NAME}.pdf`, kReceiptText());
	const [a, b] = await Promise.all([importKReceipts({ toText }), importKReceipts({ toText })]);
	expect(a).toBe(b);
	expect(read).toHaveLength(1);
	expect(readdirSync(folder)).toEqual([`${NAME}.pdf`]);
});

describe("when it cannot be done", () => {
	test("a missing folder is a problem, not a crash", async () => {
		rmSync(folder, { recursive: true });
		expect((await scan()).error).toContain("ENOENT");
	});

	test("a missing pdftotext says what to install, and nothing is given up", async () => {
		put(`${NAME}.pdf`, kReceiptText());
		const missing = await importKReceipts({
			toText: async () => {
				throw new PdftotextMissingError();
			},
		});
		expect(missing?.error).toContain("poppler-utils");
		expect(await scan()).toMatchObject({ imported: 1, error: null });
	});

	test("the real runner tells a missing program", async () => {
		const path = process.env.PATH;
		process.env.PATH = join(dir, "nothing-here");
		try {
			await expect(pdfToText("x.pdf")).rejects.toBeInstanceOf(PdftotextMissingError);
		} finally {
			process.env.PATH = path;
		}
	});
});
