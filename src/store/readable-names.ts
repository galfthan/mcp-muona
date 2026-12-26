// What a product is called, in Finnish and in Swedish, instead of the receipt's cut
// short capitals, and which product of the S-group's web shop it is when that is
// certain. Kept once per printed name, like the categories.

import * as z from "zod/v4";
import { shiftDate } from "../date-range.ts";
import { logger } from "../logger.ts";
import { type CategorySource, categoryKey } from "./categories.ts";
import { readPurchases, totalsPerProduct } from "./purchased-items.ts";
import { getDb } from "./receipts-db.ts";

export type ReadableName = {
	fi: string;
	sv: string;
	// Both or neither: the shop's own Finnish name is what its search finds the EAN by.
	ean: string | null;
	storeName: string | null;
};

export type NamedProduct = ReadableName & { name: string };

const RowSchema = z.object({
	name: z.string(),
	fi: z.string(),
	sv: z.string(),
	ean: z.string().nullable(),
	store_name: z.string().nullable(),
});

const COLUMNS = "name, fi, sv, ean, store_name";

const toProduct = (raw: unknown): NamedProduct => {
	const { store_name: storeName, ...row } = RowSchema.parse(raw);
	return { ...row, storeName };
};

// By categoryKey.
export function readReadableNames(): Map<string, ReadableName> {
	const rows = getDb().query(`SELECT ${COLUMNS} FROM product_names`).all().map(toProduct);
	return new Map(rows.map(({ name, ...rest }) => [name, rest]));
}

// All or nothing. Returns the names left as they were because a person had chosen
// them, which a model's answer never replaces.
export function saveReadableNames(entries: NamedProduct[], source: CategorySource): string[] {
	const instance = getDb();
	const upsert = instance.query(
		`INSERT INTO product_names (${COLUMNS}, source) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
		 ON CONFLICT(name) DO UPDATE SET
			fi = excluded.fi, sv = excluded.sv, ean = excluded.ean, store_name = excluded.store_name,
			source = excluded.source, updated_at = excluded.updated_at
		 WHERE excluded.source = 'user' OR product_names.source <> 'user'`,
	);
	const save = instance.transaction(() =>
		entries.flatMap(({ name, fi, sv, ean, storeName }) =>
			upsert.run(categoryKey(name), fi, sv, ean, storeName, source).changes === 0 ? [name] : [],
		),
	);
	const kept = save.immediate();
	logger.info(
		{ source, saved: entries.length - kept.length, keptUserChoices: kept.length },
		"Product names saved",
	);
	return kept;
}

export type UnnamedProduct = {
	name: string;
	chain: string;
	times: number;
	// What one piece or one kilogram has cost, when it was always sold by the same unit.
	price: number | null;
	unit: string | null;
};

const DAYS = 365;
const MIN_TIMES = 3;

// The products worth a name: bought a few times in the last year. Most often bought first.
export function listUnnamedProducts(today: string): UnnamedProduct[] {
	const named = readReadableNames();
	const { lines } = readPurchases({ startDate: shiftDate(today, -DAYS), endDate: today });
	const seen = new Set<string>();
	return totalsPerProduct(lines).flatMap((product) => {
		const key = categoryKey(product.name);
		if (product.times < MIN_TIMES || named.has(key) || seen.has(key)) return [];
		seen.add(key);
		const [only, ...others] = Object.entries(product.quantities);
		const known = only !== undefined && others.length === 0 && only[1] > 0;
		return [
			{
				name: product.name,
				chain: product.chain,
				times: product.times,
				price: known ? Math.round((product.total / only[1]) * 100) / 100 : null,
				unit: known ? only[0] : null,
			},
		];
	});
}

// At random, for a person to read through what a model decided.
export function sampleModelNames(count: number): NamedProduct[] {
	return getDb()
		.query(`SELECT ${COLUMNS} FROM product_names WHERE source = 'model' ORDER BY RANDOM() LIMIT ?`)
		.all(count)
		.map(toProduct);
}
