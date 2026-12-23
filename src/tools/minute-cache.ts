import { inFinnishTime } from "../date-range.ts";

const CACHE_MS = 60_000;

export type Cached<T> = { value: T; fetchedAt: string };

// So that a dashboard may ask as often as it likes. Keeps answers only: a
// failure is asked again, so a login shows at once. Callers at the same time
// share one request.
export function cachedForAMinute<T>(
	fetchValue: (key: string) => Promise<T>,
	now: () => number = Date.now,
): (key: string) => Promise<Cached<T>> {
	const answers = new Map<string, { at: number; answer: Cached<T> }>();
	const inFlight = new Map<string, Promise<Cached<T>>>();

	async function ask(key: string): Promise<Cached<T>> {
		const value = await fetchValue(key);
		const at = now();
		for (const [old, known] of answers) if (at - known.at >= CACHE_MS) answers.delete(old);
		const answer = { value, fetchedAt: inFinnishTime(new Date(at).toISOString()) };
		answers.set(key, { at, answer });
		return answer;
	}

	return (key) => {
		const known = answers.get(key);
		if (known && now() - known.at < CACHE_MS) return Promise.resolve(known.answer);
		const running = inFlight.get(key);
		if (running) return running;
		const asked = ask(key).finally(() => inFlight.delete(key));
		inFlight.set(key, asked);
		return asked;
	};
}
