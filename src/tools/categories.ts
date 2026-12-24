import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { importKReceipts } from "../k-group/import.ts";
import {
	CATEGORIES,
	CATEGORY_IDS,
	CATEGORY_SOURCES,
	categoryKey,
	UNKNOWN_CATEGORY,
} from "../store/categories.ts";
import { categorise, listProductNames, unknownNames } from "../store/product-names.ts";
import { LOCAL_READ, LOCAL_WRITE } from "./annotations.ts";
import { ok, okCompact, run } from "./tool-result.ts";

const DEFAULT_LIMIT = 60;
const MAX_LIMIT = 500;

const CATEGORY_LIST = CATEGORIES.map(
	({ id, food, holds }) => `- ${id} (${food ? "food" : "not food"}): ${holds}`,
).join("\n");

export function registerCategoryTools(server: McpServer): void {
	server.registerTool(
		"get_uncategorised_products",
		{
			title: "Purchase history: products without a category",
			annotations: LOCAL_READ,
			description:
				"Product names of the local purchase history (no network) whose category is not known, " +
				"most often bought first: `chains` they are from and `times`, the purchases they are in. " +
				"get_purchased_items counts them as `unknown`, neither food nor not food. To categorise " +
				"them, call set_product_categories. Covers all accounts and chains. `total` is how many " +
				"there are, `products` at most `limit` of them; those categorised drop out, so call again " +
				"for the next.",
			inputSchema: z.object({
				limit: z
					.number()
					.int()
					.min(1)
					.max(MAX_LIMIT)
					.default(DEFAULT_LIMIT)
					.describe(`Most names to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})`),
			}),
		},
		async ({ limit }) =>
			run("Error listing uncategorised products", async () => {
				await importKReceipts();
				const names = listProductNames().filter(({ category }) => category === UNKNOWN_CATEGORY);
				return okCompact({
					total: names.length,
					products: names
						.slice(0, limit)
						.map(({ name, chains, times }) => ({ name, chains, times })),
				});
			}),
	);

	server.registerTool(
		"set_product_categories",
		{
			title: "Purchase history: set products' categories",
			annotations: { ...LOCAL_WRITE, idempotentHint: true },
			description:
				"Set or correct the category of products in the local purchase history, by the name on the " +
				"receipt as search_purchases, get_purchased_items or get_uncategorised_products gives it " +
				"(case does not matter). It holds for every purchase with that name, past and future, in " +
				"every chain and account. When the user means a product with several names, find them with " +
				"search_purchases and set each. Nothing is written if any name or category is wrong. " +
				'`source`: "user" when the user said or accepted the category, "model" when it is your own ' +
				"judgement; a model's never replaces a user's, and `keptUserChoices` names those left as " +
				`they were. When unsure what a product is, ask or leave it out.\nCategories:\n${CATEGORY_LIST}`,
			inputSchema: z.object({
				products: z
					.array(
						z.object({
							name: z.string().trim().min(1).describe("The product's name on the receipt"),
							category: z.enum(CATEGORY_IDS),
						}),
					)
					.min(1)
					.max(MAX_LIMIT),
				source: z.enum(CATEGORY_SOURCES).describe("Who decided: the user, or you (model)"),
			}),
		},
		async ({ products, source }) =>
			run("Error setting product categories", async () => {
				rejectContradictions(products);
				const missing = unknownNames(products.map(({ name }) => name));
				if (missing.length > 0) {
					throw new Error(
						`Nothing was written. No product is called ${missing.map((n) => `"${n}"`).join(", ")}: ` +
							"find the exact name with search_purchases.",
					);
				}
				return ok(categorise(products, source));
			}),
	);
}

function rejectContradictions(products: { name: string; category: string }[]): void {
	const seen = new Map<string, string>();
	for (const { name, category } of products) {
		const key = categoryKey(name);
		if ((seen.get(key) ?? category) !== category) {
			throw new Error(`Nothing was written. "${name}" has two categories: give it one.`);
		}
		seen.set(key, category);
	}
}
