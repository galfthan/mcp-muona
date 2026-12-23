// Delivery and pickup times on offer at s-kaupat.fi. The shop shows them to
// anyone, so these calls carry no login. Looking only: a slot is never reserved.

import * as z from "zod/v4";
import { finnishDay, inFinnishTime } from "../date-range.ts";
import { logger } from "../logger.ts";
import { type Fetch, operationName, post, readData } from "./s-kaupat-api.ts";

export const POSTAL_CODE_SLOTS_QUERY = `query remoteHomeDeliverySlots($postalCode: String!, $startDate: String!, $endDate: String!) {
	homeDeliverySlotsForPostalCode(postalCode: $postalCode, endDate: $endDate, startDate: $startDate) {
		homeDeliverySlotsInStores {
			groupInfo { storeId storeName isForContractCustomers deliveryAreaIds }
			slots { id price closingTime deliveryTimeStart deliveryTimeEnd }
		}
	}
}`;

export const AREA_SLOTS_QUERY = `query GetDeliveryArea($id: ID!, $startDate: String, $endDate: String) {
	deliveryArea(id: $id) {
		areaId name deliveryMethod
		store { id name }
		deliverySlots(endDate: $endDate, startDate: $startDate) {
			deliveryTimes {
				slotId isClosed availability startDateTime endDateTime
				closingTimestamp modificationTimestamp price isFastTrack
			}
		}
	}
}`;

const MAX_PICKUP_POINTS = 10;
export const PICKUP_AREAS_QUERY = `query SearchPickupDeliveryAreas($storeId: ID) {
	searchPickupDeliveryAreas(storeId: $storeId, pageSize: ${MAX_PICKUP_POINTS}) {
		areas { areaId store { id } }
	}
}`;

const PostalCodeSchema = z.object({
	homeDeliverySlotsForPostalCode: z
		.object({
			homeDeliverySlotsInStores: z.array(
				z.object({
					groupInfo: z.object({
						storeId: z.string().nullish(),
						storeName: z.string().nullish(),
						isForContractCustomers: z.boolean().nullish(),
						deliveryAreaIds: z.array(z.string()),
					}),
					slots: z.array(
						z.object({
							id: z.string(),
							price: z.number().nullish(),
							closingTime: z.string().nullish(),
							deliveryTimeStart: z.string(),
							deliveryTimeEnd: z.string(),
						}),
					),
				}),
			),
		})
		.nullable(),
});

const AreaSchema = z.object({
	deliveryArea: z
		.object({
			areaId: z.string(),
			name: z.string().nullish(),
			deliveryMethod: z.string().nullish(),
			store: z.object({ id: z.string().nullish(), name: z.string().nullish() }).nullish(),
			deliverySlots: z
				.array(
					z.object({
						deliveryTimes: z
							.array(
								z.object({
									slotId: z.string(),
									isClosed: z.boolean().nullish(),
									availability: z.string().nullish(),
									startDateTime: z.string(),
									endDateTime: z.string(),
									closingTimestamp: z.string().nullish(),
									modificationTimestamp: z.string().nullish(),
									price: z.number().nullish(),
									isFastTrack: z.boolean().nullish(),
								}),
							)
							.nullish(),
					}),
				)
				.nullish(),
		})
		.nullable(),
});
type RawArea = NonNullable<z.infer<typeof AreaSchema>["deliveryArea"]>;

const PickupAreasSchema = z.object({
	searchPickupDeliveryAreas: z
		.object({
			areas: z.array(
				z.object({
					areaId: z.string(),
					store: z.object({ id: z.string().nullish() }).nullish(),
				}),
			),
		})
		.nullable(),
});

// A field S-kaupat does not give is undefined, and so left out of the answer.
export type DeliverySlot = {
	date: string;
	// Finnish time, HH:MM.
	from: string;
	to: string;
	price?: number;
	available: boolean;
	// The time for ordering is over.
	closed?: true;
	fast?: true;
	orderBy?: string;
	changeBy?: string;
};

export type SlotArea = {
	// Several when the shop shows them to a postal code as one.
	areaIds: string[];
	area?: string;
	storeId?: string;
	store?: string;
	method?: string;
	slots: DeliverySlot[];
};

export type Period = { startDate: string; endDate: string };

async function ask<S extends z.ZodType>(
	fetchFn: Fetch,
	document: string,
	variables: Record<string, unknown>,
	schema: S,
): Promise<z.infer<S>> {
	const op = operationName(document);
	const answer = await post(fetchFn, document, variables, null);
	logger.info({ op, status: answer.status }, "S-kaupat GraphQL call without a login");
	return readData(op, answer, schema);
}

const finnish = (timestamp: string | null | undefined): string | undefined =>
	timestamp ? inFinnishTime(timestamp) : undefined;

const when = (start: string, end: string) => ({
	date: finnishDay(start),
	from: inFinnishTime(start).slice(11, 16),
	to: inFinnishTime(end).slice(11, 16),
});

const inOrder = (slots: DeliverySlot[]): DeliverySlot[] =>
	slots.sort((a, b) => `${a.date} ${a.from} ${a.to}`.localeCompare(`${b.date} ${b.from} ${b.to}`));

const timesOf = (area: RawArea) =>
	(area.deliverySlots ?? []).flatMap(({ deliveryTimes }) => deliveryTimes ?? []);

function toSlotArea(area: RawArea): SlotArea {
	const slots = timesOf(area).map((time): DeliverySlot => {
		const closed = time.isClosed === true;
		return {
			...when(time.startDateTime, time.endDateTime),
			price: time.price ?? undefined,
			available: !closed && time.availability === "AVAILABLE",
			closed: closed || undefined,
			fast: time.isFastTrack === true || undefined,
			orderBy: finnish(time.closingTimestamp),
			changeBy: finnish(time.modificationTimestamp),
		};
	});
	return {
		areaIds: [area.areaId],
		area: area.name ?? undefined,
		storeId: area.store?.id ?? undefined,
		store: area.store?.name ?? undefined,
		method: area.deliveryMethod ?? undefined,
		slots: inOrder(slots),
	};
}

async function readArea(fetchFn: Fetch, id: string, period: Period): Promise<RawArea> {
	const { deliveryArea } = await ask(fetchFn, AREA_SLOTS_QUERY, { id, ...period }, AreaSchema);
	if (!deliveryArea) throw new Error("S-kaupat knows no such delivery area; check the areaId.");
	return deliveryArea;
}

export async function areaSlots(
	areaId: string,
	period: Period,
	fetchFn: Fetch = fetch,
): Promise<SlotArea[]> {
	return [toSlotArea(await readArea(fetchFn, areaId, period))];
}

// The postal code's answer has no deadline for changes; the areas it names do,
// for the same slot ids. Without an area's answer the deadline is left out.
async function changeDeadlines(
	fetchFn: Fetch,
	areaIds: string[],
	period: Period,
): Promise<Map<string, string>> {
	const areas = await Promise.allSettled(areaIds.map((id) => readArea(fetchFn, id, period)));
	const failed = areas.filter(({ status }) => status === "rejected").length;
	if (failed > 0) logger.warn({ failed }, "Some S-kaupat delivery areas could not be read");
	return new Map(
		areas
			.flatMap((area) => (area.status === "fulfilled" ? timesOf(area.value) : []))
			.flatMap(({ slotId, modificationTimestamp }) =>
				modificationTimestamp ? [[slotId, modificationTimestamp] as const] : [],
			),
	);
}

// Home delivery from every store that delivers there. Slots for contract
// customers (companies) are left out, since others cannot book them.
export async function homeDeliverySlots(
	postalCode: string,
	period: Period,
	fetchFn: Fetch = fetch,
): Promise<SlotArea[]> {
	const answer = await ask(
		fetchFn,
		POSTAL_CODE_SLOTS_QUERY,
		{ postalCode, ...period },
		PostalCodeSchema,
	);
	const groups = (answer.homeDeliverySlotsForPostalCode?.homeDeliverySlotsInStores ?? []).filter(
		({ groupInfo }) => groupInfo.isForContractCustomers !== true,
	);
	const areaIds = [...new Set(groups.flatMap(({ groupInfo }) => groupInfo.deliveryAreaIds))];
	const deadlines = await changeDeadlines(fetchFn, areaIds, period);
	return groups.map(({ groupInfo, slots }) => ({
		areaIds: groupInfo.deliveryAreaIds,
		storeId: groupInfo.storeId ?? undefined,
		store: groupInfo.storeName ?? undefined,
		method: "HOME_DELIVERY",
		slots: inOrder(
			slots.map((slot) => ({
				...when(slot.deliveryTimeStart, slot.deliveryTimeEnd),
				price: slot.price ?? undefined,
				// The shop lets a customer pick any slot of this answer.
				available: true,
				orderBy: finnish(slot.closingTime),
				changeBy: finnish(deadlines.get(slot.id)),
			})),
		),
	}));
}

// Every pickup point of the store. The search is by text too, so its answer is
// held to the store asked for.
export async function pickupSlots(
	storeId: string,
	period: Period,
	fetchFn: Fetch = fetch,
): Promise<SlotArea[]> {
	const answer = await ask(fetchFn, PICKUP_AREAS_QUERY, { storeId }, PickupAreasSchema);
	const areas = (answer.searchPickupDeliveryAreas?.areas ?? []).filter(
		({ store }) => store?.id === storeId,
	);
	const found = await Promise.all(areas.map(({ areaId }) => readArea(fetchFn, areaId, period)));
	return found.map(toSlotArea);
}
