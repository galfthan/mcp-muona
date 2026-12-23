import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import { findAccount } from "../accounts.ts";
import { newestOrderArea } from "../browser/s-kaupat-orders.ts";
import {
	areaSlots,
	homeDeliverySlots,
	type Period,
	pickupSlots,
	type SlotArea,
} from "../browser/s-kaupat-slots.ts";
import { helsinkiTodayDate, shiftDate } from "../date-range.ts";
import { accountInput } from "./accounts.ts";
import { READ } from "./annotations.ts";
import { cachedForAMinute } from "./minute-cache.ts";
import { okCompact, run } from "./tool-result.ts";

const DATE = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
	.refine((date) => shiftDate(date, 0) === date, "No such day in the calendar");

const DEFAULT_DAYS = 7;
// As far as the shop's own calendar goes.
const MAX_DAYS = 28;

export type SlotSource = {
	home(postalCode: string, period: Period): Promise<SlotArea[]>;
	pickup(storeId: string, period: Period): Promise<SlotArea[]>;
	area(areaId: string, period: Period): Promise<SlotArea[]>;
	newestOrderArea(account: string): Promise<string | null>;
};

const LIVE: SlotSource = {
	home: homeDeliverySlots,
	pickup: pickupSlots,
	area: areaSlots,
	newestOrderArea,
};

const KeySchema = z.object({
	postalCode: z.string().optional(),
	storeId: z.string().optional(),
	areaId: z.string().optional(),
	account: z.string(),
	startDate: z.string(),
	endDate: z.string(),
});
type Question = z.infer<typeof KeySchema>;

const ASK_FOR_POSTAL_CODE =
	"Ask the user for the postal code to deliver to and pass it as postalCode (or pass a storeId " +
	"from get_stores for pickup).";

async function areaOfNewestOrder(source: SlotSource, account: string): Promise<string> {
	let area: string | null;
	try {
		area = await source.newestOrderArea(account);
	} catch (err) {
		const why = err instanceof Error ? err.message : String(err);
		throw new Error(
			`No place was given, and the newest order's could not be read. ${ASK_FOR_POSTAL_CODE} (${why})`,
		);
	}
	if (area === null) {
		throw new Error(`No place was given, and no order tells one. ${ASK_FOR_POSTAL_CODE}`);
	}
	return area;
}

async function readSlots(source: SlotSource, question: Question): Promise<SlotArea[]> {
	const { postalCode, storeId, areaId, account, startDate, endDate } = question;
	const period = { startDate, endDate };
	const asked = [
		...(postalCode === undefined ? [] : [source.home(postalCode, period)]),
		...(storeId === undefined ? [] : [source.pickup(storeId, period)]),
		...(areaId === undefined ? [] : [source.area(areaId, period)]),
	];
	if (asked.length > 0) return (await Promise.all(asked)).flat();
	return source.area(await areaOfNewestOrder(source, account), period);
}

const reader = (source: SlotSource) =>
	cachedForAMinute((key) => readSlots(source, KeySchema.parse(JSON.parse(key))));

// One for the process: every MCP client session registers the tools anew.
const liveReader = reader(LIVE);

export function periodOf(
	startDate: string | undefined,
	endDate: string | undefined,
	today: string,
): Period {
	const start = startDate ?? today;
	const end = endDate ?? shiftDate(start, DEFAULT_DAYS - 1);
	if (start < today) throw new Error(`startDate ${start} is past: use ${today} or later.`);
	if (end < start) throw new Error(`endDate ${end} is before startDate ${start}: change them.`);
	if (end > shiftDate(start, MAX_DAYS - 1)) {
		throw new Error(`At most ${MAX_DAYS} days at a time: bring endDate closer to startDate.`);
	}
	return { startDate: start, endDate: end };
}

function byDay({ slots, ...area }: SlotArea) {
	const days = Map.groupBy(slots, ({ date }) => date);
	return {
		...area,
		availableSlots: slots.filter(({ available }) => available).length,
		days: [...days].map(([date, onDay]) => ({
			date,
			slots: onDay.map(({ date: _, ...slot }) => slot),
		})),
	};
}

export function registerDeliverySlotsTool(server: McpServer, source?: SlotSource): void {
	const read = source ? reader(source) : liveReader;
	server.registerTool(
		"get_delivery_slots",
		{
			title: "S-kaupat: delivery and pickup times",
			annotations: READ,
			description:
				"Delivery and pickup times on offer at s-kaupat.fi in the coming days. Only looks: it " +
				"reserves and orders nothing, which the user does at s-kaupat.fi or in its app. Needs no " +
				"login when a place is given.\n" +
				"Place: `postalCode` for home delivery from every store that delivers there, `storeId` " +
				"(from get_stores, chain s-kaupat) for that store's pickup points (at most 10), or `areaId` from an " +
				"earlier answer; several give all of them. Without any, the area of the user's newest " +
				"online order is used, which needs the login; if that fails, ask for the postal code.\n" +
				"`areas` has one entry per store and area with its `days` and their `slots`: `from`-`to` " +
				"in Finnish time, `price` of the delivery in euros, `available`, `orderBy` = last moment " +
				"to order, `changeBy` = last moment to change such an order. A field the shop does not " +
				"give is left out. The shop mostly lists only times that can still be booked, so a day " +
				"that is missing is full, too late or without deliveries: it does not say which. " +
				"Deliveries within the hour and times for contract customers are not included.\n" +
				"Get a day or two at a time when the user has a day in mind: a week can be over a " +
				"hundred slots. An answer is reused for a minute (`fetchedAt`), and a slot can go before " +
				"the user books it.",
			inputSchema: z.object({
				postalCode: z
					.string()
					.regex(/^\d{5}$/, "Five digits")
					.optional()
					.describe("Home delivery to this Finnish postal code"),
				storeId: z.string().min(1).optional().describe("Pickup from this S-kaupat store"),
				areaId: z.string().min(1).optional().describe("One delivery or pickup area"),
				startDate: DATE.optional().describe("First day, YYYY-MM-DD (default: today)"),
				endDate: DATE.optional().describe(
					`Last day, included (default: ${DEFAULT_DAYS} days in all, at most ${MAX_DAYS})`,
				),
				...accountInput("Whose newest order to take the area from when no place is given."),
			}),
		},
		async ({ postalCode, storeId, areaId, startDate, endDate, account }) =>
			run("Error reading S-kaupat delivery times", async () => {
				const period = periodOf(startDate, endDate, helsinkiTodayDate());
				const { key } = findAccount(account ?? MAIN_ACCOUNT);
				const question: Question = { postalCode, storeId, areaId, account: key, ...period };
				const { value, fetchedAt } = await read(JSON.stringify(question));
				const fromOrder = postalCode === undefined && storeId === undefined && areaId === undefined;
				return okCompact({
					...period,
					fetchedAt,
					...(fromOrder ? { place: "area of the newest online order" } : {}),
					areas: value.map(byDay),
					...(value.every(({ slots }) => slots.length === 0)
						? {
								note:
									"The shop offers no times here for these days. Try later days, or check the " +
									"postal code or store.",
							}
						: {}),
				});
			}),
	);
}
