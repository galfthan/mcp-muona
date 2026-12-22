// The persistent browser of one S-group account, shared by everything that
// touches S-group sites for it. Each account has a profile folder of its own,
// which is what keeps their cookies apart.

import { join } from "node:path";
import type { BrowserContext } from "playwright";
import { MAIN_ACCOUNT } from "../../account.ts";
import type { Logger } from "../../logger.ts";
import { chromium } from "../chromium.ts";
import { acquireProfileLock, type ProfileLock } from "../profile-lock.ts";

// Separate profile from the k-ruoka session: that one deletes its data dir on
// browser failures, which must never wipe a manually established login here.
const mainDataDir =
	process.env.S_ETUKORTTI_DATA_DIR ??
	join(import.meta.dirname, "..", "..", "..", ".browser-data-s-etukortti");

// An extra account's profile is a sibling of the main one's.
export function profileDir(account: string): string {
	return account === MAIN_ACCOUNT ? mainDataDir : `${mainDataDir.replace(/\/+$/, "")}-${account}`;
}

const USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

export type ScreenSize = { width: number; height: number };

export function parseScreenSize(raw: string | undefined): ScreenSize | null {
	const match = /^(\d+)x(\d+)$/.exec(raw ?? "");
	if (!match) return null;
	const width = Number(match[1]);
	const height = Number(match[2]);
	return width > 0 && height > 0 ? { width, height } : null;
}

// With a virtual display configured (Xvfb + S_ETUKORTTI_SCREEN_SIZE) the
// browser always runs headed on it, sized to a phone-shaped screen, so the
// remote login screen can show the live login tab without relaunching the
// browser mid-login.
function launchOptions() {
	const screen = process.env.DISPLAY ? parseScreenSize(process.env.S_ETUKORTTI_SCREEN_SIZE) : null;
	if (screen) {
		return {
			headless: false,
			viewport: null,
			args: [`--window-size=${screen.width},${screen.height}`, "--window-position=0,0"],
			userAgent: USER_AGENT,
			locale: "fi-FI",
		};
	}
	return { headless: true, userAgent: USER_AGENT, locale: "fi-FI" };
}

export interface ProfileBrowser {
	// Launches the browser if it is not running.
	getContext(): Promise<BrowserContext>;
	onClosed(listener: () => void): void;
	close(): Promise<void>;
}

// The browser stays open until the process ends. Do not close it to save memory
// while the server runs: Bun (seen in 1.3.14) closes the file descriptors of an
// exited child process a second time when it collects the object, and by then
// they can belong to another account's browser, which hangs.
export function createProfileBrowser(dataDir: string, logger: Logger): ProfileBrowser {
	let context: BrowserContext | null = null;
	let launchPromise: Promise<BrowserContext> | null = null;
	const closedListeners: (() => void)[] = [];

	// Held for the life of the process (released on exit): the server and
	// `bun run login` must never open this profile at the same time.
	let profileLock: ProfileLock | null = null;

	async function launch(): Promise<BrowserContext> {
		const launchWith = launchOptions();
		logger.info(
			{ dataDir, headless: launchWith.headless, display: process.env.DISPLAY },
			"Launching S-Etukortti browser",
		);
		// Throws ProfileLockedError when another live process owns the profile;
		// launching anyway would let both browsers write the same cookie jar.
		profileLock ??= acquireProfileLock(dataDir);
		const lock = profileLock;
		try {
			return await chromium.launchPersistentContext(dataDir, launchWith);
		} catch (err) {
			// Unlike the k-ruoka session we never delete the profile: it holds the
			// manually established login. Holding the profile lock means no live
			// process owns Chromium's singleton files, so clearing them is safe.
			logger.warn({ err }, "S-Etukortti browser launch failed, clearing locks and retrying");
			lock.removeStaleChromiumLocks();
			return chromium.launchPersistentContext(dataDir, launchWith);
		}
	}

	async function open(): Promise<BrowserContext> {
		const ctx = await launch();
		context = ctx;
		ctx.on("close", () => {
			if (context === ctx) context = null;
			for (const listener of closedListeners) listener();
		});
		return ctx;
	}

	return {
		async getContext() {
			if (context) return context;
			launchPromise ??= open().finally(() => {
				launchPromise = null;
			});
			return launchPromise;
		},
		onClosed(listener) {
			closedListeners.push(listener);
		},
		async close() {
			await context?.close().catch(() => {});
			context = null;
		},
	};
}
