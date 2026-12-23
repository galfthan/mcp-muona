import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { forgetAccounts } from "../accounts.ts";
import { createLidlHttp } from "../lidl/http.ts";
import { adoptLidlSession, resetLidlSessions } from "../lidl/session.ts";
import { FakeLidl } from "../lidl/test-fakes.ts";
import { closeSettingsDb } from "../store/settings.ts";
import { registerLidlTools } from "./lidl.ts";

let dir: string;
let lidl: FakeLidl;

beforeEach(() => {
	dir = join(tmpdir(), `muona-lidl-tools-test-${randomUUID()}`);
	mkdirSync(dir);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	forgetAccounts();
	lidl = new FakeLidl();
	lidl.coupons = [
		{
			id: "C-1",
			isActivated: false,
			isProcessing: false,
			offer: "-25 %",
			title: "Testijuustot",
			description: "Kaikki testijuustot",
			startValidityDate: "2026-12-20T22:00:00Z",
			endValidityDate: "2026-12-27T21:59:59Z",
			price: { type: "discount", originalPrice: 4.99, promotionPrice: "3,74" },
			special: { tag: "Lidl Plus" },
			image: { url: "https://images.example.test/1.png" },
		},
		{ id: "C-2", isActivated: true, title: 7, price: "outo" },
		{ id: "C-3", isActivated: false, isTest: true },
	];
	resetLidlSessions(createLidlHttp({ fetchFn: lidl.fetch, gapMs: 0 }));
});

afterEach(() => {
	resetLidlSessions();
	closeSettingsDb();
	forgetAccounts();
	rmSync(dir, { recursive: true, force: true });
	delete process.env.MUONA_DB_PATH;
});

const TextResultSchema = z.object({
	content: z.array(z.object({ text: z.string() })).min(1),
	isError: z.boolean().optional(),
});

async function call(name: string, args: Record<string, unknown> = {}) {
	const server = new McpServer({ name: "test", version: "0" });
	registerLidlTools(server);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "lidl-test", version: "0" });
	await client.connect(clientTransport);
	const result = TextResultSchema.parse(await client.callTool({ name, arguments: args }));
	await client.close();
	const text = result.content[0]?.text ?? "";
	expect(text).not.toContain("secret");
	return { text, isError: result.isError === true, json: () => JSON.parse(text) };
}

const logIn = () => adoptLidlSession("main", lidl.cookies());
const writes = () => lidl.requests.filter((request) => !request.startsWith("GET"));

test("coupons with their prices, validity and state", async () => {
	await logIn();
	expect((await call("get_lidl_coupons")).json()).toEqual({
		count: 2,
		activatedCount: 1,
		coupons: [
			{
				id: "C-1",
				activated: false,
				processing: false,
				locked: false,
				offer: "-25 %",
				title: "Testijuustot",
				description: "Kaikki testijuustot",
				validFrom: "2026-12-21T00:00:00+02:00",
				validTo: "2026-12-27T23:59:59+02:00",
				originalPrice: 4.99,
				promotionPrice: "3,74",
				section: "AllStores",
				stores: null,
				happyHour: false,
				tag: "Lidl Plus",
				imageUrl: "https://images.example.test/1.png",
			},
			expect.objectContaining({ id: "C-2", activated: true, title: null, promotionPrice: null }),
		],
	});
});

test("without a login the error carries the mark a dashboard looks for", async () => {
	const { text, isError } = await call("get_lidl_coupons");
	expect(isError).toBe(true);
	expect(text).toContain("lidl_login");
});

describe("set_lidl_coupon", () => {
	const set = (couponId: string, activated: boolean) =>
		call("set_lidl_coupon", { couponId, activated });

	test("activates and deactivates, sending each once", async () => {
		await logIn();
		expect((await set("C-1", true)).json()).toMatchObject({
			couponId: "C-1",
			activated: true,
			changed: true,
			coupon: { id: "C-1", activated: true },
		});
		expect((await set("C-1", false)).json()).toMatchObject({ changed: true });
		const url = "www.lidl.fi/prm/api/v1/FI/promotions/C-1/activation?language=fi-FI";
		expect(writes()).toEqual([`POST ${url}`, `DELETE ${url}`]);
	});

	test("works with a token that has to be renewed first", async () => {
		await logIn();
		lidl.expireToken();
		expect((await set("C-1", true)).json()).toMatchObject({ changed: true });
		expect(writes()).toHaveLength(1);
	});

	test("sends nothing for a coupon that is so already, or that is not there", async () => {
		await logIn();
		expect((await set("C-2", true)).json()).toMatchObject({ changed: false });
		const { text, isError } = await set("../../x", true);
		expect(isError).toBe(true);
		expect(text).toContain("Nothing was changed");
		expect(writes()).toEqual([]);
	});

	test("passes on Lidl's reason", async () => {
		await logIn();
		lidl.intercept = (method) =>
			method === "POST" ? new Response("PromotionIsProcessing", { status: 412 }) : null;
		expect((await set("C-1", true)).text).toContain("PromotionIsProcessing");
	});

	test("never sends again what may have taken effect", async () => {
		await logIn();
		for (const answer of [new Error("reset"), new Response("", { status: 502 })]) {
			lidl.requests = [];
			lidl.intercept = (method) => (method === "POST" ? answer : null);
			expect((await set("C-1", true)).text).toContain("not known whether");
			expect(writes()).toHaveLength(1);
		}
		lidl.requests = [];
		lidl.intercept = (method) => (method === "POST" ? new Response(null, { status: 401 }) : null);
		expect((await set("C-1", true)).isError).toBe(true);
		expect(writes()).toHaveLength(1);
	});
});

describe("lidl_session_status", () => {
	test("one account", async () => {
		expect((await call("lidl_session_status")).json()).toMatchObject({
			loggedIn: false,
			reason: "no_login",
			error: expect.stringContaining("lidl_login"),
			lastSyncedAt: null,
		});
		await logIn();
		expect((await call("lidl_session_status")).json()).toEqual({
			loggedIn: true,
			renewedAt: expect.any(String),
			lastSyncedAt: null,
			historyComplete: false,
		});
	});

	test("several accounts", async () => {
		const accounts = [
			{ key: "main", name: "Eka" },
			{ key: "second", name: "Toinen" },
		];
		writeFileSync(join(dir, "accounts.json"), JSON.stringify(accounts));
		forgetAccounts();
		await adoptLidlSession("second", lidl.cookies());
		const status = (await call("lidl_session_status")).json();
		expect(status).toMatchObject({
			loggedIn: false,
			accounts: [
				{ account: "Eka", loggedIn: false },
				{ account: "Toinen", loggedIn: true },
			],
		});
		expect(status).not.toHaveProperty("account");
		expect((await call("get_lidl_coupons", { account: "toinen" })).json()).toMatchObject({
			account: "Toinen",
			count: 2,
		});
	});
});
