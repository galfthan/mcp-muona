// What kind of goods a product is, and whether that is food. Kept once per product
// name, apart from the receipts: a receipt that comes later with a known name has
// its category at once, and parsing the receipts again loses nothing.

import * as z from "zod/v4";
import { logger } from "../logger.ts";
import { getDb } from "./receipts-db.ts";

// `holds` is written for whoever categorises, a person or a model. An id is stored
// in the database: one that is renamed or removed leaves its products uncategorised.
export const CATEGORIES = [
	{
		id: "fruit_vegetables",
		food: true,
		holds: "fresh fruit, berries, vegetables, potatoes, mushrooms, herbs, salads in a bag",
	},
	{
		id: "meat_fish",
		food: true,
		holds:
			"meat, poultry, fish and shellfish, raw, smoked, marinated or frozen; cold cuts, sausages; " +
			"plant protein sold in their place (tofu, soy mince)",
	},
	{
		id: "dairy_eggs",
		food: true,
		holds:
			"milk, sour milk, yoghurt, quark, cream, cheese, butter, margarine, eggs, and the plant-based " +
			"ones sold in their place (oat drink, oat cream)",
	},
	{
		id: "bread",
		food: true,
		holds: "bread, rolls, crispbread, savoury and sweet pastries from the bakery, buns",
	},
	{
		id: "pantry",
		food: true,
		holds:
			"flour, sugar, cereals, porridge flakes, pasta, rice, legumes, tins, sauces, spices, oils, " +
			"jam, spreads, baking supplies, nuts sold for baking, baby food and infant formula",
	},
	{
		id: "frozen_ready_meals",
		food: true,
		holds:
			"ready meals fresh or frozen, pizzas, soups to heat, deli salads and sandwiches from a shop, " +
			"frozen vegetables, berries and chips",
	},
	{
		id: "snacks_sweets",
		food: true,
		holds:
			"sweets, chocolate, liquorice, biscuits, crisps, popcorn, snack nuts and bars, ice cream",
	},
	{
		id: "drinks",
		food: true,
		holds:
			"coffee, tea, cocoa, juice, soft drinks, energy drinks, mineral water, alcohol-free beer and wine",
	},
	{
		id: "eating_out",
		food: true,
		holds:
			"meals, coffees and snacks served in a restaurant, café or service station (lunch, buffet, " +
			"burger meal)",
	},
	{
		id: "alcohol",
		food: false,
		holds: "beer, cider, long drinks, wine and spirits with alcohol",
	},
	{
		id: "household",
		food: false,
		holds:
			"detergents, cleaning supplies, toilet and kitchen paper, bags, foil, baking paper, candles, " +
			"batteries, light bulbs",
	},
	{
		id: "personal_care",
		food: false,
		holds:
			"soap, shampoo, toothpaste, cosmetics, sanitary towels, plasters, medicines, vitamins and " +
			"food supplements",
	},
	{
		id: "baby_care",
		food: false,
		holds: "nappies, baby wipes, dummies, baby bottles; not baby food",
	},
	{ id: "pets", food: false, holds: "pet food, treats, cat litter, pet supplies" },
	{ id: "clothes", food: false, holds: "clothes, shoes, socks, tights, underwear, accessories" },
	{
		id: "home_leisure",
		food: false,
		holds:
			"kitchenware, textiles, furniture, electronics, tools, car supplies, garden, flowers and " +
			"plants, toys, books, magazines, stationery, cards, sports",
	},
	{
		id: "other",
		food: false,
		holds: "tobacco and nicotine, gift cards, lottery, postage, services, tickets",
	},
] as const;

export type CategoryId = (typeof CATEGORIES)[number]["id"];
export const CATEGORY_IDS = CATEGORIES.map(({ id }) => id);

// Not categorised, or whoever was asked could not tell. Counted as such, never as food.
export const UNKNOWN_CATEGORY = "unknown";
export type ProductCategory = CategoryId | typeof UNKNOWN_CATEGORY;

export const CATEGORY_SOURCES = ["model", "user"] as const;
export type CategorySource = (typeof CATEGORY_SOURCES)[number];

const FOOD_IDS: ReadonlySet<ProductCategory> = new Set(
	CATEGORIES.flatMap(({ id, food }) => (food ? [id] : [])),
);

// Null when it is not known.
export function isFood(category: ProductCategory): boolean | null {
	return category === UNKNOWN_CATEGORY ? null : FOOD_IDS.has(category);
}

// The receipts of one chain print a name in different cases and spacings over the years.
export function categoryKey(name: string): string {
	return name.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();
}

const StoredCategorySchema = z.enum([...CATEGORY_IDS, UNKNOWN_CATEGORY]);
const CategoryRowSchema = z.object({ name: z.string(), category: z.string() });

// By categoryKey. A name whose stored category this version does not have is left out.
export function readCategories(): Map<string, ProductCategory> {
	const found = new Map<string, ProductCategory>();
	for (const raw of getDb().query("SELECT name, category FROM product_categories").all()) {
		const row = CategoryRowSchema.parse(raw);
		const category = StoredCategorySchema.safeParse(row.category);
		if (category.success) found.set(row.name, category.data);
	}
	return found;
}

export type NamedCategory = { name: string; category: ProductCategory };

// All or nothing. Returns the names left as they were because a person had chosen
// their category, which a model's answer never replaces.
export function saveCategories(entries: NamedCategory[], source: CategorySource): string[] {
	const instance = getDb();
	const upsert = instance.query(
		`INSERT INTO product_categories (name, category, source) VALUES (?1, ?2, ?3)
		 ON CONFLICT(name) DO UPDATE SET
			category = excluded.category, source = excluded.source, updated_at = excluded.updated_at
		 WHERE excluded.source = 'user' OR product_categories.source <> 'user'`,
	);
	const save = instance.transaction(() =>
		entries.flatMap(({ name, category }) =>
			upsert.run(categoryKey(name), category, source).changes === 0 ? [name] : [],
		),
	);
	const kept = save.immediate();
	logger.info(
		{ source, saved: entries.length - kept.length, keptUserChoices: kept.length },
		"Product categories saved",
	);
	return kept;
}

// At random, for a person to read through what a model decided.
export function sampleModelCategories(count: number): { name: string; category: string }[] {
	return getDb()
		.query(
			`SELECT name, category FROM product_categories WHERE source = 'model'
			 ORDER BY RANDOM() LIMIT ?`,
		)
		.all(count)
		.map((row) => CategoryRowSchema.parse(row));
}
