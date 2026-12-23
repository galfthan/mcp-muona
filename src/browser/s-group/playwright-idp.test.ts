import { describe, expect, test } from "bun:test";
import { APP_COOKIE_DOMAIN, clearStoredLoginScript } from "./playwright-idp.ts";

// Forcing a login through the IdP drops only the app's cookies: losing the
// tunnistus.s-ryhma.fi ones would end the very SSO session silent logins ride.
describe("APP_COOKIE_DOMAIN", () => {
	test("matches s-etukortti.fi and its subdomains, with or without the leading dot", () => {
		for (const domain of ["s-etukortti.fi", ".s-etukortti.fi", "api.s-etukortti.fi"]) {
			expect(APP_COOKIE_DOMAIN.test(domain)).toBe(true);
		}
	});

	test("never matches the IdP or look-alike domains", () => {
		for (const domain of [
			"tunnistus.s-ryhma.fi",
			".s-ryhma.fi",
			"kirjautuminen.s-ostoslista.fi",
			"evil-s-etukortti.fi",
			"s-etukortti.fi.example.com",
		]) {
			expect(APP_COOKIE_DOMAIN.test(domain)).toBe(false);
		}
	});
});

// Runs on every page of the flow, so it must not wipe the login it waits for.
describe("clearStoredLoginScript", () => {
	function fakeStorage(entries: Record<string, string>) {
		const map = new Map(Object.entries(entries));
		return {
			map,
			getItem: (key: string) => map.get(key) ?? null,
			setItem: (key: string, value: string) => map.set(key, value),
			removeItem: (key: string) => map.delete(key),
		};
	}
	const script = clearStoredLoginScript("https://app.example", "login");
	const run = new Function("location", "localStorage", "sessionStorage", script);

	test("clears a stale login once and keeps the one stored after it", () => {
		const local = fakeStorage({ login: "stale", other: "kept" });
		const session = fakeStorage({});
		run({ origin: "https://app.example" }, local, session);
		expect([...local.map]).toEqual([["other", "kept"]]);
		local.setItem("login", "new");
		run({ origin: "https://app.example" }, local, session);
		expect(local.getItem("login")).toBe("new");
	});

	test("leaves other sites of the flow alone", () => {
		const local = fakeStorage({ login: "theirs" });
		run({ origin: "https://idp.example" }, local, fakeStorage({}));
		expect(local.getItem("login")).toBe("theirs");
	});
});
