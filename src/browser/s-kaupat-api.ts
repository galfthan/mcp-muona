// S-kaupat's GraphQL endpoint, with or without a login. Named queries only:
// orders, cart, slot reservations, profile and cards are never changed.

import * as z from "zod/v4";

export const ORIGIN = "https://www.s-kaupat.fi";
const API_URL = "https://api.s-kaupat.fi/";
const API_TIMEOUT = 20_000;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const EnvelopeSchema = z.object({
	data: z.record(z.string(), z.unknown()).nullish(),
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
type Envelope = z.infer<typeof EnvelopeSchema>;
export type Answer = { status: number; envelope: Envelope | null };

export function operationName(document: string): string {
	const name = /^query (\w+)/.exec(document)?.[1];
	if (!name) throw new Error("S-kaupat calls are reads only: the document must be a named query");
	return name;
}

export async function post(
	fetchFn: Fetch,
	document: string,
	variables: Record<string, unknown>,
	accessToken: string | null,
): Promise<Answer> {
	const res = await fetchFn(API_URL, {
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

const UNAUTHENTICATED_CODES = new Set(["UNAUTHENTICATED", "http_401"]);

// One field refused inside an answer is not a dead login: a new one would not
// open it either.
export function isUnauthorized({ status, envelope }: Answer): boolean {
	if (status === 401) return true;
	if (Object.values(envelope?.data ?? {}).some((value) => value !== null)) return false;
	return (envelope?.errors ?? []).some((e) => UNAUTHENTICATED_CODES.has(e.extensions?.code ?? ""));
}

// Codes only: the message of a GraphQL error may quote what was asked for.
export function errorCodes(envelope: Envelope | null): string[] {
	return (envelope?.errors ?? []).map(
		(e) => e.extensions?.errorType ?? e.extensions?.code ?? "unknown",
	);
}

export function readData<S extends z.ZodType>(
	op: string,
	{ status, envelope }: Answer,
	schema: S,
): z.infer<S> {
	if (status !== 200 || envelope?.data == null) {
		const codes = errorCodes(envelope).join(", ") || "none";
		throw new Error(`S-kaupat ${op} failed: HTTP ${status}, errors: ${codes}`);
	}
	const parsed = schema.safeParse(envelope.data);
	if (parsed.success) return parsed.data;
	const where = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
	throw new Error(
		`S-kaupat ${op} answered in a form Muona does not know (${where}); Muona needs an update.`,
	);
}
