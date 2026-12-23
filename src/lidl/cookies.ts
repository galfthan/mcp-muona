// The cookies of one Lidl login. They are the login, so nothing here logs them
// or puts them in an error.

import * as z from "zod/v4";

export const SHOP_HOST = "www.lidl.fi";
export const ACCOUNTS_HOST = "accounts.lidl.com";
const HOSTS: readonly string[] = [SHOP_HOST, ACCOUNTS_HOST];

// Without the leading dot, which marks a cookie its subdomains see too.
const COOKIE_DOMAINS = new Set([SHOP_HOST, "lidl.fi", ACCOUNTS_HOST]);

// In the form browsers' automation tools export them.
export const LidlCookieSchema = z.object({
	domain: z.string(),
	name: z.string().regex(/^[^\s;=,]+$/),
	// What would end the header or add another cookie to it.
	value: z.string().regex(/^[^;\r\n\0]*$/),
	path: z.string().startsWith("/"),
	// Seconds since 1970; zero or less is a session cookie.
	expires: z.number(),
	secure: z.boolean(),
	httpOnly: z.boolean(),
	sameSite: z.string().optional(),
});
export type LidlCookie = z.infer<typeof LidlCookieSchema>;

export function isLidlUrl(url: URL): boolean {
	return (
		url.protocol === "https:" &&
		HOSTS.includes(url.hostname) &&
		url.port === "" &&
		url.username === "" &&
		url.password === ""
	);
}

const isDead = ({ expires }: LidlCookie, nowMs: number) => expires > 0 && expires * 1000 <= nowMs;

export const isLidlCookie = (cookie: LidlCookie): boolean =>
	COOKIE_DOMAINS.has(cookie.domain.replace(/^\./, "").toLowerCase());

function belongsTo(cookie: LidlCookie, url: URL): boolean {
	const domain = cookie.domain.toLowerCase();
	const host = url.hostname;
	const hostMatches = domain.startsWith(".")
		? host === domain.slice(1) || host.endsWith(domain)
		: host === domain;
	const { path } = cookie;
	const pathMatches =
		url.pathname === path || url.pathname.startsWith(path.endsWith("/") ? path : `${path}/`);
	return hostMatches && pathMatches;
}

function cookiesFor(cookies: LidlCookie[], url: URL, nowMs: number): LidlCookie[] {
	if (!isLidlUrl(url)) return [];
	return cookies
		.filter((cookie) => belongsTo(cookie, url) && !isDead(cookie, nowMs))
		.sort((a, b) => b.path.length - a.path.length);
}

export function cookieHeader(cookies: LidlCookie[], url: URL, nowMs: number): string {
	return cookiesFor(cookies, url, nowMs)
		.map(({ name, value }) => `${name}=${value}`)
		.join("; ");
}

export function cookieValue(
	cookies: LidlCookie[],
	name: string,
	url: URL,
	nowMs: number,
): string | null {
	return cookiesFor(cookies, url, nowMs).find((cookie) => cookie.name === name)?.value ?? null;
}

function expiryOf(attributes: Map<string, string>, nowMs: number): number {
	const maxAge = attributes.get("max-age");
	if (maxAge !== undefined && /^-?\d+$/.test(maxAge)) {
		// An already dead cookie, not zero: that would be a session cookie.
		return Number(maxAge) <= 0 ? 1 : Math.floor(nowMs / 1000) + Number(maxAge);
	}
	const at = Date.parse(attributes.get("expires") ?? "");
	return Number.isNaN(at) ? -1 : Math.max(1, Math.floor(at / 1000));
}

function parseSetCookie(header: string, url: URL, nowMs: number): LidlCookie | null {
	const [pair = "", ...rest] = header.split(";");
	const equals = pair.indexOf("=");
	if (equals < 1) return null;
	const attributes = new Map(
		rest.map((part) => {
			const [key = "", ...value] = part.split("=");
			return [key.trim().toLowerCase(), value.join("=").trim()];
		}),
	);
	const domain = attributes.get("domain")?.replace(/^\./, "").toLowerCase();
	const path = attributes.get("path");
	const parsed = LidlCookieSchema.safeParse({
		domain: domain ? `.${domain}` : url.hostname,
		name: pair.slice(0, equals).trim(),
		value: pair.slice(equals + 1).trim(),
		path: path?.startsWith("/") ? path : url.pathname.replace(/\/[^/]*$/, "") || "/",
		expires: expiryOf(attributes, nowMs),
		secure: attributes.has("secure"),
		httpOnly: attributes.has("httponly"),
		...(attributes.has("samesite") ? { sameSite: attributes.get("samesite") } : {}),
	});
	if (!parsed.success || !isLidlCookie(parsed.data)) return null;
	const host = `.${url.hostname}`;
	return domain === undefined || host.endsWith(`.${domain}`) ? parsed.data : null;
}

// One cookie per domain, path and name; the leading dot makes no other cookie
// of it, or an adopted and a renewed authToken would both be sent.
const keyOf = ({ domain, path, name }: LidlCookie) =>
	`${domain.replace(/^\./, "").toLowerCase()} ${path} ${name}`;

// The cookies after a response from `url`; dead ones are gone.
export function withSetCookies(
	cookies: LidlCookie[],
	setCookies: string[],
	url: URL,
	nowMs: number,
): LidlCookie[] {
	const jar = new Map(cookies.map((cookie) => [keyOf(cookie), cookie]));
	for (const header of setCookies) {
		const cookie = parseSetCookie(header, url, nowMs);
		if (cookie) jar.set(keyOf(cookie), cookie);
	}
	return [...jar.values()].filter((cookie) => !isDead(cookie, nowMs));
}
