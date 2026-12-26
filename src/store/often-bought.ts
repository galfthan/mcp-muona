// What is bought again and again, one row per product: a product's printed names in
// Finnish and Swedish, and in different chains, are put together by its EAN or, where
// none is known, by its readable name.

import type { ReceiptChain } from "../chain.ts";
import { categoryKey, type ProductCategory } from "./categories.ts";
import { type PeriodQuery, type PurchasedLine, readPurchases, weekOf } from "./purchased-items.ts";
import { type ReadableName, readReadableNames } from "./readable-names.ts";

export type NameLanguage = "fi" | "sv";

export type OftenBought = {
	name: string;
	printed: string[];
	chains: ReceiptChain[];
	category: ProductCategory | null;
	times: number;
	weeks: number;
	lastDate: string;
	ean: string | null;
	storeName: string | null;
};

type Group = { lines: PurchasedLine[]; known: ReadableName | undefined };

function identity(line: PurchasedLine, known: ReadableName | undefined): string {
	if (known?.ean) return `ean ${known.ean}`;
	if (known) return `name ${categoryKey(known.fi)}`;
	return `printed ${line.chain} ${categoryKey(line.name)}`;
}

export function readOftenBought(
	query: PeriodQuery & {
		minTimes: number;
		language: NameLanguage;
		leaveOut: ReadonlySet<ProductCategory>;
	},
): OftenBought[] {
	const names = readReadableNames();
	const groups = new Map<string, Group>();
	for (const line of readPurchases(query).lines) {
		// A returned product is no purchase of it.
		if (line.kind !== "product" || line.total < 0) continue;
		if (line.category !== null && query.leaveOut.has(line.category)) continue;
		const known = names.get(categoryKey(line.name));
		const key = identity(line, known);
		const group = groups.get(key);
		// The newest line's names stay.
		if (group) {
			group.lines.push(line);
			group.known = known;
		} else groups.set(key, { lines: [line], known });
	}
	return [...groups.values()]
		.flatMap((group) => toRow(group, query.language))
		.filter(({ times }) => times >= query.minTimes)
		.sort((a, b) => b.times - a.times || b.weeks - a.weeks || (a.name < b.name ? -1 : 1));
}

function toRow({ lines, known }: Group, language: NameLanguage): OftenBought[] {
	const last = lines.at(-1);
	if (!last) return [];
	return [
		{
			name: known?.[language] ?? last.name,
			printed: [...new Set(lines.map(({ name }) => name))],
			chains: [...new Set(lines.map(({ chain }) => chain))],
			category: last.category,
			times: new Set(lines.map(({ receiptId }) => receiptId)).size,
			weeks: new Set(lines.map(({ date }) => weekOf(date))).size,
			lastDate: last.date,
			ean: known?.ean ?? null,
			storeName: known?.storeName ?? null,
		},
	];
}
