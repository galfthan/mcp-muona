import { expect, test } from "bun:test";
import { cachedForAMinute } from "./minute-cache.ts";

test("reuses an answer for a minute, and says when it was fetched", async () => {
	let time = Date.parse("2026-07-20T12:00:00Z");
	const asked: string[] = [];
	const read = cachedForAMinute(
		async (key) => {
			asked.push(key);
			return asked.length;
		},
		() => time,
	);
	await Promise.all([read("a"), read("a")]);
	time += 59_000;
	expect(await read("a")).toEqual({ value: 1, fetchedAt: "2026-07-20T15:00:00+03:00" });
	time += 1_000;
	expect(await read("a")).toEqual({ value: 2, fetchedAt: "2026-07-20T15:01:00+03:00" });
	await read("b");
	expect(asked).toEqual(["a", "a", "b"]);
});

test("asks again after a failure", async () => {
	let asked = 0;
	const read = cachedForAMinute(async () => {
		if (++asked === 1) throw new Error("HTTP 502");
		return "ok";
	});
	await expect(read("a")).rejects.toThrow("HTTP 502");
	expect((await read("a")).value).toBe("ok");
});
