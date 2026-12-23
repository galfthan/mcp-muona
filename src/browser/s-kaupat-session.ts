// The logged-in side of s-kaupat.fi: its access/refresh token pair and the
// GraphQL calls made with it. The product search in s-kaupat.ts needs no login
// and shares nothing with this.
//
// S-kaupat uses the same S-tunnus as S-Etukortti, so a login is a silent flow
// through the S-group session: its gate, IdP lease, relogin block and handover
// to a human apply. Nothing here types a code or answers a captcha.
//
// One instance per S-ryhmä account; everything it owns (tokens, cooldown) is
// passed in or lives in the closure. It writes nothing to the database.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import { accountLogger } from "../logger.ts";
import { resolveDbPath } from "../store/receipts-db.ts";
import {
	type CallbackExchange,
	type CallbackFlowTarget,
	RELOGIN_COOLDOWN_MS,
	remainingMinutes,
	type SilentIdpFlowOutcome,
	sGroupAccount,
} from "./s-group/index.ts";

const ORIGIN = "https://www.s-kaupat.fi";
const API_URL = "https://api.s-kaupat.fi/";
const API_TIMEOUT = 20_000;
const STORAGE_KEY = "session-storage";

const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const LOGIN_HINT =
	"The human must finish the S-Etukortti login with the s_etukortti_login_* tools, which " +
	"revives the S-tunnus login; then call get_open_orders again.";

export type SKaupatLoginReason =
	"needs_human" | "login_in_progress" | "no_saved_email" | "flow_failed" | "cooling_down";

export class SKaupatLoginError extends Error {
	readonly reason: SKaupatLoginReason;
	// Only a human login moves this on; the others pass by themselves.
	readonly needsLogin: boolean;

	constructor(reason: SKaupatLoginReason, detail: string) {
		const needsLogin =
			reason === "needs_human" || reason === "login_in_progress" || reason === "no_saved_email";
		super(needsLogin ? `${detail} ${LOGIN_HINT}` : detail);
		this.name = "SKaupatLoginError";
		this.reason = reason;
		this.needsLogin = needsLogin;
	}
}

const TokensSchema = z.object({
	accessToken: z.string().min(1),
	refreshToken: z.string().min(1).nullable(),
});
export type SKaupatTokens = z.infer<typeof TokensSchema>;

export interface SKaupatTokenStore {
	// Always the stored value: another process may have renewed it.
	load(): SKaupatTokens | null;
	save(tokens: SKaupatTokens | null): void;
}

// Beside the purchase database, so an installation that keeps its data
// elsewhere needs no second setting.
function tokenPath(account: string): string {
	const db = resolveDbPath();
	const dir = db === ":memory:" ? join(import.meta.dirname, "..", "..", "data") : dirname(db);
	return join(
		dir,
		account === MAIN_ACCOUNT ? "s-kaupat-tokens.json" : `s-kaupat-tokens-${account}.json`,
	);
}

// Equivalent to a live login, hence 0600 like the browser profile. Unlike the
// S-ostoslista file it holds nothing that a new login cannot replace, so an
// unreadable file only means logged out, and a failed write costs one login
// after the next restart.
export function fileTokenStore(account: string): SKaupatTokenStore {
	const logger = accountLogger(account);
	const path = () => tokenPath(account);
	let unsaved: SKaupatTokens | null = null;
	return {
		load() {
			if (unsaved) return unsaved;
			try {
				if (!existsSync(path())) return null;
				return TokensSchema.nullable().parse(JSON.parse(readFileSync(path(), "utf8")));
			} catch {
				// The error is left out: a JSON error can quote the file's content.
				logger.warn({ path: path() }, "S-kaupat token file unreadable; treated as logged out");
				return null;
			}
		},
		save(tokens) {
			unsaved = null;
			try {
				mkdirSync(dirname(path()), { recursive: true });
				const tmp = `${path()}.${process.pid}.tmp`;
				writeFileSync(tmp, JSON.stringify(tokens), { mode: 0o600 });
				chmodSync(tmp, 0o600);
				renameSync(tmp, path());
			} catch (err) {
				unsaved = tokens;
				logger.warn({ err }, "Could not store the S-kaupat tokens; keeping them in memory");
			}
		},
	};
}

const StoredSessionSchema = z.object({
	state: z.object({
		authTokens: z.object({
			accessToken: z.string().min(1),
			refreshToken: z.string().min(1).nullish(),
		}),
	}),
});

// Reads the login out of the page's own `session-storage` value.
export function parseStoredSession(stored: string): SKaupatTokens | null {
	let json: unknown;
	try {
		json = JSON.parse(stored);
	} catch {
		return null;
	}
	const parsed = StoredSessionSchema.safeParse(json);
	if (!parsed.success) return null;
	const { accessToken, refreshToken } = parsed.data.state.authTokens;
	return { accessToken, refreshToken: refreshToken ?? null };
}

const EnvelopeSchema = z.object({
	data: z.unknown().optional(),
	errors: z
		.array(
			z.object({
				extensions: z
					.object({ code: z.string().nullish(), errorType: z.string().nullish() })
					.nullish(),
			}),
		)
		.nullish(),
});
type Answer = { status: number; envelope: z.infer<typeof EnvelopeSchema> | null };

const UNAUTHENTICATED_CODES = new Set(["UNAUTHENTICATED", "http_401"]);

function isUnauthorized({ status, envelope }: Answer): boolean {
	if (status === 401) return true;
	return (envelope?.errors ?? []).some((e) => UNAUTHENTICATED_CODES.has(e.extensions?.code ?? ""));
}

// Codes only: the message of a GraphQL error may quote what was asked for.
function errorCodes(envelope: Answer["envelope"]): string[] {
	return (envelope?.errors ?? []).map(
		(e) => e.extensions?.errorType ?? e.extensions?.code ?? "unknown",
	);
}

export const REFRESH_TOKENS_QUERY = `query GetRemoteAuthenticationTokens($refreshToken: String) {
	authTokens(refreshToken: $refreshToken) { accessToken refreshToken }
}`;
const RefreshDataSchema = z.object({
	authTokens: z
		.object({ accessToken: z.string().min(1), refreshToken: z.string().min(1) })
		.nullable(),
});

export interface SKaupatSession {
	// Sends one read. Renews the tokens, or logs in silently, when the API says
	// they are no longer good; at most once each per call.
	query<S extends z.ZodType>(
		document: string,
		variables: Record<string, unknown>,
		schema: S,
	): Promise<z.infer<S>>;
}

export type SKaupatSessionDeps = {
	account: string;
	tokens: SKaupatTokenStore;
	runFlow(target: CallbackFlowTarget): Promise<SilentIdpFlowOutcome>;
	now(): number;
	fetch(url: string, init: RequestInit): Promise<Response>;
};

export function createSKaupatSession(deps: SKaupatSessionDeps): SKaupatSession {
	const { tokens, now } = deps;
	const logger = accountLogger(deps.account);
	let loginInFlight: Promise<void> | null = null;
	let refreshInFlight: Promise<boolean> | null = null;
	let failures = { count: 0, until: 0 };

	async function post(
		document: string,
		variables: Record<string, unknown>,
		accessToken: string | null,
	): Promise<Answer> {
		const res = await deps.fetch(API_URL, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"accept-language": "fi",
				"x-client-name": "skaupat-web",
				"x-client-version": "production-muona",
				Origin: ORIGIN,
				Referer: `${ORIGIN}/`,
				// The bare token: this API takes no "Bearer" prefix.
				...(accessToken ? { authorization: accessToken } : {}),
			},
			body: JSON.stringify({ operationName: operationName(document), query: document, variables }),
			signal: AbortSignal.timeout(API_TIMEOUT),
		});
		const body: unknown = await res.json().catch(() => null);
		const parsed = EnvelopeSchema.safeParse(body);
		return { status: res.status, envelope: parsed.success ? parsed.data : null };
	}

	const target: CallbackFlowTarget = {
		startUrl: `${ORIGIN}/tilaus/historia`,
		isCallback: (url) => new URL(url).origin === ORIGIN,
		webApp: {
			button: "Kirjaudu sisään",
			overlays: ["#usercentrics-root", "#usercentrics-cmp-ui"],
			storageKey: STORAGE_KEY,
			isLoggedIn: (stored) => parseStoredSession(stored) !== null,
		},
		async exchangeCallback(_url, stored) {
			logger.info("S-kaupat login: landing from a handed-over human login");
			return accept(stored);
		},
	};

	function accept(stored: string | undefined): CallbackExchange {
		const received = stored === undefined ? null : parseStoredSession(stored);
		if (!received) {
			logger.warn("S-kaupat login: the page came back without a login");
			return { ok: false, detail: "s-kaupat.fi came back without a login" };
		}
		tokens.save(received);
		// Lifts the cooldown; only an answered call ends the row of failures.
		failures.until = 0;
		logger.info(
			{ refreshable: received.refreshToken !== null },
			"S-kaupat login succeeded, tokens stored",
		);
		return { ok: true };
	}

	// Doubles from the relogin's cooldown up to a day: a dashboard that polls
	// would otherwise drive the login page all day while it is broken, and a page
	// Muona no longer recognises may be mailing a code each time.
	function flowFailed(detail: string): SKaupatLoginError {
		const count = failures.count + 1;
		const cooldown = Math.min(RELOGIN_COOLDOWN_MS * 2 ** (count - 1), MAX_COOLDOWN_MS);
		failures = { count, until: now() + cooldown };
		logger.warn(
			{ detail, failures: count, cooldownMinutes: cooldown / 60_000 },
			"S-kaupat automatic login failed, cooling down",
		);
		return new SKaupatLoginError(
			"flow_failed",
			`The automatic S-kaupat login failed: ${detail} Muona tries again after ` +
				`${cooldown / 60_000} minutes at the earliest.`,
		);
	}

	async function runLogin(): Promise<void> {
		if (now() < failures.until) {
			const minutes = remainingMinutes(failures.until, now());
			logger.info({ remainingMinutes: minutes }, "S-kaupat automatic login skipped: cooling down");
			throw new SKaupatLoginError(
				"cooling_down",
				`The last automatic S-kaupat login failed; the next one is allowed in ${minutes} minute(s).`,
			);
		}
		logger.info("S-kaupat login: starting the silent SSO flow");
		let outcome: SilentIdpFlowOutcome;
		try {
			outcome = await deps.runFlow(target);
		} catch (err) {
			throw flowFailed(`${err instanceof Error ? err.message : String(err)}.`);
		}
		switch (outcome.kind) {
			case "callback": {
				const result = accept(outcome.stored);
				if (!result.ok) throw flowFailed(`${result.detail}.`);
				return;
			}
			case "needs_human":
				throw new SKaupatLoginError("needs_human", outcome.detail);
			case "declined":
				if (outcome.reason === "login_in_progress" || outcome.reason === "no_saved_email") {
					throw new SKaupatLoginError(outcome.reason, outcome.detail);
				}
				throw new SKaupatLoginError("needs_human", outcome.detail);
			case "failed":
				throw flowFailed(outcome.detail);
		}
	}

	function login(): Promise<void> {
		loginInFlight ??= runLogin().finally(() => {
			loginInFlight = null;
		});
		return loginInFlight;
	}

	// False when the refresh token is dead, so only a login helps. A network
	// error or an answer of an unknown kind throws and keeps the tokens.
	async function runRefresh(refreshToken: string): Promise<boolean> {
		logger.info("Refreshing the S-kaupat tokens");
		const { status, envelope } = await post(REFRESH_TOKENS_QUERY, { refreshToken }, null);
		const codes = errorCodes(envelope);
		const parsed = RefreshDataSchema.safeParse(envelope?.data);
		if (parsed.success && parsed.data.authTokens) {
			tokens.save(parsed.data.authTokens);
			logger.info(
				{ rotated: parsed.data.authTokens.refreshToken !== refreshToken },
				"S-kaupat tokens refreshed",
			);
			return true;
		}
		const ended =
			codes.length > 0
				? codes.every((code) => code === "RefreshTokenExpiredError")
				: parsed.success;
		if (!ended) {
			logger.warn({ status, codes }, "S-kaupat token refresh failed; keeping the tokens");
			throw new Error(`S-kaupat token refresh failed (HTTP ${status}); try again later.`);
		}
		// Dropped, so that calls made before the next login do not ask again.
		tokens.save(null);
		logger.info("S-kaupat refresh token expired; a new login is needed");
		return false;
	}

	async function renew(used: SKaupatTokens): Promise<SKaupatTokens | null> {
		const stored = tokens.load();
		// Another caller or process renewed them while this call was out.
		if (stored && stored.accessToken !== used.accessToken) return stored;
		if (!used.refreshToken) return null;
		refreshInFlight ??= runRefresh(used.refreshToken).finally(() => {
			refreshInFlight = null;
		});
		if (await refreshInFlight) return tokens.load();
		return null;
	}

	async function loggedInTokens(): Promise<SKaupatTokens> {
		await login();
		const fresh = tokens.load();
		if (!fresh) throw new Error("S-kaupat login succeeded but left no tokens");
		return fresh;
	}

	return {
		async query(document, variables, schema) {
			const op = operationName(document);
			const started = now();
			const known = tokens.load();
			let current = known ?? (await loggedInTokens());
			let answer = await post(document, variables, current.accessToken);
			if (known && isUnauthorized(answer)) {
				logger.info({ op, status: answer.status }, "S-kaupat call unauthorized, renewing tokens");
				const renewed = await renew(current);
				if (renewed) {
					current = renewed;
					answer = await post(document, variables, current.accessToken);
				}
				if (isUnauthorized(answer)) {
					current = await loggedInTokens();
					answer = await post(document, variables, current.accessToken);
				}
			}
			if (isUnauthorized(answer)) throw flowFailed("s-kaupat.fi refused the new login.");
			failures.count = 0;
			const { status, envelope } = answer;
			const codes = errorCodes(envelope);
			if (status !== 200 || envelope?.data == null) {
				logger.warn({ op, status, codes }, "S-kaupat call failed");
				throw new Error(
					`S-kaupat ${op} failed: HTTP ${status}, errors: ${codes.join(", ") || "none"}`,
				);
			}
			if (codes.length > 0) logger.warn({ op, codes }, "S-kaupat returned data with errors");
			const parsed = schema.safeParse(envelope.data);
			if (!parsed.success) {
				const where = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
				throw new Error(
					`S-kaupat ${op} answered in a form Muona does not know (${where}); Muona needs an update.`,
				);
			}
			logger.info({ op, status, ms: now() - started }, "S-kaupat GraphQL call");
			return parsed.data;
		},
	};
}

function operationName(document: string): string {
	const name = /^query (\w+)/.exec(document)?.[1];
	// Orders, cart, profile and cards are never changed from here.
	if (!name) throw new Error("S-kaupat calls are reads only: the document must be a named query");
	return name;
}

const sessions = new Map<string, SKaupatSession>();

// One per account and process: its cooldown and logins in flight are in memory.
export function sKaupatSession(account: string): SKaupatSession {
	const existing = sessions.get(account);
	if (existing) return existing;
	const { session } = sGroupAccount(account);
	const fresh = createSKaupatSession({
		account,
		tokens: fileTokenStore(account),
		runFlow: (target) => session.runSilentIdpFlow("skaupat", target),
		now: () => Date.now(),
		fetch: (url, init) => fetch(url, init),
	});
	sessions.set(account, fresh);
	return fresh;
}
