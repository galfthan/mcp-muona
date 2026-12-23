// Lidl Plus coupons: read, and activated or deactivated one at a time.
//
// The two writes come from descriptions of Lidl's British site and have not
// been tried on the Finnish one.

import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import { inFinnishTime } from "../date-range.ts";
import { accountLogger } from "../logger.ts";
import { LidlError, LidlNoAnswerError } from "./errors.ts";
import type { LidlAnswer } from "./http.ts";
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

export type CouponChange = {
	// False: it was so already, and nothing was sent.
	changed: boolean;
	// As Lidl lists it afterwards; null when the list could not be read again.
	coupon: LidlCoupon | null;
};

const READ_AGAIN = "Read get_lidl_coupons to see whether it did before trying again.";

function checkAccepted({ status, body }: LidlAnswer): void {
	if (status >= 200 && status < 300) return;
	if (status === 412) {
		const reason = body.replace(/\s+/g, " ").trim().slice(0, 200) || "no reason given";
		throw new LidlError(`Lidl did not change the coupon: ${reason}`);
	}
	throw new LidlError(`Lidl did not accept the change (HTTP ${status}). ${READ_AGAIN}`);
}

export async function setLidlCoupon(
	id: string,
	activated: boolean,
	account = MAIN_ACCOUNT,
): Promise<CouponChange> {
	const logger = accountLogger(account);
	const before = (await fetchLidlCoupons(account)).find((coupon) => coupon.id === id);
	if (!before) {
		throw new LidlError(
			`No Lidl coupon has the id "${id}" now. Nothing was changed; take an id from ` +
				"get_lidl_coupons, since some coupons get a new one every day.",
		);
	}
	if (before.activated === activated) return { changed: false, coupon: before };

	logger.info({ couponId: id, activated }, "Changing a Lidl coupon");
	const path = `${PROMOTIONS}/promotions/${encodeURIComponent(id)}/activation`;
	try {
		checkAccepted(await lidlSession(account).write(activated ? "POST" : "DELETE", path, LANGUAGE));
	} catch (err) {
		if (!(err instanceof LidlNoAnswerError)) throw err;
		throw new LidlNoAnswerError(
			`${err.message} It is not known whether the coupon changed. ${READ_AGAIN}`,
		);
	}
	logger.info({ couponId: id, activated }, "Lidl accepted the coupon change");
	const after = await fetchLidlCoupons(account).catch((err: unknown) => {
		logger.warn({ err }, "Could not read the Lidl coupons after a change");
		return [];
	});
	return { changed: true, coupon: after.find((coupon) => coupon.id === id) ?? null };
}
