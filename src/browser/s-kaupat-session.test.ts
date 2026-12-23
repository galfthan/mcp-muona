import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import type { CallbackFlowTarget, SilentIdpFlowOutcome } from "./s-group/index.ts";
import {
	createSKaupatSession,
	fileTokenStore,
	parseStoredSession,
	SKaupatLoginError,
	type SKaupatLoginReason,
	type SKaupatTokens,
} from "./s-kaupat-session.ts";

const MINUTE = 60_000;
const LANDING = "https://www.s-kaupat.fi/tilaus/historia";
const DOCUMENT = "query Probe { value }";
const Schema = z.object({ value: z.string() });

let dir: string;

beforeEach(() => {
	dir = join(tmpdir(), `muona-skaupat-test-${randomUUID()}`);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	delete process.env.MUONA_DB_PATH;
});

const stored = (accessToken: string, refreshToken: string | null = null) =>
	JSON.stringify({ state: { authTokens: { accessToken, refreshToken } }, version: 0 });

type World = {
	time: number;
	valid: Set<string>;
	refresh: "expired" | "broken" | SKaupatTokens;
	flow: () => SilentIdpFlowOutcome;
	flows: number;
	sent: { op: string; authorization: string | null }[];
	target: CallbackFlowTarget | null;
	saved: () => SKaupatTokens | null;
};

// A made-up S-kaupat API: which access tokens and refresh tokens it takes.
function world(initial: SKaupatTokens | null = null) {
	let saved = initial;
	const state: World = {
		time: Date.parse("2026-11-01T08:00:00Z"),
		valid: new Set<string>(),
		refresh: "expired",
		flow: () => {
			state.valid.add("from-login");
			return { kind: "callback", url: LANDING, stored: stored("from-login") };
		},
		flows: 0,
		sent: [],
		target: null,
		saved: () => saved,
	};
	const session = createSKaupatSession({
		account: MAIN_ACCOUNT,
		tokens: {
			load: () => saved,
			save: (tokens) => {
				saved = tokens;
			},
		},
		now: () => state.time,
		async runFlow(target) {
			state.flows++;
			state.target = target;
			return state.flow();
		},
		async fetch(_url, init) {
			const authorization = new Headers(init.headers).get("authorization");
			const body = z.object({ operationName: z.string() }).parse(JSON.parse(String(init.body)));
			state.sent.push({ op: body.operationName, authorization });
			if (body.operationName === "GetRemoteAuthenticationTokens") {
				if (state.refresh === "broken") return new Response("bad gateway", { status: 502 });
				if (state.refresh === "expired") {
					const errors = [{ extensions: { errorType: "RefreshTokenExpiredError" } }];
					return Response.json({ data: null, errors });
				}
				state.valid.add(state.refresh.accessToken);
				return Response.json({ data: { authTokens: state.refresh } });
			}
			if (authorization === null || !state.valid.has(authorization)) {
				return Response.json({ errors: [{ extensions: { code: "UNAUTHENTICATED" } }] });
			}
			return Response.json({ data: { value: "ok" } });
		},
	});
	const call = () => session.query(DOCUMENT, {}, Schema);
	return { state, session, call };
}

async function expectLoginError(promise: Promise<unknown>, reason: SKaupatLoginReason) {
	const err = await promise.then(
		() => null,
		(e: unknown) => e,
	);
	expect(err).toBeInstanceOf(SKaupatLoginError);
	if (err instanceof SKaupatLoginError) expect(err.reason).toBe(reason);
	return err instanceof Error ? err.message : "";
}

describe("S-kaupat session tokens", () => {
	test("good tokens need no login, and go out without a Bearer prefix", async () => {
		const { state, call } = world({ accessToken: "a", refreshToken: null });
		state.valid.add("a");
		expect(await call()).toEqual({ value: "ok" });
		expect(state.sent).toEqual([{ op: "Probe", authorization: "a" }]);
		expect(state.flows).toBe(0);
	});

	test("a rejected access token is refreshed, and the refresh sends no authorization", async () => {
		const { state, call } = world({ accessToken: "old", refreshToken: "r1" });
		state.refresh = { accessToken: "new", refreshToken: "r2" };
		expect(await call()).toEqual({ value: "ok" });
		expect(state.sent.map((s) => s.authorization)).toEqual(["old", null, "new"]);
		expect(state.saved()).toEqual({ accessToken: "new", refreshToken: "r2" });
		expect(state.flows).toBe(0);
	});

	test("an expired refresh token leads to one silent login", async () => {
		const { state, call } = world({ accessToken: "old", refreshToken: "r1" });
		expect(await call()).toEqual({ value: "ok" });
		expect(state.flows).toBe(1);
		expect(state.saved()?.accessToken).toBe("from-login");
	});

	test("a refresh that breaks down keeps the tokens and starts no login", async () => {
		const tokens = { accessToken: "old", refreshToken: "r1" };
		const { state, call } = world(tokens);
		state.refresh = "broken";
		await expect(call()).rejects.toThrow("try again later");
		expect(state.saved()).toEqual(tokens);
		expect(state.flows).toBe(0);
	});

	test("two calls at once share one login", async () => {
		const { state, call } = world();
		await Promise.all([call(), call()]);
		expect(state.flows).toBe(1);
	});

	test("one refused field inside an answer starts no login", async () => {
		const flows: string[] = [];
		const session = createSKaupatSession({
			account: MAIN_ACCOUNT,
			tokens: { load: () => ({ accessToken: "a", refreshToken: null }), save: () => {} },
			now: () => 0,
			async runFlow() {
				flows.push("flow");
				return { kind: "failed", reason: "timeout", detail: "x" };
			},
			fetch: async () =>
				Response.json({
					data: { value: "ok", slot: null },
					errors: [{ extensions: { code: "UNAUTHENTICATED" } }],
				}),
		});
		expect(await session.query(DOCUMENT, {}, Schema)).toEqual({ value: "ok" });
		expect(flows).toEqual([]);
	});

	test("an answer in an unknown form names the field, not its value", async () => {
		const { state, session } = world({ accessToken: "a", refreshToken: null });
		state.valid.add("a");
		const Other = z.object({ value: z.number() });
		await expect(session.query(DOCUMENT, {}, Other)).rejects.toThrow(
			"S-kaupat Probe answered in a form Muona does not know (value); Muona needs an update.",
		);
	});

	test("anything but a named query is refused before it is sent", async () => {
		const { state, session } = world({ accessToken: "a", refreshToken: null });
		await expect(session.query("mutation Cancel { x }", {}, Schema)).rejects.toThrow("reads only");
		expect(state.sent).toHaveLength(0);
	});
});

describe("S-kaupat automatic login", () => {
	test("a login refused right away does not loop", async () => {
		const { state, call } = world();
		state.flow = () => ({ kind: "callback", url: LANDING, stored: stored("refused") });
		await expectLoginError(call(), "flow_failed");
		await expectLoginError(call(), "cooling_down");
		expect(state.flows).toBe(1);
	});

	test("the cooldown doubles while the flow keeps failing", async () => {
		const { state, call } = world();
		state.flow = () => ({ kind: "failed", reason: "timeout", detail: "x" });
		await expectLoginError(call(), "flow_failed");
		state.time += 21 * MINUTE;
		await expectLoginError(call(), "flow_failed");
		state.time += 21 * MINUTE;
		await expectLoginError(call(), "cooling_down");
		state.time += 20 * MINUTE;
		await expectLoginError(call(), "flow_failed");
		expect(state.flows).toBe(3);
	});

	test("a human step is reported with what the human must do", async () => {
		const { state, call } = world();
		state.flow = () => ({ kind: "needs_human", detail: "Stopped at otp." });
		expect(await expectLoginError(call(), "needs_human")).toContain("s_etukortti_login_");
	});

	test("a handed-over login stores the tokens of the page", async () => {
		const { state, call } = world();
		state.flow = () => ({ kind: "needs_human", detail: "Stopped at otp." });
		await expectLoginError(call(), "needs_human");
		expect(await state.target?.exchangeCallback(LANDING)).toMatchObject({ ok: false });
		expect(await state.target?.exchangeCallback(LANDING, stored("human", "r"))).toEqual({
			ok: true,
		});
		state.valid.add("human");
		expect(await call()).toEqual({ value: "ok" });
		expect(state.flows).toBe(1);
	});
});

describe("parseStoredSession", () => {
	test("reads the tokens and nothing else", () => {
		const raw = JSON.stringify({
			state: {
				authTokens: { accessToken: "a", refreshToken: "r", idToken: "i", modified: 1 },
				authRedirectPath: null,
			},
			version: 0,
		});
		expect(parseStoredSession(raw)).toEqual({ accessToken: "a", refreshToken: "r" });
	});

	test("a logged-out or unreadable value is no login", () => {
		expect(parseStoredSession('{"state":{"authTokens":null}}')).toBeNull();
		expect(parseStoredSession(stored(""))).toBeNull();
		expect(parseStoredSession("not json")).toBeNull();
	});
});

describe("fileTokenStore", () => {
	test("keeps the tokens beside the purchase database, readable only by the owner", () => {
		const store = fileTokenStore(MAIN_ACCOUNT);
		expect(store.load()).toBeNull();
		store.save({ accessToken: "a", refreshToken: "r" });
		const path = join(dir, "s-kaupat-tokens.json");
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ accessToken: "a", refreshToken: "r" });
		expect(fileTokenStore(MAIN_ACCOUNT).load()?.accessToken).toBe("a");
	});

	test("accounts do not share a file", () => {
		fileTokenStore(MAIN_ACCOUNT).save({ accessToken: "a", refreshToken: null });
		expect(fileTokenStore("second").load()).toBeNull();
	});

	test("an unreadable file means logged out", () => {
		fileTokenStore(MAIN_ACCOUNT).save(null);
		writeFileSync(join(dir, "s-kaupat-tokens.json"), "{ half a");
		expect(fileTokenStore(MAIN_ACCOUNT).load()).toBeNull();
	});
});
