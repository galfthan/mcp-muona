import { describe, expect, test } from "bun:test";
import * as z from "zod/v4";
import {
	AREA_SLOTS_QUERY,
	areaSlots,
	homeDeliverySlots,
	PICKUP_AREAS_QUERY,
	POSTAL_CODE_SLOTS_QUERY,
	pickupSlots,
} from "./s-kaupat-slots.ts";

const PERIOD = { startDate: "2026-07-20", endDate: "2026-07-21" };

const time = (slotId: string, overrides: Record<string, unknown> = {}) => ({
	slotId,
	isClosed: false,
	availability: "AVAILABLE",
	startDateTime: "2026-07-21T16:00:00.000+03:00",
	endDateTime: "2026-07-21T18:00:00.000+03:00",
	closingTimestamp: "2026-07-20T18:00:00Z",
	modificationTimestamp: "2026-07-20T17:00:00Z",
	price: 8.9,
	isFastTrack: false,
	...overrides,
});

const area = (areaId: string, times: unknown[], deliveryMethod = "PICKUP") => ({
	deliveryArea: {
		areaId,
		name: "Testinouto",
		deliveryMethod,
		store: { id: "1", name: "Prisma Testilä" },
		deliverySlots: [{ deliveryTimes: times }, { deliveryTimes: [] }],
	},
});

const BodySchema = z.object({
	operationName: z.string(),
	variables: z.object({ id: z.string().optional() }).loose(),
});

// Answers by operation, or by area id.
function shop(answers: Record<string, unknown>) {
	const sent: { op: string; variables: Record<string, unknown>; authorization: string | null }[] =
		[];
	const fetchFn = async (_url: string, init: RequestInit) => {
		const { operationName: op, variables } = BodySchema.parse(JSON.parse(String(init.body)));
		sent.push({ op, variables, authorization: new Headers(init.headers).get("authorization") });
		const data = answers[variables.id ?? op];
		return data === undefined ? new Response("x", { status: 502 }) : Response.json({ data });
	};
	return { sent, fetchFn };
}

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

test("the queries read slots and nothing personal, and reserve nothing", () => {
	for (const document of [POSTAL_CODE_SLOTS_QUERY, AREA_SLOTS_QUERY, PICKUP_AREAS_QUERY]) {
		expect(document).toStartWith("query ");
		expect(document).not.toMatch(/mutation|reserv|customer\b|address|orderId|accessToken/i);
	}
});

describe("areaSlots", () => {
	test("gives each slot's times, price and deadlines in Finnish time, without a login", async () => {
		const { sent, fetchFn } = shop({ a1: area("a1", [time("s1")]) });
		expect(plain(await areaSlots("a1", PERIOD, fetchFn))).toEqual([
			{
				areaIds: ["a1"],
				area: "Testinouto",
				storeId: "1",
				store: "Prisma Testilä",
				method: "PICKUP",
				slots: [
					{
						date: "2026-07-21",
						from: "16:00",
						to: "18:00",
						price: 8.9,
						available: true,
						orderBy: "2026-07-20T21:00:00+03:00",
						changeBy: "2026-07-20T20:00:00+03:00",
					},
				],
			},
		]);
		expect(sent).toEqual([
			{ op: "GetDeliveryArea", variables: { id: "a1", ...PERIOD }, authorization: null },
		]);
	});

	test("full and closed slots are not available, and missing fields are left out", async () => {
		const bare = { closingTimestamp: null, modificationTimestamp: null, price: null };
		const { fetchFn } = shop({
			a1: area("a1", [
				time("s1", { availability: "NOT_AVAILABLE", ...bare }),
				time("s2", { isClosed: true, ...bare }),
			]),
		});
		const [found] = await areaSlots("a1", PERIOD, fetchFn);
		const when = { date: "2026-07-21", from: "16:00", to: "18:00" };
		expect(plain(found?.slots)).toEqual([
			{ ...when, available: false },
			{ ...when, available: false, closed: true },
		]);
	});

	test("an area the shop does not know is an error", async () => {
		const { fetchFn } = shop({ a1: { deliveryArea: null } });
		await expect(areaSlots("a1", PERIOD, fetchFn)).rejects.toThrow("no such delivery area");
	});
});

describe("homeDeliverySlots", () => {
	const slot = (id: string, hour: string) => ({
		id,
		price: 9.9,
		closingTime: "2026-07-20T21:00:00.000+03:00",
		deliveryTimeStart: `2026-07-21T${hour}:00:00.000+03:00`,
		deliveryTimeEnd: `2026-07-21T20:00:00.000+03:00`,
	});
	const group = (deliveryAreaIds: string[], slots: unknown[], isForContractCustomers = false) => ({
		groupInfo: {
			storeId: "1",
			storeName: "Prisma Testilä",
			isForContractCustomers,
			deliveryAreaIds,
		},
		slots,
	});
	const answer = (...groups: unknown[]) => ({
		remoteHomeDeliverySlots: {
			homeDeliverySlotsForPostalCode: { homeDeliverySlotsInStores: groups },
		},
	});

	test("takes the deadline for changes from the areas, and leaves it out if one fails", async () => {
		const { fetchFn } = shop({
			...answer(group(["a1", "a2"], [slot("s2", "18"), slot("s1", "16")])),
			a1: area("a1", [time("s1")], "HOME_DELIVERY"),
		});
		const [found] = await homeDeliverySlots("99999", PERIOD, fetchFn);
		expect(found).toMatchObject({ store: "Prisma Testilä", method: "HOME_DELIVERY" });
		expect(found?.slots.map((s) => [s.from, s.available, s.changeBy])).toEqual([
			["16:00", true, "2026-07-20T20:00:00+03:00"],
			["18:00", true, undefined],
		]);
	});

	test("leaves out what only contract customers can book", async () => {
		const { sent, fetchFn } = shop(answer(group(["a1"], [slot("s1", "16")], true)));
		expect(await homeDeliverySlots("99999", PERIOD, fetchFn)).toEqual([]);
		expect(sent).toHaveLength(1);
	});
});

test("pickupSlots reads every pickup point of the store asked for", async () => {
	const { fetchFn } = shop({
		SearchPickupDeliveryAreas: {
			searchPickupDeliveryAreas: {
				areas: [
					{ areaId: "a1", store: { id: "1" } },
					{ areaId: "a2", store: { id: "1" } },
					{ areaId: "other", store: { id: "2" } },
				],
			},
		},
		a1: area("a1", [time("s1")]),
		a2: area("a2", []),
	});
	const found = await pickupSlots("1", PERIOD, fetchFn);
	expect(found.map((a) => [a.areaIds, a.slots.length])).toEqual([
		[["a1"], 1],
		[["a2"], 0],
	]);
});
