import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetAccounts } from "../accounts.ts";
import { LidlLoginError } from "../lidl/errors.ts";
import { createLidlHttp } from "../lidl/http.ts";
import { fetchLidlReceipts } from "../lidl/receipts.ts";
import { adoptLidlSession, resetLidlSessions } from "../lidl/session.ts";
import { FakeLidl, type FakeReceipt, fakeReceipt } from "../lidl/test-fakes.ts";
import { getLidlSyncProgress, syncLidlReceipts } from "./lidl-sync.ts";
import { closeDb, getReceipt, getStats } from "./receipts-db.ts";
import { closeSettingsDb } from "./settings.ts";
import { getSyncCoverage } from "./sync-coverage.ts";

let dir: string;
let lidl: FakeLidl;

beforeEach(async () => {
	dir = join(tmpdir(), `muona-lidl-sync-test-${randomUUID()}`);
	mkdirSync(dir);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	forgetAccounts();
	lidl = new FakeLidl();
	resetLidlSessions(createLidlHttp({ fetchFn: lidl.fetch, gapMs: 0 }));
	await adoptLidlSession("main", lidl.cookies());
	lidl.requests = [];
});

afterEach(() => {
	resetLidlSessions();
	closeDb();
	closeSettingsDb();
	forgetAccounts();
	rmSync(dir, { recursive: true, force: true });
	delete process.env.MUONA_DB_PATH;
});

// Newest first, one a day back from the end of 2026-06.
const history = (count: number): FakeReceipt[] =>
	Array.from({ length: count }, (_, i) => {
		const day = new Date(Date.UTC(2026, 5, 30 - i)).toISOString().slice(0, 10);
		return fakeReceipt(`T${count - i}`, day, 1.5);
	});

const pagesRead = () =>
	lidl.requests.flatMap((request) => /page=(\d+)/.exec(request)?.[1] ?? []).map(Number);
const detailsRead = () => lidl.requests.filter((request) => request.includes("/tickets/")).length;
const lidlCount = () => getStats(undefined, "lidl");

async function sync(options: Parameters<typeof syncLidlReceipts>[0] = {}) {
	lidl.requests = [];
	return syncLidlReceipts(options);
}

test("stores receipts under their own ids, with their lines and Finnish time", async () => {
	lidl.receipts = history(1);
	expect(await sync()).toEqual({
		summariesUpserted: 1,
		detailsFetched: 1,
		parserMismatches: [],
		errors: [],
		historyComplete: true,
	});
	expect(getReceipt("lidl-T1")).toMatchObject({
		chain: "lidl",
		account: "main",
		placeOfBusinessName: "Lidl Testilä",
		transactionStart: "2026-06-30T13:15:48+03:00",
		totalAmount: 1.5,
		parserOk: true,
		items: [{ name: "Testituote T1", total: 1.5 }],
	});
	expect(getLidlSyncProgress().at).not.toBeNull();
	expect(getSyncCoverage()).toBeNull();
});

test("an up-to-date history costs one page and no details", async () => {
	lidl.receipts = history(25);
	await sync();
	expect(lidlCount()).toMatchObject({ receiptCount: 25, itemCount: 25 });
	await sync();
	expect(pagesRead()).toEqual([1]);
	expect(detailsRead()).toBe(0);

	lidl.receipts = [fakeReceipt("NEW", "2026-07-02", 3), ...lidl.receipts];
	await sync();
	expect(pagesRead()).toEqual([1, 2]);
	expect(detailsRead()).toBe(1);
});

describe("a long history", () => {
	test("comes in shares, each going on where the last one stopped", async () => {
		lidl.receipts = history(47);
		expect(await sync({ maxDetails: 22 })).toMatchObject({ historyComplete: false });
		expect(lidlCount()).toMatchObject({ itemCount: 22 });
		// Newest first.
		expect(getReceipt("lidl-T47")?.rawText).toBeTruthy();

		// New receipts meanwhile push the old ones to later pages.
		lidl.receipts = [fakeReceipt("N2", "2026-07-02", 3), ...lidl.receipts];
		expect(await sync({ maxDetails: 22 })).toMatchObject({ historyComplete: false });
		expect(getReceipt("lidl-N2")?.rawText).toBeTruthy();
		expect(await sync({ maxDetails: 22 })).toMatchObject({ historyComplete: true });
		expect(lidlCount()).toMatchObject({ receiptCount: 48, itemCount: 48 });
		expect(pagesRead()).toEqual([1, 5]);
	});

	test("goes on over a bounded number of pages too", async () => {
		lidl.receipts = history(35);
		let runs = 0;
		while (!(await sync({ maxPages: 2 })).historyComplete) runs += 1;
		expect(runs).toBeLessThan(5);
		expect(lidlCount()).toMatchObject({ itemCount: 35 });
	});
});

test("new receipts behind a run that broke off are not skipped", async () => {
	lidl.receipts = history(12);
	await sync();
	const fresh = Array.from({ length: 15 }, (_, i) => fakeReceipt(`N${i}`, "2026-07-20", 2));
	lidl.receipts = [...fresh, ...lidl.receipts];
	lidl.intercept = (_method, url) =>
		url.searchParams.get("page") === "2" ? new Response("", { status: 502 }) : null;
	await expect(sync()).rejects.toThrow("does not answer");
	expect(lidlCount()).toMatchObject({ itemCount: 22 });
	lidl.intercept = () => null;
	expect(await sync()).toMatchObject({ historyComplete: true });
	expect(lidlCount()).toMatchObject({ receiptCount: 27, itemCount: 27 });
});

describe("a receipt that cannot be read right", () => {
	test("is stored and marked when its lines do not add up", async () => {
		const [receipt] = history(1);
		if (receipt) lidl.receipts = [{ ...receipt, totalAmount: 99 }];
		expect(await sync()).toMatchObject({
			parserMismatches: [{ receiptId: "lidl-T1", apiTotal: 99, parsedTotal: 1.5 }],
		});
		expect(getReceipt("lidl-T1")).toMatchObject({ parserOk: false, totalAmount: 99 });
		expect(lidlCount()).toMatchObject({ parserMismatchCount: 1 });
	});

	test("keeps its total, is tried again for 14 days and holds nothing up", async () => {
		lidl.receipts = history(3).map((r) => (r.id === "T2" ? { ...r, html: null } : r));
		expect(await sync()).toMatchObject({
			detailsFetched: 2,
			errors: [{ receiptId: "lidl-T2" }],
			historyComplete: true,
		});
		expect(getReceipt("lidl-T2")).toMatchObject({ totalAmount: 1.5, rawText: null });
		await sync();
		expect(detailsRead()).toBe(1);
		await sync({ now: new Date(Date.now() + 15 * 86_400_000) });
		expect(detailsRead()).toBe(0);
	});
});

test("a silent Lidl ends the run instead of failing on every receipt", async () => {
	lidl.receipts = history(9);
	lidl.intercept = (_method, url) =>
		url.pathname.includes("/tickets/") ? new Response("", { status: 503 }) : null;
	await expect(sync()).rejects.toThrow("does not answer");
	expect(detailsRead()).toBe(3);
});

test("a login that runs out ends the run at once", async () => {
	lidl.receipts = history(9);
	lidl.intercept = (_method, url) => {
		if (url.pathname.endsWith("/T8")) {
			lidl.ssoAlive = false;
			lidl.expireToken();
		}
		return null;
	};
	await expect(sync()).rejects.toBeInstanceOf(LidlLoginError);
	expect(lidlCount()).toMatchObject({ receiptCount: 9, itemCount: 1 });
});

test("listing a period reads only the pages it needs", async () => {
	lidl.receipts = history(35);
	const found = await fetchLidlReceipts("2026-06-15", "2026-06-20");
	expect(found.map((r) => r.receiptId)).toEqual(
		["T25", "T24", "T23", "T22", "T21", "T20"].map((id) => `lidl-${id}`),
	);
	expect(pagesRead()).toEqual([1, 2]);
	expect(getStats().receiptCount).toBe(0);
});
