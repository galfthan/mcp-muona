import { describe, expect, test } from "bun:test";
import {
	deliveryWindow,
	fetchOpenOrders,
	isOpen,
	newestOrderArea,
	ORDER_AREA_QUERY,
	ORDER_HISTORY_QUERY,
	ORDER_QUERY,
	parseEuros,
} from "./s-kaupat-orders.ts";
import { REFRESH_TOKENS_QUERY, type SKaupatSession } from "./s-kaupat-session.ts";

const NOW = new Date("2026-07-20T12:00:00Z"); // 15:00 in Helsinki

const listed = (overrides: Record<string, unknown> = {}) => ({
	id: "order-1",
	createdAt: "2026-07-18T08:00:00Z",
	storeName: "Prisma Testilä",
	deliveryDate: "2026-07-21",
	deliveryTime: "16-18",
	deliveryMethod: "HOME_DELIVERY",
	deliveryStatus: "UNKNOWN",
	orderStatus: "OPEN",
	orderNumber: "100",
	totalCost: 54.3,
	isModifiable: true,
	deliverySlotModificationTimestamp: "2026-07-20T18:00:00Z",
	...overrides,
});

const euros = (formatted: string) => ({ title: "Rivi", amount: { formatted } });

const line = (overrides: Record<string, unknown> = {}) => ({
	ean: "0000000000017",
	name: "Testimaito 1 l",
	itemCount: "2",
	price: 1.25,
	priceUnit: "KPL",
	productType: "PRODUCT",
	...overrides,
});

const detail = (total: string, cartItems: unknown[], summary: Record<string, unknown> = {}) => ({
	orderStatus: "OPEN",
	deliveryStatus: "UNKNOWN",
	modifiedAt: "2026-07-19T08:00:00Z",
	isModifiable: true,
	isCancelable: true,
	deliverySlot: {
		startDateTime: "2026-07-21T16:00:00.000+03:00",
		endDateTime: "2026-07-21T18:00:00.000+03:00",
		closingTimestamp: "2026-07-20T17:00:00Z",
		modificationTimestamp: "2026-07-20T18:00:00Z",
	},
	cartItems,
	summary: { total: euros(total), disclaimer: ["Testihuomautus"], ...summary },
});

// Answers with the given data, through the module's own schemas.
function shop(userOrders: unknown[], details: Record<string, unknown> = {}) {
	const asked: string[] = [];
	const session: SKaupatSession = {
		async query(document, variables, schema) {
			if (document === ORDER_HISTORY_QUERY) return schema.parse({ userOrders });
			const id = String(variables.id);
			asked.push(id);
			const order = details[id] ?? null;
			if (order instanceof Error) throw order;
			return schema.parse({ order });
		},
	};
	return { asked, fetch: () => fetchOpenOrders("main", session, NOW) };
}

async function contentsOf(raw: unknown) {
	const [order] = await shop([listed()], { "order-1": raw }).fetch();
	return order?.contents ?? null;
}

describe("S-kaupat queries", () => {
	test("are reads that ask for no personal, payment or tracking field", () => {
		for (const document of [ORDER_HISTORY_QUERY, ORDER_QUERY, ORDER_AREA_QUERY]) {
			expect(document).toStartWith("query ");
			expect(document).not.toMatch(
				/customer|accessToken|address|phone|email|payment|card|tracking|additionalInfo|invoice|mutation/i,
			);
		}
		expect(REFRESH_TOKENS_QUERY).toStartWith("query ");
	});
});

describe("isOpen", () => {
	const on = (deliveryDate: string | null, orderStatus: string | null, deliveryTime = "16-18") =>
		isOpen({ deliveryDate, deliveryTime, orderStatus, deliveryStatus: "UNKNOWN" }, NOW);

	test("cancelled and completed orders are not, unknown statuses are", () => {
		expect(on("2026-07-21", "CANCELLED")).toBe(false);
		expect(
			isOpen(
				{
					deliveryDate: "2026-07-21",
					orderStatus: "IN_PROGRESS",
					deliveryStatus: "DELIVERY_COMPLETED",
				},
				NOW,
			),
		).toBe(false);
		for (const status of ["NEW", "OPEN", "IN_PROGRESS", "MODIFIED", "SOMETHING_NEW", null]) {
			expect(on("2026-07-21", status)).toBe(true);
			expect(on(null, status)).toBe(true);
		}
	});

	test("a delivery day that is over ends it whatever the status, today does not", () => {
		expect(on("2026-07-19", "IN_PROGRESS")).toBe(false);
		expect(on("2026-07-20", "IN_PROGRESS")).toBe(true);
		// 00:30 on the 20th in Helsinki.
		expect(on("2026-07-19T21:30:00.000Z", "OPEN")).toBe(true);
	});

	test("DONE counts as delivered only once the delivery window has begun", () => {
		expect(on("2026-07-21", "DONE")).toBe(true);
		expect(on("2026-07-20", "DONE", "16-18")).toBe(true);
		expect(on("2026-07-20", "DONE", "15-17")).toBe(false);
		expect(on("2026-07-20", "DONE", "")).toBe(false);
		expect(on(null, "DONE")).toBe(false);
	});
});

test("deliveryWindow reads full and part hours, and nothing else", () => {
	expect(deliveryWindow("8-10")).toEqual({ from: "08:00", to: "10:00" });
	expect(deliveryWindow("16:30 \u2013 18.00")).toEqual({ from: "16:30", to: "18:00" });
	expect(deliveryWindow("noin tunnissa")).toBeNull();
});

test("parseEuros reads spaces of any kind, both minus signs and a decimal comma", () => {
	expect(parseEuros("1\u00a0234,56\u00a0€")).toBe(1234.56);
	expect(parseEuros("\u22122,50 €")).toBe(-2.5);
	expect(parseEuros("ilmainen")).toBeNull();
});

describe("fetchOpenOrders", () => {
	test("reads the contents of open orders only, next delivery first", async () => {
		const { asked, fetch } = shop(
			[
				listed({ id: "later", deliveryDate: "2026-07-25", orderNumber: 103 }),
				listed({ id: "done", orderStatus: "DONE", deliveryDate: "2026-07-10" }),
				listed({ id: "cancelled", orderStatus: "CANCELLED" }),
				listed({ id: "next" }),
			],
			{ later: detail("2,50 €", [line()]), next: detail("2,50 €", [line()]) },
		);
		expect((await fetch()).map((o) => o.orderNumber)).toEqual(["100", "103"]);
		expect(asked.sort()).toEqual(["later", "next"]);
	});

	test("tells when it comes, what it costs and until when it can be changed", async () => {
		const [order] = await shop([listed()], { "order-1": detail("2,50 €", [line()]) }).fetch();
		expect(order).toEqual({
			orderNumber: "100",
			store: "Prisma Testilä",
			orderedAt: "2026-07-18T11:00:00+03:00",
			modifiedAt: "2026-07-19T11:00:00+03:00",
			delivery: { date: "2026-07-21", from: "16:00", to: "18:00", method: "HOME_DELIVERY" },
			orderStatus: "OPEN",
			deliveryStatus: "UNKNOWN",
			canStillChange: true,
			canStillCancel: true,
			changeDeadline: "2026-07-20T21:00:00+03:00",
			slotClosesAt: "2026-07-20T20:00:00+03:00",
			total: 2.5,
			contents: {
				lines: [
					{
						name: "Testimaito 1 l",
						ean: "0000000000017",
						quantity: 2,
						unit: "KPL",
						unitPrice: 1.25,
						total: 2.5,
					},
				],
				fees: [],
				discounts: [],
				discountsInPrices: [],
				priceNotes: ["Testihuomautus"],
			},
		});
	});

	test("the single order's word on changing it wins over the list's", async () => {
		const raw = { ...detail("2,50 €", [line()]), isModifiable: false, isCancelable: false };
		const [order] = await shop([listed()], { "order-1": raw }).fetch();
		expect(order).toMatchObject({ canStillChange: false, canStillCancel: false });
	});

	test("leaves out what the service does not give", async () => {
		const bare = { id: "order-1", deliveryDate: "2026-07-21", orderStatus: "OPEN" };
		const [order] = await shop([bare], { "order-1": { cartItems: [] } }).fetch();
		expect(JSON.parse(JSON.stringify(order))).toEqual({
			delivery: { date: "2026-07-21" },
			orderStatus: "OPEN",
			contents: { lines: [], fees: [], discounts: [], discountsInPrices: [], priceNotes: [] },
		});
	});

	test("takes the window from the slot when the list has none", async () => {
		const { fetch } = shop([listed({ deliveryTime: null })], {
			"order-1": detail("2,50 €", [line()]),
		});
		expect((await fetch())[0]?.delivery).toMatchObject({ from: "16:00", to: "18:00" });
	});

	test("an order cancelled since the list was read is left out", async () => {
		const raw = { ...detail("2,50 €", [line()]), orderStatus: "CANCELLED" };
		expect(await shop([listed()], { "order-1": raw }).fetch()).toEqual([]);
	});

	test("an order whose contents cannot be read is still listed", async () => {
		const { fetch } = shop([listed(), listed({ id: "gone", orderNumber: "101" })], {
			"order-1": new Error("HTTP 502"),
		});
		const orders = await fetch();
		expect(orders[0]?.contents).toBeUndefined();
		expect(orders).toMatchObject([
			{ orderNumber: "100", total: 54.3, contentsError: "HTTP 502" },
			{ orderNumber: "101", contentsError: "S-kaupat did not return the order" },
		]);
	});

	test("a time that is no window is passed on as the shop words it", async () => {
		const [order] = await shop([listed({ deliveryTime: "noin tunnissa" })]).fetch();
		expect(order?.delivery).toMatchObject({ timeText: "noin tunnissa" });
	});
});

describe("order contents", () => {
	test("tell fees from products", async () => {
		const contents = await contentsOf(
			detail("12,45 €", [
				line(),
				line({ name: "Testitomaatti", itemCount: "0.5", price: 3.9, priceUnit: "KG" }),
				line({ name: "Kuljetus", itemCount: "1", price: 7.5, productType: "DELIVERY_PRODUCT" }),
				line({ name: "Pakkaus", itemCount: "1", price: 0.5, productType: "PACKAGING_PRODUCT" }),
			]),
		);
		expect(contents?.lines.map((l) => [l.quantity, l.unit, l.total])).toEqual([
			[2, "KPL", 2.5],
			[0.5, "KG", 1.95],
		]);
		expect(contents?.fees).toEqual([
			{ name: "Kuljetus", total: 7.5 },
			{ name: "Pakkaus", total: 0.5 },
		]);
		expect(contents?.unexplained).toBeUndefined();
	});

	test("round the sum once, not each weighed line", async () => {
		const weighed = line({ itemCount: "0.333", price: 1.01 });
		const contents = await contentsOf(detail("1,01 €", [weighed, weighed, weighed]));
		expect(contents?.unexplained).toBeUndefined();
	});

	test("place the summary's rows by what adds up to the total", async () => {
		const summary = { discounts: [euros("0,50 €")], smallOrderFee: euros("3,00 €") };
		const off = { name: "Rivi", total: -0.5 };
		const fee = { name: "Rivi", total: 3 };

		const separate = await contentsOf(detail("2,00 €", [line()], summary));
		expect(separate).toMatchObject({ fees: [], discounts: [off], discountsInPrices: [] });

		const both = await contentsOf(detail("5,00 €", [line()], summary));
		expect(both).toMatchObject({ fees: [fee], discounts: [off], discountsInPrices: [] });

		const inPrices = await contentsOf(detail("2,50 €", [line()], summary));
		expect(inPrices).toMatchObject({ fees: [], discounts: [], discountsInPrices: [off] });

		const unclear = await contentsOf(detail("9,99 €", [line()], summary));
		expect(unclear).toMatchObject({ fees: [], discounts: [off], unexplained: 7.99 });
	});
});

test("newestOrderArea asks the newest order only for its area", async () => {
	const asked: unknown[] = [];
	const session = (orders: unknown[]): SKaupatSession => ({
		async query(document, variables, schema) {
			if (document === ORDER_HISTORY_QUERY) return schema.parse({ userOrders: orders });
			asked.push([document, variables.id]);
			return schema.parse({ order: { deliverySlot: { areaId: "area-1" } } });
		},
	});
	const orders = [
		listed({ id: "old", createdAt: "2026-05-01T08:00:00Z" }),
		listed({ id: "new", createdAt: "2026-07-01T08:00:00Z" }),
	];
	expect(await newestOrderArea("main", session(orders))).toBe("area-1");
	expect(asked).toEqual([[ORDER_AREA_QUERY, "new"]]);
	expect(await newestOrderArea("main", session([]))).toBeNull();
});
