import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	accountName,
	configuredAccounts,
	findAccount,
	forgetAccounts,
	hasSeveralAccounts,
	parseAccounts,
	selectAccounts,
} from "./accounts.ts";
import { sGroup, sGroupAccount } from "./browser/s-group/index.ts";
import { settingsSessionStore } from "./browser/s-group/store.ts";
import { closeSettingsDb, getSetting } from "./store/settings.ts";
import { getSyncCoverage, recordSyncedRange } from "./store/sync-coverage.ts";

const TWO = [
	{ key: "second", name: "Toinen" },
	{ key: "main", name: "Eka" },
];

let dir: string;

beforeEach(() => {
	dir = join(tmpdir(), `muona-accounts-test-${randomUUID()}`);
	mkdirSync(dir);
	process.env.MUONA_DB_PATH = join(dir, "receipts.sqlite");
	forgetAccounts();
});

afterEach(() => {
	closeSettingsDb();
	forgetAccounts();
	rmSync(dir, { recursive: true, force: true });
	delete process.env.MUONA_DB_PATH;
	delete process.env.MUONA_ACCOUNTS_PATH;
});

const configure = (accounts: unknown) =>
	writeFileSync(join(dir, "accounts.json"), JSON.stringify(accounts));

describe("the accounts file", () => {
	test("without one there is only the main account", () => {
		expect(configuredAccounts()).toEqual([{ key: "main", name: "main" }]);
		expect(hasSeveralAccounts()).toBe(false);
	});

	test("is read from beside the purchase database, the main account first", () => {
		configure(TWO);
		expect(configuredAccounts().map((a) => a.key)).toEqual(["main", "second"]);
		expect(hasSeveralAccounts()).toBe(true);
	});

	test("is found by key or name, whatever the case", () => {
		configure(TWO);
		expect(findAccount("TOINEN").key).toBe("second");
		expect(findAccount(" second ").key).toBe("second");
		expect(() => findAccount("kolmas")).toThrow("The accounts are: Eka, Toinen");
		expect(selectAccounts(undefined)).toHaveLength(2);
		expect(accountName("removed")).toBe("removed");
	});

	test.each(["../x", "a/b", "Second", "", "a.b", "-a", "a b", "ä", "x".repeat(32), "second\n"])(
		"refuses the key %j, which would end up in a path",
		(key) => {
			expect(() => parseAccounts(JSON.stringify([TWO[1], { key, name: "X" }]))).toThrow();
		},
	);

	test("refuses a missing main account, doubles and unknown fields", () => {
		const main = { key: "main", name: "Eka" };
		for (const list of [
			[],
			[{ key: "second", name: "Toinen" }],
			[main, { key: "main", name: "Toinen" }],
			[main, { key: "second", name: "eka" }],
			[main, { key: "second", name: "Main" }],
			[main, { key: "second", name: "Toinen", email: "x" }],
		]) {
			expect(() => parseAccounts(JSON.stringify(list))).toThrow();
		}
	});

	test("a broken file is an error, never silently the main account alone", () => {
		writeFileSync(join(dir, "accounts.json"), "[{");
		expect(() => configuredAccounts()).toThrow("accounts.json");
		process.env.MUONA_ACCOUNTS_PATH = join(dir, "missing.json");
		expect(() => configuredAccounts()).toThrow("missing.json");
	});
});

describe("accounts share nothing", () => {
	beforeEach(() => configure(TWO));

	test("each has one session, and the main one is sGroup", () => {
		expect(sGroupAccount("main").session).toBe(sGroup);
		const second = sGroupAccount("second");
		expect(second.session).not.toBe(sGroup);
		expect(sGroupAccount("second")).toBe(second);
		expect(() => sGroupAccount("third")).toThrow("not a configured account");
	});

	test("login state: email, relogin block and login history", () => {
		const { store } = sGroupAccount("second");
		store.saveEmail("second@example.test");
		store.setReloginBlock("awaiting_otp");
		store.recordLogin("human", Date.parse("2026-11-01T08:00:00Z"));
		expect(settingsSessionStore.getSavedEmail()).toBeNull();
		expect(settingsSessionStore.getReloginBlock()).toBeNull();
		expect(settingsSessionStore.loginAges()?.lastHumanLoginAt).toBeNull();
		expect(sGroup.report().autoRelogin.blockedReason).toBeNull();

		settingsSessionStore.saveEmail("main@example.test");
		settingsSessionStore.clearReloginBlock();
		expect(store.getSavedEmail()).toBe("second@example.test");
		expect(store.getReloginBlock()).toBe("awaiting_otp");
		// The main account keeps the keys existing databases have.
		expect(getSetting("login.email")).toBe("main@example.test");
	});

	test("sync coverage", () => {
		const range = { startDate: "2026-11-01", endDate: "2026-11-01" };
		recordSyncedRange(range, "2026-11-01", new Date("2026-11-01T08:00:00Z"), "second");
		expect(getSyncCoverage()).toBeNull();
		expect(getSyncCoverage("second")).not.toBeNull();
	});
});
