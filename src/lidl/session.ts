// The logged-in side of www.lidl.fi: plain HTTPS with the cookies of a login a
// human made in a browser and handed over with adoptLidlSession. The API is
// Lidl's own and undocumented.
//
// The shop's own token lasts half an hour. It is renewed by walking the site's
// login redirects, which pass without a word while the login at
// accounts.lidl.com is alive. When that has run out, only the human can make a
// new one: Muona never sees or sends their password.

import { randomUUID } from "node:crypto";
import * as z from "zod/v4";
import { findAccount } from "../accounts.ts";
import { accountLogger } from "../logger.ts";
import {
	ACCOUNTS_HOST,
	cookieHeader,
	cookieValue,
	isLidlCookie,
	isLidlUrl,
	type LidlCookie,
	LidlCookieSchema,
	SHOP_HOST,
	withSetCookies,
} from "./cookies.ts";
import { LidlError, LidlLoginError, LidlNoAnswerError, LidlRefusedError } from "./errors.ts";
import { createLidlHttp, type Jar, type LidlAnswer, type LidlHttp } from "./http.ts";
import { fileLoginStore, type LidlLogin, type LidlLoginStore } from "./session-store.ts";

const TOKEN_PATH = "/mla/api/v1/token";
const CSRF_PATH = "/prm/antiforgerytoken";
const TOKEN_COOKIE = "authToken";
const CSRF_COOKIE = "XSRF-TOKEN";
const MAX_HOPS = 12;
// An expired login is not tried on every call, but not given up for good
// either: Lidl may only have shown its login page by mistake.
const EXPIRED_RETRY_MS = 6 * 60 * 60_000;

const TokenSchema = z.object({ token: z.string().min(1) });

const shopUrl = (path: string, params: Record<string, string> = {}): URL =>
	new URL(`${path}?${new URLSearchParams(params)}`.replace(/\?$/, ""), `https://${SHOP_HOST}`);

const withoutToken = (cookies: LidlCookie[]) => cookies.filter(({ name }) => name !== TOKEN_COOKIE);

const isRedirect = ({ status }: LidlAnswer) => status >= 300 && status < 400;

function asksForLogin(answer: LidlAnswer): boolean {
	if (answer.status === 401) return true;
	const { location } = answer;
	return (
		isRedirect(answer) &&
		location !== null &&
		(location.hostname === ACCOUNTS_HOST || location.pathname.startsWith("/user-api/"))
	);
}

function parseJson(body: string): unknown {
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

// Null when Lidl shows its login page instead: the login behind has ended.
// Everything unexpected on the way throws, and proves nothing about the login.
async function walkLogin(http: LidlHttp, jar: Jar): Promise<string | null> {
	let url = shopUrl(TOKEN_PATH);
	for (let hop = 0; hop < MAX_HOPS; hop++) {
		const answer = await http.send({ url, jar });
		if (answer.status === 401) return null;
		if (isRedirect(answer)) {
			const { location } = answer;
			if (location === null || !isLidlUrl(location)) {
				throw new LidlError("Lidl's login redirected somewhere Muona does not follow.");
			}
			if (location.hostname === ACCOUNTS_HOST && /^\/account\/login/i.test(location.pathname)) {
				return null;
			}
			url = location;
			continue;
		}
		if (answer.status === 200 && url.hostname === ACCOUNTS_HOST) return null;
		const token = TokenSchema.safeParse(parseJson(answer.body));
		if (answer.status === 200 && url.pathname === TOKEN_PATH && token.success) {
			return token.data.token;
		}
		throw new LidlError(
			`Lidl's login answered in a way Muona does not know (HTTP ${answer.status} from ${url.hostname}).`,
		);
	}
	throw new LidlError("Lidl's login kept redirecting without getting anywhere.");
}

export type LidlProbe =
	| { loggedIn: true; renewedAt: string | null }
	// Null: Lidl could not be asked, so it is not known.
	| { loggedIn: false | null; reason: string; error: string };

export type LidlSession = {
	hasLogin(): boolean;
	getJson<S extends z.ZodType>(
		path: string,
		params: Record<string, string>,
		schema: S,
	): Promise<z.infer<S>>;
	// Sent once, whatever comes of it: it may have taken effect.
	write(
		method: "POST" | "DELETE",
		path: string,
		params: Record<string, string>,
	): Promise<LidlAnswer>;
	probe(): Promise<LidlProbe>;
	adopt(cookies: LidlCookie[]): Promise<void>;
};

export type LidlSessionDeps = {
	account: string;
	store?: LidlLoginStore;
	http: LidlHttp;
	now?: () => number;
};

export function createLidlSession(deps: LidlSessionDeps): LidlSession {
	const { account, http, now = Date.now, store = fileLoginStore(account) } = deps;
	const logger = accountLogger(account);
	let renewal: { id: string; done: Promise<void> } | null = null;

	const current = (id: string): LidlLogin | null => {
		const login = store.load();
		return login?.id === id ? login : null;
	};

	const jarOf = (id: string): Jar => ({
		header: (url) => cookieHeader(current(id)?.cookies ?? [], url, now()),
		take(url, setCookies) {
			const login = current(id);
			if (login === null || setCookies.length === 0) return;
			store.keep({ ...login, cookies: withSetCookies(login.cookies, setCookies, url, now()) });
		},
	});

	const tokenOf = (id: string): string | null =>
		cookieValue(current(id)?.cookies ?? [], TOKEN_COOKIE, shopUrl("/"), now());

	function requireLogin(): string {
		if (!store.exists()) throw new LidlLoginError("no_login", "Muona has no Lidl login.");
		const login = store.load();
		if (login === null) {
			throw new LidlLoginError("expired", "The saved Lidl login cannot be read.");
		}
		if (login.expiredAt && now() - Date.parse(login.expiredAt) < EXPIRED_RETRY_MS) {
			throw new LidlLoginError("expired", "The Lidl login has run out.");
		}
		return login.id;
	}

	async function walkAndRecord(id: string): Promise<void> {
		const before = current(id);
		// Without the dead token: Lidl then has to make a new one.
		if (before) store.keep({ ...before, cookies: withoutToken(before.cookies) });
		const token = await walkLogin(http, jarOf(id));
		const login = current(id);
		const at = new Date(now()).toISOString();
		if (token === null) {
			if (login) store.keep({ ...login, expiredAt: at });
			logger.warn("The Lidl login has run out; a human has to log in again");
			throw new LidlLoginError("expired", "The Lidl login has run out.");
		}
		if (login) store.keep({ ...login, renewedAt: at, expiredAt: null });
		logger.info("Lidl login renewed");
	}

	// One walk at a time, shared by every call that needs it.
	async function renew(id: string, usedToken: string | null): Promise<void> {
		if (renewal?.id !== id) {
			const token = tokenOf(id);
			// Another call or process renewed it while this one's request was out.
			if (token !== null && token !== usedToken) return;
			const done = walkAndRecord(id).finally(() => {
				if (renewal?.done === done) renewal = null;
			});
			renewal = { id, done };
		}
		await renewal.done;
	}

	async function get(url: URL, headers?: Record<string, string>): Promise<LidlAnswer> {
		const id = requireLogin();
		const jar = jarOf(id);
		// A renewal under way is about to replace the token.
		if (renewal?.id === id) await renewal.done;
		const usedToken = tokenOf(id);
		const answer = await http.send({ url, jar, headers });
		if (!asksForLogin(answer)) return answer;
		await renew(id, usedToken);
		const second = await http.send({ url, jar, headers });
		if (!asksForLogin(second)) return second;
		throw new LidlLoginError("expired", "Lidl does not accept the login even after renewing it.");
	}

	async function getJson<S extends z.ZodType>(
		path: string,
		params: Record<string, string>,
		schema: S,
	): Promise<z.infer<S>> {
		const answer = await get(shopUrl(path, params));
		if (answer.status !== 200) {
			throw new LidlError(`Lidl did not give what was asked for (HTTP ${answer.status}).`);
		}
		const parsed = schema.safeParse(parseJson(answer.body));
		if (parsed.success) return parsed.data;
		const where = parsed.error.issues
			.map((issue) => issue.path.join(".") || "all of it")
			.join(", ");
		throw new LidlError(
			`Lidl answered in a form Muona does not know (${where}); Muona needs an update.`,
		);
	}

	async function write(
		method: "POST" | "DELETE",
		path: string,
		params: Record<string, string>,
	): Promise<LidlAnswer> {
		const { token } = await getJson(TOKEN_PATH, {}, TokenSchema);
		const id = requireLogin();
		const authorization = `Bearer ${token}`;
		const issued = await get(shopUrl(CSRF_PATH), { authorization });
		const url = shopUrl(path, params);
		const csrf = cookieValue(current(id)?.cookies ?? [], CSRF_COOKIE, url, now());
		if (issued.status >= 300 || csrf === null) {
			throw new LidlError("Lidl gave no permission to change anything. Nothing was changed.");
		}
		return http.send({
			url,
			jar: jarOf(id),
			method,
			headers: { authorization, "x-csrf-token": csrf },
		});
	}

	async function probe(): Promise<LidlProbe> {
		try {
			await getJson(TOKEN_PATH, {}, TokenSchema);
			return { loggedIn: true, renewedAt: store.load()?.renewedAt ?? null };
		} catch (err) {
			if (!(err instanceof LidlError)) throw err;
			if (err instanceof LidlLoginError) {
				return { loggedIn: false, reason: err.reason, error: err.message };
			}
			const reason =
				err instanceof LidlRefusedError
					? "refused"
					: err instanceof LidlNoAnswerError
						? "no_answer"
						: "unknown_answer";
			return { loggedIn: null, reason, error: err.message };
		}
	}

	async function adopt(offered: LidlCookie[]): Promise<void> {
		const cookies = offered.flatMap((cookie) => {
			const parsed = LidlCookieSchema.safeParse(cookie);
			return parsed.success && isLidlCookie(parsed.data) ? [parsed.data] : [];
		});
		let jar = withoutToken(cookies);
		// The walk proves the login at accounts.lidl.com, which is what lasts: a
		// live token alone would work for half an hour.
		const token = await walkLogin(http, {
			header: (url) => cookieHeader(jar, url, now()),
			take(url, setCookies) {
				jar = withSetCookies(jar, setCookies, url, now());
			},
		});
		if (token === null) {
			throw new LidlLoginError(
				"not_accepted",
				"Lidl did not accept this login: it is not finished or has already run out.",
			);
		}
		const renewedAt = new Date(now()).toISOString();
		store.save({ id: randomUUID(), renewedAt, expiredAt: null, cookies: jar });
		logger.info({ cookies: jar.length }, "Lidl login adopted");
	}

	return { hasLogin: store.exists, getJson, write, probe, adopt };
}

const sessions = new Map<string, LidlSession>();
// Shared by the accounts, since they ask from the same address.
let sharedHttp: LidlHttp | null = null;

export function lidlSession(account: string): LidlSession {
	const known = sessions.get(account);
	if (known) return known;
	sharedHttp ??= createLidlHttp();
	const session = createLidlSession({ account, http: sharedHttp });
	sessions.set(account, session);
	return session;
}

// Tests put a fake Lidl behind every session.
export function resetLidlSessions(http: LidlHttp | null = null): void {
	sessions.clear();
	sharedHttp = http;
}

export const hasLidlLogin = (account: string): boolean => lidlSession(account).hasLogin();

// Takes over a login a human made in a browser: `cookies` are that browser's
// for www.lidl.fi and accounts.lidl.com, others are left out. Tries the login
// first; one that does not work throws, and an earlier saved one stays.
export async function adoptLidlSession(account: string, cookies: LidlCookie[]): Promise<void> {
	await lidlSession(findAccount(account).key).adopt(cookies);
}
