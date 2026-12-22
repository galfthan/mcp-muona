// Settings-DB adapter for the session store. Every access is best-effort: a
// broken settings DB may disable automatic relogins but must never break a
// data fetch or a login in progress.

import { accountSettingKey, MAIN_ACCOUNT } from "../../account.ts";
import { accountLogger } from "../../logger.ts";
import {
	getLoginAges,
	type LoginAges,
	type LoginKind,
	recordLogin,
} from "../../store/login-history.ts";
import { deleteSetting, getSetting, setSetting } from "../../store/settings.ts";
import type { SessionStore } from "./ports.ts";

export const SAVED_EMAIL_SETTING_KEY = "login.email";
// Persisted: held only in memory, every service restart re-armed relogin and
// mailed a new one-time code.
export const RELOGIN_BLOCK_SETTING_KEY = "login.autoReloginBlocked";

// One account's part of the settings. The main account keeps the plain keys.
export function createSettingsSessionStore(account: string): SessionStore {
	const logger = accountLogger(account);
	const emailKey = accountSettingKey(SAVED_EMAIL_SETTING_KEY, account);
	const blockKey = accountSettingKey(RELOGIN_BLOCK_SETTING_KEY, account);
	return {
		getSavedEmail() {
			try {
				return getSetting(emailKey);
			} catch (err) {
				logger.warn({ err }, "Could not read saved login email");
				return null;
			}
		},
		saveEmail(email) {
			try {
				setSetting(emailKey, email);
			} catch (err) {
				logger.warn({ err }, "Could not save login email for relogin");
			}
		},
		getReloginBlock() {
			try {
				return getSetting(blockKey);
			} catch (err) {
				logger.warn({ err }, "Could not read the relogin block");
				return null;
			}
		},
		setReloginBlock(reason) {
			try {
				setSetting(blockKey, reason);
			} catch (err) {
				logger.warn({ err }, "Could not persist the relogin block");
			}
		},
		clearReloginBlock() {
			try {
				if (getSetting(blockKey) === null) return;
				deleteSetting(blockKey);
				logger.info("Relogin block cleared after a completed login");
			} catch (err) {
				logger.warn({ err }, "Could not clear the relogin block");
			}
		},
		loginAges(): LoginAges | null {
			try {
				return getLoginAges(undefined, account);
			} catch (err) {
				logger.warn({ err }, "Could not read S-Etukortti login history");
				return null;
			}
		},
		recordLogin(kind: LoginKind, nowMs: number): LoginAges | null {
			try {
				return recordLogin(kind, nowMs, account);
			} catch (err) {
				logger.warn({ err }, "Could not record S-Etukortti login lifetime");
				return null;
			}
		},
	};
}

export const settingsSessionStore = createSettingsSessionStore(MAIN_ACCOUNT);

// The main account's, for wrappers that import them by name.
export const { getReloginBlock, clearReloginBlock } = settingsSessionStore;
