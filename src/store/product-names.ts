// Every product name of the whole purchase history, for categorising them.

import type { ReceiptChain } from "../chain.ts";
import {
	type CategorySource,
	categoryKey,
	type NamedCategory,
	type ProductCategory,
	readCategories,
	saveCategories,
	UNKNOWN_CATEGORY,
} from "./categories.ts";
import { readPurchases } from "./purchased-items.ts";

export type ProductName = {
	name: string;
	chains: ReceiptChain[];
	// Purchases it is in.
	times: number;
	category: ProductCategory;
	// False when nothing is stored for it. One that was asked about can still be unknown.
	asked: boolean;
};

const WHOLE_HISTORY = { startDate: "1900-01-01", endDate: "2999-12-31" };

// Most often bought first, so that the first ones categorised count the most.
export function listProductNames(): ProductName[] {
	const categories = readCategories();
	const names = new Map<string, { name: string; chains: Set<ReceiptChain>; ids: Set<string> }>();
	for (const line of readPurchases(WHOLE_HISTORY).lines) {
		if (line.kind !== "product") continue;
		const key = categoryKey(line.name);
		const seen = names.get(key) ?? { name: line.name, chains: new Set(), ids: new Set() };
		seen.chains.add(line.chain);
		seen.ids.add(line.receiptId);
		names.set(key, seen);
	}
	return [...names]
		.map(([key, { name, chains, ids }]) => ({
			name,
			chains: [...chains],
			times: ids.size,
			category: categories.get(key) ?? UNKNOWN_CATEGORY,
			asked: categories.has(key),
		}))
		.sort((a, b) => b.times - a.times || (a.name < b.name ? -1 : 1));
}

export type CategoriesSaved = { saved: number; keptUserChoices: string[] };

export function unknownNames(names: string[]): string[] {
	const known = new Set(listProductNames().map(({ name }) => categoryKey(name)));
	return names.filter((name) => !known.has(categoryKey(name)));
}

export function categorise(entries: NamedCategory[], source: CategorySource): CategoriesSaved {
	const keptUserChoices = saveCategories(entries, source);
	return { saved: entries.length - keptUserChoices.length, keptUserChoices };
}
