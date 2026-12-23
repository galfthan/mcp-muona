// One request to Lidl at a time and not in haste, with every answer bounded in
// time and size. Follows no redirect: session.ts decides about each.

import { logger } from "../logger.ts";
import { isLidlUrl } from "./cookies.ts";
import { LidlError, LidlNoAnswerError, LidlRefusedError } from "./errors.ts";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

// Says what we are. Never made to look like a browser or Lidl's app.
export const USER_AGENT = "mcp-muona (personal use)";
const TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 3 * 1024 * 1024;
const REQUEST_GAP_MS = 400;
const REFUSED_PAUSE_MS = 15 * 60_000;
const MAX_REFUSED_PAUSE_MS = 24 * 60 * 60_000;

// Where a request's cookies come from and a response's go.
export type Jar = {
	header(url: URL): string;
	take(url: URL, setCookies: string[]): void;
};

export type LidlRequest = {
	url: URL;
	jar: Jar;
	method?: "GET" | "POST" | "DELETE";
	headers?: Record<string, string>;
};

export type LidlAnswer = { status: number; url: URL; location: URL | null; body: string };

export type LidlHttp = { send(request: LidlRequest): Promise<LidlAnswer> };

export type LidlHttpOptions = { fetchFn?: Fetch; gapMs?: number; now?: () => number };

async function readBody(res: Response): Promise<string> {
	if (!res.body) return "";
	const decoder = new TextDecoder();
	let text = "";
	let size = 0;
	for await (const chunk of res.body) {
		size += chunk.byteLength;
		if (size > MAX_BODY_BYTES) throw new LidlError("Lidl's answer was too large to read.");
		text += decoder.decode(chunk, { stream: true });
	}
	return text + decoder.decode();
}

function locationOf(res: Response, url: URL): URL | null {
	const location = res.headers.get("location");
	return location === null ? null : URL.parse(location, url.href);
}

function pauseAfterRefusal(res: Response, now: number): number {
	const retryAfter = Number(res.headers.get("retry-after"));
	const wanted = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0;
	return now + Math.min(Math.max(wanted, REFUSED_PAUSE_MS), MAX_REFUSED_PAUSE_MS);
}

export function createLidlHttp(options: LidlHttpOptions = {}): LidlHttp {
	const { fetchFn = fetch, gapMs = REQUEST_GAP_MS, now = Date.now } = options;
	let queue: Promise<unknown> = Promise.resolve();
	let refusedUntil = 0;

	async function request({ url, jar, method = "GET", headers }: LidlRequest): Promise<LidlAnswer> {
		if (!isLidlUrl(url)) throw new LidlError("Refused to send a Lidl request to another host.");
		if (now() < refusedUntil) {
			const minutes = Math.ceil((refusedUntil - now()) / 60_000);
			throw new LidlRefusedError(
				`Lidl refused Muona's requests, so Muona asks nothing for another ${minutes} min.`,
			);
		}
		const cookie = jar.header(url);
		let res: Response;
		let body: string;
		try {
			res = await fetchFn(url.href, {
				method,
				redirect: "manual",
				headers: {
					"user-agent": USER_AGENT,
					accept: "application/json, text/html;q=0.9",
					"accept-language": "fi-FI",
					...headers,
					...(cookie ? { cookie } : {}),
				},
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			// Before the body: a cut answer has renewed the cookies all the same.
			jar.take(url, res.headers.getSetCookie());
			body = await readBody(res);
		} catch (err) {
			if (err instanceof LidlError) throw err;
			// The cause is left out: its text can hold the address with a login code.
			const timedOut = err instanceof Error && err.name === "TimeoutError";
			throw new LidlNoAnswerError(
				`Lidl does not answer (${timedOut ? "timed out" : "connection failed"}). Try again later.`,
			);
		}
		const { status } = res;
		if (status === 429 || (status === 403 && method === "GET")) {
			refusedUntil = pauseAfterRefusal(res, now());
			logger.warn({ status, host: url.hostname }, "Lidl refused a request; pausing");
			throw new LidlRefusedError(
				`Lidl refused the request (HTTP ${status}). Muona stops asking for a while; do not retry now.`,
			);
		}
		if (status >= 500) {
			throw new LidlNoAnswerError(`Lidl does not answer (HTTP ${status}). Try again later.`);
		}
		return { status, url, location: locationOf(res, url), body };
	}

	return {
		send(req) {
			const answer = queue.then(() => request(req));
			queue = answer.then(
				() => Bun.sleep(gapMs),
				() => Bun.sleep(gapMs),
			);
			return answer;
		},
	};
}
