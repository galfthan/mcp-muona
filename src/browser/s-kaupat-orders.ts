// Open online orders from s-kaupat.fi: placed, but neither delivered nor
// cancelled. A delivered order is a receipt in S-Etukortti, so nothing here is
// stored or added to the purchases. Reads only, and only the fields shown: the
// API would also give the customer, addresses, payment card and tracking.

import * as z from "zod/v4";
import { finnishDay, helsinkiDateOf, inFinnishTime } from "../date-range.ts";
import { accountLogger } from "../logger.ts";
import { type SKaupatSession, sKaupatSession } from "./s-kaupat-session.ts";

export const ORDER_HISTORY_QUERY = `query GetOrderHistory($domain: Domain, $dataSources: [UserOrderDataSource!]) {
	userOrders(domain: $domain, dataSources: $dataSources) {
		id createdAt storeName deliveryDate deliveryTime deliveryMethod
		deliveryStatus orderStatus orderNumber totalCost
		isModifiable deliverySlotModificationTimestamp
	}
}`;
const ORDER_HISTORY_VARIABLES = { domain: "S_KAUPAT", dataSources: ["S_KAUPAT"] };

export const ORDER_QUERY = `query GetOrderById($id: ID!) {
	order(id: $id) {
		orderStatus deliveryStatus modifiedAt isModifiable
		cartItems { ean name itemCount price priceUnit productType }
		summary {
			smallOrderFee { title amount { formatted } }
			serviceFees { title amount { formatted } }
			discounts { title amount { formatted } }
			total { title amount { formatted } }
			disclaimer
		}
	}
}`;

const HistorySchema = z.object({
	userOrders: z.array(
		z.object({
			id: z.string().min(1),
			createdAt: z.string().nullish(),
			storeName: z.string().nullish(),
			deliveryDate: z.string().nullish(),
			deliveryTime: z.string().nullish(),
			deliveryMethod: z.string().nullish(),
			deliveryStatus: z.string().nullish(),
			orderStatus: z.string().nullish(),
			// A string in the list, a number on a single order.
			orderNumber: z.union([z.string(), z.number()]).nullish(),
			totalCost: z.number().nullish(),
			isModifiable: z.boolean().nullish(),
			deliverySlotModificationTimestamp: z.string().nullish(),
		}),
	),
});
type ListedOrder = z.infer<typeof HistorySchema>["userOrders"][number];

const SummaryRowSchema = z.object({
	title: z.string().nullish(),
	amount: z.object({ formatted: z.string() }).nullish(),
});
type SummaryRow = z.infer<typeof SummaryRowSchema>;

const OrderSchema = z.object({
	order: z
		.object({
			orderStatus: z.string().nullish(),
			deliveryStatus: z.string().nullish(),
			modifiedAt: z.string().nullish(),
			isModifiable: z.boolean().nullish(),
			cartItems: z.array(
				z.object({
					ean: z.string().nullish(),
					name: z.string().nullish(),
					// A string, with a fraction for goods sold by weight.
					itemCount: z.union([z.string(), z.number()]),
					price: z.number().nullish(),
					priceUnit: z.string().nullish(),
					productType: z.string().nullish(),
				}),
			),
			summary: z
				.object({
					smallOrderFee: SummaryRowSchema.nullish(),
					serviceFees: z.array(SummaryRowSchema).nullish(),
					discounts: z.array(SummaryRowSchema).nullish(),
					total: SummaryRowSchema.nullish(),
					disclaimer: z.array(z.string()).nullish(),
				})
				.nullish(),
		})
		.nullable(),
});
type RawOrder = NonNullable<z.infer<typeof OrderSchema>["order"]>;

export type OrderLine = {
	name: string;
	ean: string | null;
	quantity: number;
	unit: string | null;
	unitPrice: number | null;
	total: number | null;
};
export type OrderCharge = { name: string; total: number | null };

export type OrderContents = {
	lines: OrderLine[];
	fees: OrderCharge[];
	// Negative amounts. Those the line prices already contain are apart, so that
	// lines, fees and discounts add up to the total.
	discounts: OrderCharge[];
	discountsInPrices: OrderCharge[];
	// Set when they still do not add up: total minus their sum.
	unexplained?: number;
	priceNotes: string[];
};

export type OpenOrder = {
	orderNumber: string | null;
	store: string | null;
	orderedAt: string | null;
	modifiedAt: string | null;
	delivery: {
		date: string | null;
		// Finnish time, HH:MM.
		from: string | null;
		to: string | null;
		// As the shop words it, when it is not a plain window.
		timeText?: string;
		method: string | null;
	};
	orderStatus: string | null;
	deliveryStatus: string | null;
	canStillChange: boolean | null;
	changeDeadline: string | null;
	total: number | null;
	// Null when the order was listed but its contents could not be read.
	contents: OrderContents | null;
	contentsError?: string;
};

type Schedule = Pick<ListedOrder, "deliveryDate" | "deliveryTime">;
type Statuses = Pick<ListedOrder, "orderStatus" | "deliveryStatus">;

const WINDOW = /^\s*(\d{1,2})(?:[:.](\d{2}))?\s*[-\u2013]\s*(\d{1,2})(?:[:.](\d{2}))?\s*$/;

// "16-18" or "16:30-18:00".
export function deliveryWindow(text: string): { from: string; to: string } | null {
	const [, fromHour, fromMinute = "00", toHour, toMinute = "00"] = WINDOW.exec(text) ?? [];
	if (fromHour === undefined || toHour === undefined) return null;
	return {
		from: `${fromHour.padStart(2, "0")}:${fromMinute}`,
		to: `${toHour.padStart(2, "0")}:${toMinute}`,
	};
}

const HELSINKI_CLOCK = new Intl.DateTimeFormat("en-GB", {
	timeZone: "Europe/Helsinki",
	hour: "2-digit",
	minute: "2-digit",
});

// The shop's own list counts an order as past when it is cancelled or its
// delivery day is over, whatever the status says. DONE alone is not enough: the
// shop tells "you already have these products" only for a DONE order that is
// also past, so one whose delivery has not begun yet is still on its way.
// Unknown statuses count as open.
export function isOpen(order: Statuses & Schedule, now: Date): boolean {
	if (order.orderStatus === "CANCELLED") return false;
	if (order.deliveryStatus === "DELIVERY_COMPLETED") return false;
	const today = helsinkiDateOf(now);
	const day = order.deliveryDate ? finnishDay(order.deliveryDate) : null;
	if (day !== null && day < today) return false;
	if (order.orderStatus !== "DONE") return true;
	if (day === null) return false;
	if (day > today) return true;
	const window = deliveryWindow(order.deliveryTime ?? "");
	return window !== null && HELSINKI_CLOCK.format(now) < window.from;
}

// "1 234,56 €", with any kind of space or minus sign.
export function parseEuros(formatted: string): number | null {
	const text = formatted.replace(/[\s€]/g, "").replace("\u2212", "-").replace(",", ".");
	return /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : null;
}

const cents = (euros: number): number => Math.round(euros * 100) / 100;

const sum = (charges: OrderCharge[]): number =>
	charges.reduce((acc, { total }) => acc + (total ?? 0), 0);

const amountOf = (row: SummaryRow | null | undefined): number | null =>
	row?.amount ? parseEuros(row.amount.formatted) : null;

function charges(rows: SummaryRow[], fallbackName: string): OrderCharge[] {
	return rows.flatMap((row) => {
		const total = amountOf(row);
		return total === null || total === 0 ? [] : [{ name: row.title || fallbackName, total }];
	});
}

// Everything but PRODUCT (delivery, packaging, service fee) is a charge on the
// order as a whole.
const FEE_TYPES = new Set(["DELIVERY_PRODUCT", "PACKAGING_PRODUCT", "SERVICE_FEE"]);

export function orderTotal(raw: RawOrder): number | null {
	return amountOf(raw.summary?.total);
}

export function toContents(raw: RawOrder): OrderContents {
	const lines: OrderLine[] = [];
	const fees: OrderCharge[] = [];
	let exact = 0;
	for (const item of raw.cartItems) {
		const quantity = Number(String(item.itemCount).replace(",", "."));
		if (!Number.isFinite(quantity)) throw new Error("an order line has no readable quantity");
		const price = item.price ?? null;
		exact += (price ?? 0) * quantity;
		const total = price === null ? null : cents(price * quantity);
		const name = item.name ?? "";
		if (FEE_TYPES.has(item.productType ?? "")) {
			fees.push({ name, total });
		} else {
			const unit = item.priceUnit ?? null;
			lines.push({ name, ean: item.ean ?? null, quantity, unit, unitPrice: price, total });
		}
	}

	const { summary } = raw;
	const discounts = charges(summary?.discounts ?? [], "Alennus").map(({ name, total }) => ({
		name,
		total: total === null ? null : -Math.abs(total),
	}));
	const priceNotes = summary?.disclaimer ?? [];
	const total = orderTotal(raw);
	if (total === null) {
		return { lines, fees, discounts, discountsInPrices: [], priceNotes };
	}

	// Fees have been seen as cart items as well as in the summary, and discounts
	// both in the line prices and not. So the summary's rows count only when
	// exactly they explain the total; otherwise the difference is shown.
	// Rounded once over the exact lines, like the service's total: rounding each
	// weighed line first can be a few cents off.
	const smallOrderFee = charges(summary?.smallOrderFee ? [summary.smallOrderFee] : [], "Maksu");
	const serviceFees = charges(summary?.serviceFees ?? [], "Maksu");
	for (const separate of [[], discounts]) {
		for (const extra of [[], smallOrderFee, serviceFees, [...smallOrderFee, ...serviceFees]]) {
			if (cents(exact + sum(separate) + sum(extra)) !== cents(total)) continue;
			return {
				lines,
				fees: [...fees, ...extra],
				discounts: separate,
				discountsInPrices: separate.length > 0 ? [] : discounts,
				priceNotes,
			};
		}
	}
	const unexplained = cents(total - exact - sum(discounts));
	return { lines, fees, discounts, discountsInPrices: [], unexplained, priceNotes };
}

const finnish = (timestamp: string | null | undefined): string | null =>
	timestamp ? inFinnishTime(timestamp) : null;

function toOpenOrder(
	listed: ListedOrder,
	raw: RawOrder | null,
	contents: Pick<OpenOrder, "contents" | "contentsError">,
): OpenOrder {
	const time = listed.deliveryTime ?? "";
	const window = deliveryWindow(time);
	const canStillChange = raw?.isModifiable ?? listed.isModifiable ?? null;
	return {
		orderNumber: listed.orderNumber == null ? null : String(listed.orderNumber),
		store: listed.storeName ?? null,
		orderedAt: finnish(listed.createdAt),
		modifiedAt: finnish(raw?.modifiedAt),
		delivery: {
			date: listed.deliveryDate ? finnishDay(listed.deliveryDate) : null,
			from: window?.from ?? null,
			to: window?.to ?? null,
			...(window === null && time !== "" ? { timeText: time } : {}),
			method: listed.deliveryMethod ?? null,
		},
		orderStatus: raw?.orderStatus ?? listed.orderStatus ?? null,
		deliveryStatus: raw?.deliveryStatus ?? listed.deliveryStatus ?? null,
		canStillChange,
		// The shop shows the time only while the order can be changed.
		changeDeadline:
			canStillChange === false ? null : finnish(listed.deliverySlotModificationTimestamp),
		total: (raw ? orderTotal(raw) : null) ?? listed.totalCost ?? null,
		...contents,
	};
}

// Null when the order turned out to be delivered or cancelled after all.
async function readOrder(
	session: SKaupatSession,
	listed: ListedOrder,
	now: Date,
	account: string,
): Promise<OpenOrder | null> {
	let raw: RawOrder | null = null;
	try {
		raw = (await session.query(ORDER_QUERY, { id: listed.id }, OrderSchema)).order;
		if (!raw) throw new Error("S-kaupat did not return the order");
		if (!isOpen({ ...listed, ...raw }, now)) return null;
		return toOpenOrder(listed, raw, { contents: toContents(raw) });
	} catch (err) {
		// The order exists, which matters more than its lines.
		accountLogger(account).warn({ err }, "An open S-kaupat order's contents could not be read");
		return toOpenOrder(listed, raw, {
			contents: null,
			contentsError: err instanceof Error ? err.message : String(err),
		});
	}
}

// Asks S-kaupat now. The next delivery first.
export async function fetchOpenOrders(
	account: string,
	session: SKaupatSession = sKaupatSession(account),
	now: Date = new Date(),
): Promise<OpenOrder[]> {
	const { userOrders } = await session.query(
		ORDER_HISTORY_QUERY,
		ORDER_HISTORY_VARIABLES,
		HistorySchema,
	);
	const open = userOrders.filter((order) => isOpen(order, now));
	const orders = await Promise.all(open.map((order) => readOrder(session, order, now, account)));
	const found = orders.filter((order) => order !== null);
	accountLogger(account).info(
		{ listed: userOrders.length, open: found.length },
		"S-kaupat open orders read",
	);
	return found.sort((a, b) => deliveryKey(a).localeCompare(deliveryKey(b)));
}

export const deliveryKey = ({ delivery }: OpenOrder): string =>
	`${delivery.date ?? "9999"} ${delivery.from ?? "99"}`;
