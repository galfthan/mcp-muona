// Composition root of the S-group session module: the only place that wires
// the production adapters together, once per account. Tests build their own
// instances with fakes through createSGroupSession().

import type { BrowserContext } from "playwright";
import { MAIN_ACCOUNT } from "../../account.ts";
import { isConfiguredAccount } from "../../accounts.ts";
import { accountLogger } from "../../logger.ts";
import { createProfileBrowser, profileDir } from "./browser.ts";
import { systemClock } from "./clock.ts";
import { resolveKeepaliveHours } from "./config.ts";
import { createPlaywrightSiteDriver } from "./playwright.ts";
import { createPlaywrightIdpDriver } from "./playwright-idp.ts";
import type { SessionStore } from "./ports.ts";
import { createSGroupSession, type SGroupSession } from "./session.ts";
import { createSettingsSessionStore } from "./store.ts";

export { LOGIN_INSTRUCTIONS, SessionExpiredError, type SessionExpiredReason } from "./errors.ts";
export { RELOGIN_COOLDOWN_MS, remainingMinutes } from "./gate.ts";
export type { LeaseHolder, LeaseReport } from "./lease.ts";
export type { LoginState, LoginSteps, StartOptions } from "./login.ts";
export { ORIGIN } from "./playwright.ts";
export type { CallbackExchange, CallbackFlowTarget, LoginPhase } from "./ports.ts";
export type {
	AutoReloginInfo,
	KeepaliveInfo,
	SessionReport,
	SessionStatus,
	SGroupSession,
} from "./session.ts";
export type { SilentIdpFlowName, SilentIdpFlowOutcome } from "./silent-flow.ts";

export type SGroupAccount = {
	session: SGroupSession;
	// Raw browser access, for the remote login screen (a local note that never
	// navigates) and for wrappers that put cookies into the profile. It needs no
	// IdP lease as long as it does not navigate; anything that does goes through
	// the session.
	getContext(): Promise<BrowserContext>;
	store: SessionStore;
};

function createAccount(account: string): SGroupAccount {
	const logger = accountLogger(account);
	const browser = createProfileBrowser(profileDir(account), logger);
	const store = createSettingsSessionStore(account);
	const session = createSGroupSession(
		{
			site: createPlaywrightSiteDriver(browser),
			idp: createPlaywrightIdpDriver(browser.getContext, logger),
			store,
			clock: systemClock,
		},
		{ keepaliveHours: resolveKeepaliveHours(process.env.S_ETUKORTTI_KEEPALIVE_HOURS), logger },
	);
	return { session, getContext: browser.getContext, store };
}

const created = new Map<string, SGroupAccount>();

// One account's session, browser and stored login state; the same one on every
// call, since its lease and login steps live in memory. Starts no browser.
export function sGroupAccount(account: string): SGroupAccount {
	const existing = created.get(account);
	if (existing) return existing;
	if (account !== MAIN_ACCOUNT && !isConfiguredAccount(account)) {
		throw new Error(`"${account}" is not a configured account`);
	}
	const fresh = createAccount(account);
	created.set(account, fresh);
	return fresh;
}

const main = sGroupAccount(MAIN_ACCOUNT);

// The main account's, which everything that is not per account uses.
export const sGroup = main.session;
export const getContext = main.getContext;
