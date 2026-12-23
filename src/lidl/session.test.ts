import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";
import { forgetAccounts } from "../accounts.ts";
import { withSetCookies } from "./cookies.ts";
import { LidlLoginError, LidlNoAnswerError, LidlRefusedError } from "./errors.ts";
import { createLidlHttp } from "./http.ts";
import { adoptLidlSession, lidlSession, resetLidlSessions } from "./session.ts";
import { cookie, FakeLidl } from "./test-fakes.ts";

const LIST = "/mre/api/v1/tickets";
const PARAMS = { country: "FI", page: "1" };
const ListSchema = z.object({ totalCount: z.number() });

let dir: string;
let lidl: FakeLidl;
let clock: number;

beforeEach(() => {
	dir = join(tmpdir(), `muona-lidl-session-test-${randomUUID()}`);
	mkdirSync(dir);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	forgetAccounts();
	lidl = new FakeLidl();
	clock = Date.now();
	restart();
});

afterEach(() => {
	resetLidlSessions();
	forgetAccounts();
	rmSync(dir, { recursive: true, force: true });
	delete process.env.MUONA_DB_PATH;
});

function restart(): void {
	resetLidlSessions(createLidlHttp({ fetchFn: lidl.fetch, gapMs: 0, now: () => clock }));
}

const file = (name = "lidl-session.json") => join(dir, name);
const list = () => lidlSession("main").getJson(LIST, PARAMS, ListSchema);
const adopt = () => adoptLidlSession("main", lidl.cookies());
const failure = async (promise: Promise<unknown>): Promise<unknown> =>
	promise.then(
		() => null,
		(err: unknown) => err,
	);
const messageOf = async (promise: Promise<unknown>) => String(await failure(promise));

describe("adopting a login", () => {
	test("proves it by a renewal, then saves it for its owner only", async () => {
		await adopt();
		expect(lidl.requestsTo("/connect/authorize")).toHaveLength(1);
		expect(statSync(file()).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir)).toEqual(["lidl-session.json"]);
		expect(readFileSync(file(), "utf8")).not.toContain("secret-foreign");
		restart();
		expect(await list()).toEqual({ totalCount: 0 });
	});

	test("a live token over a dead login is not enough, and the earlier login stays", async () => {
		await adopt();
		const before = readFileSync(file(), "utf8");
		lidl.ssoAlive = false;
		const error = await failure(adopt());
		expect(error).toBeInstanceOf(LidlLoginError);
		expect(String(error)).toContain("lidl_login");
		expect(String(error)).not.toContain("secret");
		expect(readFileSync(file(), "utf8")).toBe(before);
	});

	test("Lidl being down says so, and does not call the login bad", async () => {
		lidl.intercept = () => new Response("", { status: 503 });
		const error = await failure(adopt());
		expect(error).toBeInstanceOf(LidlNoAnswerError);
		expect(String(error)).not.toContain("lidl_login");
		expect(readdirSync(dir)).toEqual([]);
	});

	test("each account has its own, and only a configured one can have any", async () => {
		const accounts = [
			{ key: "main", name: "Eka" },
			{ key: "second", name: "Toinen" },
		];
		writeFileSync(file("accounts.json"), JSON.stringify(accounts));
		await adoptLidlSession("second", lidl.cookies());
		expect(readdirSync(dir).sort()).toEqual(["accounts.json", "lidl-session-second.json"]);
		expect(lidlSession("main").hasLogin()).toBe(false);
		await expect(adoptLidlSession("third", lidl.cookies())).rejects.toThrow("Eka, Toinen");
	});
});

describe("renewing", () => {
	test("a dead token is renewed once and the new cookies are kept", async () => {
		await adopt();
		// Twice, since the second one works only with the first one's cookies.
		for (const renewals of [2, 3]) {
			lidl.expireToken();
			restart();
			expect(await list()).toEqual({ totalCount: 0 });
			expect(lidl.requestsTo("/connect/authorize")).toHaveLength(renewals);
		}
	});

	test("calls at the same time share one renewal", async () => {
		await adopt();
		lidl.expireToken();
		await Promise.all([list(), list(), list()]);
		expect(lidl.requestsTo("/connect/authorize")).toHaveLength(2);
	});

	test("a login that has run out says so, and Lidl is not asked again until later", async () => {
		await adopt();
		lidl.ssoAlive = false;
		lidl.expireToken();
		expect(await messageOf(list())).toContain("has run out. (lidl_login)");
		const asked = lidl.requests.length;
		restart();
		expect(await messageOf(list())).toContain("lidl_login");
		expect(lidl.requests).toHaveLength(asked);

		lidl.ssoAlive = true;
		await adopt();
		expect(await list()).toEqual({ totalCount: 0 });
	});

	test("a redirect to the login page counts as run out", async () => {
		await adopt();
		lidl.expireToken();
		lidl.intercept = (_method, url) =>
			url.pathname === "/connect/authorize"
				? Response.redirect("https://accounts.lidl.com/Account/Login?ReturnUrl=x", 302)
				: null;
		expect(await messageOf(list())).toContain("lidl_login");
		expect(lidl.requestsTo("/Account/Login")).toEqual([]);
	});

	test("without a login it says there is none, and asks nothing", async () => {
		expect(await messageOf(list())).toContain("no Lidl login. (lidl_login)");
		expect(lidl.requests).toEqual([]);
	});

	test("a file that cannot be read asks for a new login", async () => {
		writeFileSync(file(), "secret{");
		const message = await messageOf(list());
		expect(message).toContain("lidl_login");
		expect(message).not.toContain("secret");
	});

	test("a token refused straight after a renewal does not loop", async () => {
		await adopt();
		lidl.intercept = (_method, url) =>
			url.pathname === LIST ? new Response(null, { status: 401 }) : null;
		expect(await messageOf(list())).toContain("lidl_login");
		expect(lidl.requestsTo(LIST)).toHaveLength(2);
	});
});

describe("where requests go", () => {
	test("never to another host, over plain HTTP, or round and round", async () => {
		await adopt();
		for (const to of [
			"https://evil.example.test/",
			"http://www.lidl.fi/mla/api/v1/token",
			"https://www.lidl.fi:8443/",
			"https://www.lidl.fi.example.test/",
			"https://user@www.lidl.fi/",
		]) {
			lidl.expireToken();
			lidl.intercept = (_method, url) =>
				url.pathname === "/user-api/login"
					? new Response(null, { status: 302, headers: { location: to } })
					: null;
			const message = await messageOf(list());
			expect(message).toContain("does not follow");
			expect(message).not.toContain("lidl_login");
		}
		expect(lidl.requests.filter((r) => !/ (www\.lidl\.fi|accounts\.lidl\.com)\//.test(r))).toEqual(
			[],
		);
		lidl.requests = [];
		lidl.intercept = (_method, url) =>
			url.pathname.startsWith("/user-api") ? Response.redirect(url.href, 302) : null;
		expect(await messageOf(list())).toContain("kept redirecting");
		expect(lidl.requests.length).toBeLessThan(15);
	});

	test("a cookie set for another domain is ignored", () => {
		const url = new URL("https://www.lidl.fi/user-api/login");
		const set = (header: string) => withSetCookies([], [header], url, clock);
		expect(set("a=1; Domain=example.test")).toEqual([]);
		expect(set("a=1; Domain=accounts.lidl.com")).toEqual([]);
		expect(set("a=1; Domain=lidl.fi; Path=/")).toMatchObject([{ domain: ".lidl.fi" }]);
		expect(set("a=1")).toMatchObject([{ domain: "www.lidl.fi", path: "/user-api", expires: -1 }]);
		const old = [cookie("www.lidl.fi", "a", "0")];
		expect(withSetCookies(old, ["a=; Path=/; Max-Age=0"], url, clock)).toEqual([]);
		expect(
			withSetCookies(old, ["a=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT"], url, clock),
		).toEqual([]);
	});
});

describe("Lidl not answering as wished", () => {
	test("403 and 429 stop everything for a while", async () => {
		for (const status of [403, 429]) {
			await adopt();
			lidl.requests = [];
			lidl.intercept = () => new Response("", { status });
			expect(await failure(list())).toBeInstanceOf(LidlRefusedError);
			expect(await failure(list())).toBeInstanceOf(LidlRefusedError);
			expect(lidl.requests).toHaveLength(1);
			clock += 16 * 60_000;
			lidl.intercept = () => null;
			expect(await list()).toEqual({ totalCount: 0 });
		}
	});

	test("a lost connection is no answer, and its cause is not repeated", async () => {
		await adopt();
		lidl.intercept = () => new Error("failed at https://www.lidl.fi/?code=secret-code");
		const error = await failure(list());
		expect(error).toBeInstanceOf(LidlNoAnswerError);
		expect(Bun.inspect(error)).not.toContain("secret-code");
	});

	test("an endless body is cut", async () => {
		await adopt();
		const chunk = new Uint8Array(1024 * 1024);
		let sent = 0;
		lidl.intercept = () =>
			new Response(
				new ReadableStream({
					pull(controller) {
						sent += 1;
						if (sent > 50) controller.close();
						else controller.enqueue(chunk);
					},
				}),
			);
		expect(await messageOf(list())).toContain("too large");
		expect(sent).toBeLessThan(10);
	});

	test("an unknown form is named by its fields only", async () => {
		await adopt();
		lidl.intercept = () => Response.json({ totalCount: "secret" });
		const message = await messageOf(list());
		expect(message).toContain("(totalCount)");
		expect(message).not.toContain("secret");
	});
});

test("requests keep their distance", async () => {
	const http = createLidlHttp({ fetchFn: async () => new Response(""), gapMs: 40 });
	const jar = { header: () => "", take: () => {} };
	const url = new URL("https://www.lidl.fi/");
	const start = performance.now();
	await Promise.all([1, 2, 3].map(() => http.send({ url, jar })));
	expect(performance.now() - start).toBeGreaterThan(75);
});

test("probing tells a dead login from a silent Lidl", async () => {
	const probe = () => lidlSession("main").probe();
	expect(await probe()).toMatchObject({ loggedIn: false, reason: "no_login" });
	await adopt();
	expect(await probe()).toEqual({ loggedIn: true, renewedAt: expect.any(String) });
	lidl.intercept = () => new Response("", { status: 502 });
	expect(await probe()).toMatchObject({ loggedIn: null, reason: "no_answer" });
	lidl.intercept = () => null;
	lidl.ssoAlive = false;
	lidl.expireToken();
	expect(await probe()).toMatchObject({ loggedIn: false, reason: "expired" });
});
