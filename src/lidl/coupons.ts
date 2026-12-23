// Lidl Plus coupons, only read. Activating one starts a 15-minute countdown to
// use it at the till, which only makes sense in the shop, from Lidl's own app.

import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import { inFinnishTime } from "../date-range.ts";
import { accountLogger } from "../logger.ts";
import { lidlSession } from "./session.ts";

const PROMOTIONS = "/prm/api/v1/FI";
const LANGUAGE = { language: "fi-FI" };

// Only the id and the state are needed; whatever else changes its form is left
// empty rather than hiding every coupon.
const text = z.string().nullish().catch(null);
const flag = z.boolean().nullish().catch(null);
const amount = z.union([z.number(), z.string()]).nullish().catch(null);

const PromotionSchema = z.object({
	id: z.union([z.string().min(1), z.number()]).transform(String),
	isActivated: z.boolean(),
	isProcessing: flag,
	isHappyHour: flag,
	isTest: flag,
	locked: flag,
	offer: text,
	title: text,
	description: text,
	startValidityDate: text,
	endValidityDate: text,
	storeText: text,
	price: z.object({ originalPrice: amount, promotionPrice: amount }).nullish().catch(null),
	special: z.object({ tag: text }).nullish().catch(null),
	image: z.object({ url: text }).nullish().catch(null),
});

const ListSchema = z.object({
	sections: z.array(z.object({ id: text, promotions: z.array(PromotionSchema) })),
});

export type LidlCoupon = {
	id: string;
	activated: boolean;
	// Lidl is still working on the last change.
	processing: boolean;
	// Cannot be activated now.
	locked: boolean;
	offer: string | null;
	title: string | null;
	description: string | null;
	validFrom: string | null;
	validTo: string | null;
	originalPrice: number | string | null;
	promotionPrice: number | string | null;
	section: string | null;
	stores: string | null;
	happyHour: boolean;
	tag: string | null;
	imageUrl: string | null;
};

function toCoupon(promotion: z.infer<typeof PromotionSchema>, section: string | null): LidlCoupon {
	const { startValidityDate: from, endValidityDate: to, price } = promotion;
	return {
		id: promotion.id,
		activated: promotion.isActivated,
		processing: promotion.isProcessing ?? false,
		locked: promotion.locked ?? false,
		offer: promotion.offer ?? null,
		title: promotion.title ?? null,
		description: promotion.description ?? null,
		validFrom: from ? inFinnishTime(from) : null,
		validTo: to ? inFinnishTime(to) : null,
		originalPrice: price?.originalPrice ?? null,
		promotionPrice: price?.promotionPrice ?? null,
		section,
		stores: promotion.storeText ?? null,
		happyHour: promotion.isHappyHour ?? false,
		tag: promotion.special?.tag ?? null,
		imageUrl: promotion.image?.url ?? null,
	};
}

export async function fetchLidlCoupons(account = MAIN_ACCOUNT): Promise<LidlCoupon[]> {
	const list = await lidlSession(account).getJson(
		`${PROMOTIONS}/promotionslist`,
		LANGUAGE,
		ListSchema,
	);
	// One coupon can be in several sections.
	const coupons = new Map<string, LidlCoupon>();
	for (const { id, promotions } of list.sections) {
		for (const promotion of promotions) {
			if (promotion.isTest || coupons.has(promotion.id)) continue;
			coupons.set(promotion.id, toCoupon(promotion, id ?? null));
		}
	}
	accountLogger(account).info({ count: coupons.size }, "Lidl coupons fetched");
	return [...coupons.values()];
}
