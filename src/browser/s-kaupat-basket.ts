// A link that offers a shopping list to the web store's basket. s-kaupat.fi has
// the page itself (/ostoskoriin/<list>, and /ostoskoriin/luo-linkki that makes
// such links): it shows the products and an "add all to basket" button. The
// basket lives in the visitor's own browser, so nothing is changed from here.

import { deflateRawSync } from "node:zlib";
import * as z from "zod/v4";
import { type Fetch, ORIGIN, post, readData } from "./s-kaupat-api.ts";

const PRODUCTS_PER_CALL = 50;

export const BASKET_PRODUCTS_QUERY = `query GetBasketProducts($storeId: ID!, $eans: [String!], $limit: Int) {
	store(id: $storeId) {
		products(eans: $eans, limit: $limit, fallbackToGlobal: true) {
			items { ean sokId name basicQuantityUnit }
		}
	}
}`;

const BasketProductSchema = z.object({
	ean: z.string(),
	sokId: z.string().min(1),
	name: z.string().nullish(),
	basicQuantityUnit: z.string().nullish(),
});
export type BasketProduct = z.infer<typeof BasketProductSchema>;

const ProductsSchema = z.object({
	store: z
		.object({
			products: z.object({ items: z.array(BasketProductSchema.nullable()).nullish() }).nullish(),
		})
		.nullish(),
});

export type ProductLookup = (storeId: string, eans: string[]) => Promise<BasketProduct[]>;

// The catalog answers without a login.
export function createBasketProducts(fetchFn: Fetch): ProductLookup {
	return async (storeId, eans) => {
		const found: BasketProduct[] = [];
		for (let i = 0; i < eans.length; i += PRODUCTS_PER_CALL) {
			const part = eans.slice(i, i + PRODUCTS_PER_CALL);
			const answer = await post(
				fetchFn,
				BASKET_PRODUCTS_QUERY,
				{ storeId, eans: part, limit: PRODUCTS_PER_CALL },
				null,
			);
			const { store } = readData("GetBasketProducts", answer, ProductsSchema);
			found.push(...(store?.products?.items ?? []).filter((item) => item !== null));
		}
		return found;
	};
}

export const basketProducts = createBasketProducts((url, init) => fetch(url, init));

export type BasketLine = { sokId: string; quantity: number; unit: string | null };

// As the site writes it: id=<sokId>_<quantity>_<unit> for each product, raw
// deflate, base64, percent-encoded. "_" is the separator, so one in an id is
// escaped too.
export function basketLink(lines: BasketLine[]): string {
	const query = new URLSearchParams();
	for (const { sokId, quantity, unit } of lines) {
		const id = encodeURIComponent(sokId).replaceAll("_", "%5f");
		const amount = Math.round(quantity * 1000) / 1000;
		query.append("id", unit ? `${id}_${amount}_${unit}` : `${id}_${amount}`);
	}
	const packed = deflateRawSync(Buffer.from(query.toString(), "utf8")).toString("base64");
	return `${ORIGIN}/ostoskoriin/${encodeURIComponent(packed)}`;
}
