// The purchase database's schema and its migrations. PRAGMA user_version says
// which migrations a file has had.

import type { Database } from "bun:sqlite";
import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import { S_GROUP_CHAIN } from "../chain.ts";
import { logger } from "../logger.ts";

export const SCHEMA_VERSION = 5;

const VersionSchema = z.object({ user_version: z.number() });
const ColumnsSchema = z.array(z.object({ name: z.string() }));

function schemaVersion(db: Database): number {
	return VersionSchema.parse(db.query("PRAGMA user_version").get()).user_version;
}

function hasColumn(db: Database, column: string): boolean {
	const columns = ColumnsSchema.parse(db.query("PRAGMA table_info(receipts)").all());
	return columns.some(({ name }) => name === column);
}

function createVersion1(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS receipts (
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
		CREATE TABLE IF NOT EXISTS receipt_items (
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
		CREATE INDEX IF NOT EXISTS idx_receipts_transaction_start ON receipts(transaction_start);
		CREATE INDEX IF NOT EXISTS idx_receipt_items_name ON receipt_items(name);
	`);
}

// Version 2: whose purchase each receipt is. The default describes every row an
// older version wrote, or writes after a downgrade. A Muona older than version 2
// stamps user_version = 1 on every file it opens, so the column can be there
// already.
function migrateToVersion2(db: Database): void {
	if (hasColumn(db, "account")) return;
	db.exec(`ALTER TABLE receipts ADD COLUMN account TEXT NOT NULL DEFAULT '${MAIN_ACCOUNT}';`);
}

// Version 3: which chain's shop each receipt is from. Before it there was only
// the S-group.
function migrateToVersion3(db: Database): void {
	if (hasColumn(db, "chain")) return;
	db.exec(`ALTER TABLE receipts ADD COLUMN chain TEXT NOT NULL DEFAULT '${S_GROUP_CHAIN}';`);
}

// Version 4: what goods each product name is, see categories.ts. `name` is its
// categoryKey, not always as printed.
function migrateToVersion4(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS product_categories (
			name TEXT PRIMARY KEY,
			category TEXT NOT NULL,
			source TEXT NOT NULL CHECK (source IN ('model', 'user')),
			updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
		);
	`);
}

// Version 5: what each product name means, see readable-names.ts. `name` is its categoryKey.
function migrateToVersion5(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS product_names (
			name TEXT PRIMARY KEY,
			fi TEXT NOT NULL,
			sv TEXT NOT NULL,
			ean TEXT,
			store_name TEXT,
			source TEXT NOT NULL CHECK (source IN ('model', 'user')),
			updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
			CHECK ((ean IS NULL) = (store_name IS NULL))
		);
	`);
}

// All or nothing: a failure leaves the file as it was, at its old version.
// IMMEDIATE takes the write lock before the version is read, so the server and
// a script opening the same file cannot both migrate it.
export function migrate(db: Database): void {
	const run = db.transaction(() => {
		const from = schemaVersion(db);
		if (from === SCHEMA_VERSION) return;
		if (from > SCHEMA_VERSION) {
			throw new Error(
				`The purchase database has schema version ${from}, but this Muona knows only ` +
					`${SCHEMA_VERSION}. Update Muona; the database was not touched.`,
			);
		}
		createVersion1(db);
		migrateToVersion2(db);
		migrateToVersion3(db);
		migrateToVersion4(db);
		migrateToVersion5(db);
		db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
		logger.info({ from, to: SCHEMA_VERSION }, "Purchase database schema migrated");
	});
	run.immediate();
}
