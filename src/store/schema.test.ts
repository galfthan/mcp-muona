import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";
import {
	closeDb,
	getReceipt,
	getStats,
	listReceiptsMissingDetail,
	searchItems,
} from "./receipts-db.ts";
import { migrate, SCHEMA_VERSION } from "./schema.ts";
import { closeSettingsDb, getSetting, setSetting } from "./settings.ts";

// The schema exactly as version 1 created it.
const VERSION_1 = `
	CREATE TABLE receipts (
		receipt_id TEXT PRIMARY KEY,
		place_of_business_code TEXT NOT NULL,
		place_of_business_name TEXT NOT NULL,
		transaction_start TEXT NOT NULL,
		total_amount REAL NOT NULL,
		raw_text TEXT,
		parsed_total REAL,
		parser_ok INTEGER,
		detail_fetched_at TEXT,
		created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
	);
	CREATE TABLE receipt_items (
		receipt_id TEXT NOT NULL REFERENCES receipts(receipt_id) ON DELETE CASCADE,
		line_no INTEGER NOT NULL,
		name TEXT NOT NULL,
		total REAL NOT NULL,
		quantity REAL,
		unit TEXT,
		unit_price REAL,
		discount REAL,
		notes TEXT,
		PRIMARY KEY (receipt_id, line_no)
	);
	CREATE INDEX idx_receipts_transaction_start ON receipts(transaction_start);
	CREATE INDEX idx_receipt_items_name ON receipt_items(name);
	PRAGMA user_version = 1;
`;
const ROWS = `
	INSERT INTO receipts VALUES
		('111111_1', '1', 'Prisma Testilä', '2026-07-20T10:00:00+03:00', 3.5, 'raw', 3.5, 1, '2026-07-20T08:00:00.000Z', '2026-07-20T08:00:00.000Z'),
		('111111_2', '1', 'Prisma Testilä', '2026-07-21T10:00:00+03:00', 7, NULL, NULL, NULL, NULL, '2026-07-21T08:00:00.000Z');
	INSERT INTO receipt_items VALUES ('111111_1', 0, 'TESTIMAITO', 3.5, 2, 'KPL', 1.75, NULL, '["HUOM"]');
`;

let path: string;

beforeEach(() => {
	path = join(tmpdir(), `muona-schema-test-${randomUUID()}.sqlite`);
	process.env.MUONA_DB_PATH = path;
});

afterEach(() => {
	closeDb();
	closeSettingsDb();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
	delete process.env.MUONA_DB_PATH;
});

function withFile<T>(fn: (db: Database) => T): T {
	const db = new Database(path, { create: true });
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

const version = (db: Database) =>
	z.object({ user_version: z.number() }).parse(db.query("PRAGMA user_version").get()).user_version;
const schemaOf = (db: Database) =>
	db.query("SELECT name, sql FROM sqlite_master ORDER BY name").all();

// What version 2 added to it.
const VERSION_2 = `${VERSION_1}
	ALTER TABLE receipts ADD COLUMN account TEXT NOT NULL DEFAULT 'main';
	PRAGMA user_version = 2;
`;

describe("migrate", () => {
	test("keeps a version 1 database's receipts, as the main account's", () => {
		withFile((db) => db.exec(VERSION_1 + ROWS));
		setSetting("autosync.config", "{}");

		expect(getReceipt("111111_1")).toEqual({
			receiptId: "111111_1",
			chain: "s-ryhma",
			account: "main",
			placeOfBusinessCode: "1",
			placeOfBusinessName: "Prisma Testilä",
			transactionStart: "2026-07-20T10:00:00+03:00",
			totalAmount: 3.5,
			rawText: "raw",
			parsedTotal: 3.5,
			parserOk: true,
			detailFetchedAt: "2026-07-20T08:00:00.000Z",
			createdAt: "2026-07-20T08:00:00.000Z",
			items: [
				{
					lineNo: 0,
					name: "TESTIMAITO",
					total: 3.5,
					quantity: 2,
					unit: "KPL",
					unitPrice: 1.75,
					discount: null,
					notes: ["HUOM"],
				},
			],
		});
		expect(getStats()).toMatchObject({ receiptCount: 2, itemCount: 1, totalAmountSum: 10.5 });
		expect(searchItems({ nameLike: "maito" })).toHaveLength(1);
		expect(listReceiptsMissingDetail()).toEqual(["111111_2"]);
		expect(getSetting("autosync.config")).toBe("{}");
		withFile((db) => {
			expect(version(db)).toBe(SCHEMA_VERSION);
			expect(db.query("SELECT DISTINCT account FROM receipts").all()).toEqual([
				{ account: "main" },
			]);
		});
	});

	test("keeps a version 2 database's receipts and accounts, as the S-group's", () => {
		withFile((db) =>
			db.exec(`${VERSION_2}
				INSERT INTO receipts (receipt_id, place_of_business_code, place_of_business_name, transaction_start, total_amount, account)
				VALUES ('111111_1', '1', 'Prisma Testilä', '2026-07-20T10:00:00+03:00', 3.5, 'main'),
					('222222_1', '1', 'Prisma Testilä', '2026-07-21T10:00:00+03:00', 7, 'second');`),
		);
		expect(getReceipt("111111_1")).toMatchObject({ account: "main", chain: "s-ryhma" });
		expect(getReceipt("222222_1")).toMatchObject({ account: "second", chain: "s-ryhma" });
		expect(getStats(undefined, "s-ryhma")).toMatchObject({ receiptCount: 2, totalAmountSum: 10.5 });
		expect(getStats(undefined, "lidl")).toMatchObject({ receiptCount: 0 });
		withFile((db) => expect(version(db)).toBe(SCHEMA_VERSION));
	});

	test("a new file and a migrated one end up with the same tables", () => {
		const fresh = new Database(":memory:");
		migrate(fresh);
		const names = (db: Database) =>
			["receipts", "receipt_items", "product_categories", "product_names"].map((t) =>
				db.query(`PRAGMA table_info(${t})`).all(),
			);
		for (const version of [VERSION_1, VERSION_2]) {
			const old = new Database(":memory:");
			old.exec(version);
			migrate(old);
			expect(names(old)).toEqual(names(fresh));
		}
	});

	test("running it again changes nothing", () => {
		withFile((db) => {
			db.exec(VERSION_1 + ROWS);
			migrate(db);
			const before = schemaOf(db);
			migrate(db);
			expect(schemaOf(db)).toEqual(before);
		});
	});

	test("a failure half way leaves the file at version 1 with its rows", () => {
		withFile((db) => {
			// The name of the last index is taken by a table; the first one, missing
			// too, is created and has to be gone again.
			db.exec(`${VERSION_1}${ROWS}
				DROP INDEX idx_receipts_transaction_start;
				DROP INDEX idx_receipt_items_name;
				CREATE TABLE idx_receipt_items_name (x);`);
			const before = schemaOf(db);
			expect(() => migrate(db)).toThrow();
			expect(version(db)).toBe(1);
			expect(schemaOf(db)).toEqual(before);
			expect(db.query("SELECT COUNT(*) AS n FROM receipts").get()).toEqual({ n: 2 });
		});
	});

	test("survives an older Muona having opened the file in between", () => {
		withFile((db) => {
			db.exec(VERSION_1 + ROWS);
			migrate(db);
			// What version 1's code does on every start, and one of its inserts.
			db.exec("PRAGMA user_version = 1;");
			db.exec(
				"INSERT INTO receipts (receipt_id, place_of_business_code, place_of_business_name, transaction_start, total_amount) VALUES ('111111_3', '1', 'X', '2026-07-22', 1);",
			);
			migrate(db);
			expect(version(db)).toBe(SCHEMA_VERSION);
			expect(db.query("SELECT account FROM receipts WHERE receipt_id = '111111_3'").get()).toEqual({
				account: "main",
			});
		});
	});

	test("refuses a database from a newer Muona without touching it", () => {
		withFile((db) => db.exec(`${VERSION_1}PRAGMA user_version = 99;`));
		expect(() => getStats()).toThrow("schema version 99");
		withFile((db) => expect(version(db)).toBe(99));
	});
});
