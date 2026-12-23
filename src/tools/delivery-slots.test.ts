import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { forgetAccounts } from "../accounts.ts";
import type { DeliverySlot, SlotArea } from "../browser/s-kaupat-slots.ts";
import { helsinkiTodayDate, shiftDate } from "../date-range.ts";
import { periodOf, registerDeliverySlotsTool, type SlotSource } from "./delivery-slots.ts";

let dir: string;

beforeEach(() => {
	dir = join(tmpdir(), `muona-slots-test-${randomUUID()}`);
	mkdirSync(dir);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	forgetAccounts();
});

afterEach(() => {
	forgetAccounts();
	rmSync(dir, { recursive: true, force: true });
	delete process.env.MUONA_DB_PATH;
});

const slot = (date: string, from: string, available = true): DeliverySlot => ({
	date,
	from,
	to: "20:00",
	price: 8.9,
	available,
});
const areaOf = (id: string, slots: DeliverySlot[] = []): SlotArea => ({ areaIds: [id], slots });

function source(overrides: Partial<SlotSource> = {}) {
	const asked: string[] = [];
	const answer = (kind: string) => async (id: string) => {
		asked.push(`${kind} ${id}`);
		return [areaOf(id)];
	};
	const full: SlotSource = {
		home: answer("home"),
		pickup: answer("pickup"),
		area: answer("area"),
		newestOrderArea: async () => "from-order",
		...overrides,
	};
	return { asked, full };
}

async function call(from: SlotSource, args: Record<string, unknown> = {}) {
	const server = new McpServer({ name: "test", version: "0" });
	registerDeliverySlotsTool(server, from);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "slots-test", version: "0" });
	await client.connect(clientTransport);
	const raw = await client.callTool({ name: "get_delivery_slots", arguments: args });
	await client.close();
	const { content, isError } = z
		.object({ content: z.array(z.object({ text: z.string() })), isError: z.boolean().optional() })
		.parse(raw);
	return { text: content[0]?.text ?? "", isError: isError ?? false };
}

describe("get_delivery_slots", () => {
	test("groups the slots by day and counts those still free", async () => {
		const slots = [
			slot("2026-07-21", "16:00"),
			slot("2026-07-21", "18:00", false),
			slot("2026-07-23", "08:00"),
		];
		const { full } = source({ home: async () => [areaOf("a1", slots)] });
		const { text } = await call(full, { postalCode: "99999" });
		const free = { to: "20:00", price: 8.9, available: true };
		expect(JSON.parse(text)).toMatchObject({
			startDate: helsinkiTodayDate(),
			endDate: shiftDate(helsinkiTodayDate(), 6),
			areas: [
				{
					areaIds: ["a1"],
					availableSlots: 2,
					days: [
						{
							date: "2026-07-21",
							slots: [
								{ from: "16:00", ...free },
								{ from: "18:00", ...free, available: false },
							],
						},
						{ date: "2026-07-23", slots: [{ from: "08:00", ...free }] },
					],
				},
			],
		});
	});

	test("asks for each place given, and the newest order's area only without one", async () => {
		const given = source();
		await call(given.full, { postalCode: "99999", storeId: "1", areaId: "a1" });
		expect(given.asked).toEqual(["home 99999", "pickup 1", "area a1"]);

		const none = source();
		const { text } = await call(none.full);
		expect(none.asked).toEqual(["area from-order"]);
		expect(text).toContain("newest online order");
		expect(text).toContain("offers no times here");
	});

	test("asks for a postal code when no order tells the place", async () => {
		const failing = [
			async () => null,
			async () => {
				throw new Error("Stopped at otp.");
			},
		];
		for (const newestOrderArea of failing) {
			const { text, isError } = await call(source({ newestOrderArea }).full);
			expect(isError).toBe(true);
			expect(text).toContain("postal code");
		}
	});

	test("writes no file", async () => {
		await call(source().full, { postalCode: "99999" });
		expect(readdirSync(dir)).toEqual([]);
	});
});

test("periodOf defaults to a week from today and refuses what the shop has no answer to", () => {
	const today = "2026-07-20";
	expect(periodOf(undefined, undefined, today)).toEqual({
		startDate: today,
		endDate: "2026-07-26",
	});
	expect(periodOf("2026-07-22", "2026-07-22", today)).toEqual({
		startDate: "2026-07-22",
		endDate: "2026-07-22",
	});
	expect(() => periodOf("2026-07-19", undefined, today)).toThrow("is past");
	expect(() => periodOf(today, "2026-07-19", today)).toThrow("before startDate");
	expect(() => periodOf(today, "2026-08-17", today)).toThrow("At most 28 days");
});
