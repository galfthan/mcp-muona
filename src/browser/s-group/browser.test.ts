import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAIN_ACCOUNT } from "../../account.ts";
import { logger } from "../../logger.ts";
import { chromium } from "../chromium.ts";
import { createProfileBrowser, type ProfileBrowser, profileDir } from "./browser.ts";

test("every account has a profile folder of its own", () => {
	const main = profileDir(MAIN_ACCOUNT);
	expect(profileDir("second")).toBe(`${main}-second`);
	expect(profileDir("third")).not.toBe(profileDir("second"));
});

const cookie = (value: string) => ({
	name: "sso",
	value,
	domain: "login.example.test",
	path: "/",
});

// Real Chromium, no network: only its own cookie store is used.
test.skipIf(!existsSync(chromium.executablePath()))(
	"two accounts running at once never see each other's cookies",
	async () => {
		const dir = join(tmpdir(), `muona-profile-test-${randomUUID()}`);
		const main = createProfileBrowser(dir, logger);
		const second = createProfileBrowser(`${dir}-second`, logger);
		const values = async ({ getContext }: ProfileBrowser) =>
			(await (await getContext()).cookies()).map(({ value }) => value);
		try {
			await (await main.getContext()).addCookies([cookie("main")]);
			expect(await values(second)).toEqual([]);
			await (await second.getContext()).addCookies([cookie("second")]);
			expect(await values(main)).toEqual(["main"]);
			expect(await values(second)).toEqual(["second"]);
		} finally {
			await main.close();
			await second.close();
			for (const profile of [dir, `${dir}-second`])
				rmSync(profile, { recursive: true, force: true });
		}
	},
	30_000,
);
