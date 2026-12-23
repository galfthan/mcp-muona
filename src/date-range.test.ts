import { expect, test } from "bun:test";
import { inFinnishTime, wallClockInFinland } from "./date-range.ts";

test("inFinnishTime turns an instant into Helsinki time, summer and winter", () => {
	expect(inFinnishTime("2026-07-19T21:30:00.000Z")).toBe("2026-07-20T00:30:00+03:00");
	expect(inFinnishTime("2026-12-01T10:00:00+0000")).toBe("2026-12-01T12:00:00+02:00");
});

test("inFinnishTime leaves a wall-clock time and unreadable text alone", () => {
	for (const text of ["2026-12-01T10:00:00", "2026-12-01", "pian"]) {
		expect(inFinnishTime(text)).toBe(text);
	}
});

test("a shop's clock gets Finland's offset, whatever it was marked with", () => {
	expect(wallClockInFinland("2026-07-01T13:15:48+00:00")).toBe("2026-07-01T13:15:48+03:00");
	expect(wallClockInFinland("2026-12-01T00:10:00Z")).toBe("2026-12-01T00:10:00+02:00");
	expect(wallClockInFinland("2026-12-01T00:10:00.123")).toBe("2026-12-01T00:10:00+02:00");
	expect(wallClockInFinland("joskus")).toBe("joskus");
});
