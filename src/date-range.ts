// Small shared date helpers for default sync ranges. Always computed against
// the Europe/Helsinki calendar regardless of the host's runtime timezone,
// since that's the timezone the S-Etukortti API and its users live in.

export interface HelsinkiDate {
	year: number;
	month: number; // 1-12
	day: number;
}

export function helsinkiToday(): HelsinkiDate {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: "Europe/Helsinki",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(new Date());
	const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
	return { year: get("year"), month: get("month"), day: get("day") };
}

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

export function formatHelsinkiDate({ year, month, day }: HelsinkiDate): string {
	return `${year}-${pad(month)}-${pad(day)}`;
}

// Default sync window used by both the CLI and the sync_receipts MCP tool:
// the 1st of the month two months ago, through today.
export function defaultSyncRange(): { startDate: string; endDate: string } {
	const today = helsinkiToday();
	let year = today.year;
	let month = today.month - 2;
	while (month < 1) {
		month += 12;
		year -= 1;
	}
	return {
		startDate: formatHelsinkiDate({ year, month, day: 1 }),
		endDate: formatHelsinkiDate(today),
	};
}

export function helsinkiTodayDate(): string {
	return formatHelsinkiDate(helsinkiToday());
}

// Calendar arithmetic on YYYY-MM-DD strings; UTC is used only as a
// timezone-free calendar, so DST never shifts the result.
export function shiftDate(date: string, days: number): string {
	const [year, month, day] = date.split("-").map(Number);
	const shifted = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, (day ?? 1) + days));
	return formatHelsinkiDate({
		year: shifted.getUTCFullYear(),
		month: shifted.getUTCMonth() + 1,
		day: shifted.getUTCDate(),
	});
}

// The Helsinki calendar date of an instant.
export function helsinkiDateOf(instant: Date): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: "Europe/Helsinki",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(instant);
}

// The Helsinki day of a stored timestamp. One without an offset is a wall-clock
// time already.
export function finnishDay(timestamp: string): string {
	return /(Z|[+-]\d{2}:?\d{2})$/.test(timestamp.slice(10))
		? helsinkiDateOf(new Date(timestamp))
		: timestamp.slice(0, 10);
}

// An instant with an offset, rewritten to Helsinki time so that nobody reads a
// UTC hour as a Finnish one. Anything else is returned as it is.
export function inFinnishTime(timestamp: string): string {
	const instant = new Date(timestamp);
	if (!/T.*(Z|[+-]\d{2}:?\d{2})$/.test(timestamp) || Number.isNaN(instant.getTime())) {
		return timestamp;
	}
	const parts = new Intl.DateTimeFormat("en-GB", {
		timeZone: "Europe/Helsinki",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		timeZoneName: "longOffset",
	}).formatToParts(instant);
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
	const time = `${get("hour")}:${get("minute")}:${get("second")}`;
	return `${helsinkiDateOf(instant)}T${time}${get("timeZoneName").replace("GMT", "")}`;
}

// A wall-clock time in Finland, given with a wrong offset or none, with its
// right one. Within the hour that autumn repeats it takes the first.
export function wallClockInFinland(timestamp: string): string {
	const wall = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.exec(timestamp)?.[0];
	if (wall === undefined) return timestamp;
	const summer = `${wall}+03:00`;
	return inFinnishTime(summer) === summer ? summer : `${wall}+02:00`;
}
