// One account's Lidl login on disk, beside the purchase database.

import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import { accountLogger } from "../logger.ts";
import { resolveDbPath } from "../store/receipts-db.ts";
import { LidlCookieSchema } from "./cookies.ts";

const LoginSchema = z.object({
	// New for every login handed over, so that an answer to the old one's request
	// cannot put its cookies into the new one's file.
	id: z.string(),
	renewedAt: z.iso.datetime(),
	// Set once Lidl asked for a new login.
	expiredAt: z.iso.datetime().nullable(),
	cookies: z.array(LidlCookieSchema),
});
export type LidlLogin = z.infer<typeof LoginSchema>;

export type LidlLoginStore = {
	exists(): boolean;
	// Always the stored value: another process may have renewed or replaced it.
	// Null when there is none or it cannot be read.
	load(): LidlLogin | null;
	// Throws when the file cannot be written.
	save(login: LidlLogin): void;
	// For a renewed login that must not be lost to a full disk: kept in memory
	// until the next save that works.
	keep(login: LidlLogin): void;
};

export function lidlSessionPath(account: string): string {
	const db = resolveDbPath();
	const dir = db === ":memory:" ? join(import.meta.dirname, "..", "..", "data") : dirname(db);
	return join(dir, account === MAIN_ACCOUNT ? "lidl-session.json" : `lidl-session-${account}.json`);
}

export function fileLoginStore(account: string): LidlLoginStore {
	const logger = accountLogger(account);
	const path = () => lidlSessionPath(account);
	let unsaved: LidlLogin | null = null;

	function save(login: LidlLogin): void {
		mkdirSync(dirname(path()), { recursive: true });
		const tmp = `${path()}.${process.pid}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify(login), { mode: 0o600 });
			chmodSync(tmp, 0o600);
			renameSync(tmp, path());
		} catch (err) {
			rmSync(tmp, { force: true });
			throw err;
		}
		unsaved = null;
	}

	function read(): LidlLogin | null {
		try {
			if (!existsSync(path())) return null;
			return LoginSchema.parse(JSON.parse(readFileSync(path(), "utf8")));
		} catch {
			// The error is left out: a JSON error can quote the file's content.
			logger.warn({ path: path() }, "Lidl session file unreadable; treated as logged out");
			return null;
		}
	}

	return {
		exists: () => unsaved !== null || existsSync(path()),
		load() {
			const stored = read();
			// Another process may have saved a new login meanwhile.
			if (unsaved && stored && stored.id !== unsaved.id) unsaved = null;
			return unsaved ?? stored;
		},
		save,
		keep(login) {
			try {
				save(login);
			} catch (err) {
				unsaved = login;
				logger.warn({ err }, "Could not store the Lidl login; keeping it in memory");
			}
		},
	};
}
