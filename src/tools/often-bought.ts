import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { helsinkiTodayDate, shiftDate } from "../date-range.ts";
import { importKReceipts } from "../k-group/import.ts";
import { CATEGORY_IDS, CATEGORY_SOURCES, categoryKey } from "../store/categories.ts";
import { readOftenBought } from "../store/often-bought.ts";
import { unknownNames } from "../store/product-names.ts";
import { saveReadableNames } from "../store/readable-names.ts";
import { accountInput, findStoredAccount, ONLY_THIS_ACCOUNT } from "./accounts.ts";
import { LOCAL_READ, LOCAL_WRITE } from "./annotations.ts";
import { chainInput, ONLY_THIS_CHAIN } from "./chains.ts";
import { ok, okCompact, run } from "./tool-result.ts";

const MAX_NAMES = 100;

export function registerOftenBoughtTools(server: McpServer): void {
	server.registerTool(
		"get_often_bought",
		{
			title: "Purchase history: what is bought often",
			annotations: LOCAL_READ,
			description:
				"The products bought most often in the last `days` days, from the local purchase history " +
				"(no network or login), one row per product with a readable `name` in Finnish or Swedish. " +
				"A product's different printed names (Finnish, Swedish, another chain's) count together, " +
				"and `printed` lists them; a product nobody has named yet goes by its printed name. " +
				"`times` = purchases it was in, `weeks` = different weeks. Use it for what usually is on the " +
				"shopping list; for sums of money use get_purchased_items. `ean` and `storeName` are there " +
				"when the product is known for certain in the S-group's shops: give them with `name` to " +
				"add_shopping_list_items. If a name or product is wrong, set_product_names corrects it.",
			inputSchema: z.object({
				days: z.number().int().min(1).max(3650).default(60).describe("How far back (default 60)"),
				minTimes: z.number().int().min(1).default(3).describe("At least so many purchases"),
				// Any text, since a page passes on its own language.
				language: z.string().default("fi").describe('"sv" for Swedish names, else Finnish'),
				leaveOut: z.array(z.enum(CATEGORY_IDS)).default([]).describe("Categories to leave out"),
				limit: z.number().int().min(1).max(500).default(50),
				...accountInput(ONLY_THIS_ACCOUNT),
				...chainInput(ONLY_THIS_CHAIN),
			}),
		},
		async ({ days, minTimes, language, leaveOut, limit, account, chain }) =>
			run("Error reading what is bought often", async () => {
				const endDate = helsinkiTodayDate();
				const startDate = shiftDate(endDate, -days);
				const only = findStoredAccount(account);
				await importKReceipts();
				const products = readOftenBought({
					startDate,
					endDate,
					account: only,
					chain,
					minTimes,
					language: language === "sv" ? "sv" : "fi",
					leaveOut: new Set(leaveOut),
				});
				return okCompact({
					startDate,
					endDate,
					total: products.length,
					products: products.slice(0, limit),
				});
			}),
	);

	server.registerTool(
		"set_product_names",
		{
			title: "Purchase history: set products' names",
			annotations: { ...LOCAL_WRITE, idempotentHint: true },
			description:
				"Set or correct what get_often_bought calls a product, by the name on the receipt (one of " +
				"its `printed` ones; case does not matter). It holds for every purchase with that printed " +
				"name. Products with the same `ean`, or without one the same `fi`, count as one: to join " +
				"two, give both the same. Give `ean` and `storeName` only as search_shopping_list_products " +
				"returned them, and only when it certainly is that product; leaving them out removes them. " +
				'Nothing is written if any name is unknown. `source`: "user" when the user said or ' +
				"accepted it, \"model\" when it is your own judgement; a model's never replaces a user's, " +
				"and `keptUserChoices` names those left as they were.",
			inputSchema: z.object({
				products: z
					.array(
						z
							.object({
								name: z.string().trim().min(1).describe("The product's name on the receipt"),
								fi: z.string().trim().min(1).max(120).describe("Its name in Finnish"),
								sv: z.string().trim().min(1).max(120).describe("Its name in Swedish"),
								ean: z
									.string()
									.regex(/^\d{8,14}$/)
									.optional(),
								storeName: z.string().trim().min(1).optional().describe("The shop's Finnish name"),
							})
							.refine(
								({ ean, storeName }) => (ean === undefined) === (storeName === undefined),
								"Give ean and storeName together, or neither",
							),
					)
					.min(1)
					.max(MAX_NAMES),
				source: z.enum(CATEGORY_SOURCES).describe("Who decided: the user, or you (model)"),
			}),
		},
		async ({ products, source }) =>
			run("Error setting product names", async () => {
				const keys = products.map(({ name }) => categoryKey(name));
				if (new Set(keys).size < keys.length) {
					throw new Error("Nothing was written. A printed name is given twice: give each once.");
				}
				const missing = unknownNames(products.map(({ name }) => name));
				if (missing.length > 0) {
					throw new Error(
						`Nothing was written. No product is called ${missing.map((n) => `"${n}"`).join(", ")}: ` +
							"take the printed name from get_often_bought or search_purchases.",
					);
				}
				const kept = saveReadableNames(
					products.map((p) => ({ ...p, ean: p.ean ?? null, storeName: p.storeName ?? null })),
					source,
				);
				return ok({ saved: products.length - kept.length, keptUserChoices: kept });
			}),
	);
}
