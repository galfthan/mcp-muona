// The configured S-ryhmä accounts. Without a configuration there is only the
// main one, and nothing Muona says mentions accounts.
//
// The list lives in a JSON file beside the purchase database, not in the code:
// it holds people's names.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "./account.ts";
import { resolveDbPath } from "./store/receipts-db.ts";

export type Account = {
	// In file names, setting keys and stored purchases; never changes.
	key: string;
	// What the user calls it; may change freely.
	name: string;
};

const AccountSchema = z.strictObject({
	// Lower case only: a file system may not tell "Second" from "second".
	key: z
		.string()
		.regex(
			/^[a-z][a-z0-9-]{0,30}$/,
			"a key is 1-31 lower-case letters a-z, digits and hyphens, starting with a letter",
		),
	name: z.string().trim().min(1).max(40),
});

const AccountsSchema = z
	.array(AccountSchema)
	.refine((list) => list.some(({ key }) => key === MAIN_ACCOUNT), {
		message: `the main account must be listed too, with the key "${MAIN_ACCOUNT}"`,
	})
	.refine(
		(list) => {
			// Keys and names together, since a tool call may use either.
			const labels = list.flatMap(({ key, name }) => [...new Set([key, fold(name)])]);
			return new Set(labels).size === labels.length;
		},
		{ message: "two accounts share a key or a name" },
	);

const fold = (label: string): string => label.trim().toLocaleLowerCase("fi");

export function accountsPath(): string {
	const db = resolveDbPath();
	const dir = db === ":memory:" ? join(import.meta.dirname, "..", "data") : dirname(db);
	return process.env.MUONA_ACCOUNTS_PATH || join(dir, "accounts.json");
}

export function parseAccounts(json: string): Account[] {
	const list = AccountsSchema.parse(JSON.parse(json));
	return [
		...list.filter(({ key }) => key === MAIN_ACCOUNT),
		...list.filter(({ key }) => key !== MAIN_ACCOUNT),
	];
}

let cached: Account[] | null = null;

// The main account first. A broken file throws rather than falling back to the
// main account, which would look like the other accounts bought nothing.
export function configuredAccounts(): Account[] {
	if (cached) return cached;
	const path = accountsPath();
	if (!existsSync(path)) {
		if (process.env.MUONA_ACCOUNTS_PATH) throw new Error(`No accounts file at ${path}`);
		cached = [{ key: MAIN_ACCOUNT, name: MAIN_ACCOUNT }];
		return cached;
	}
	try {
		cached = parseAccounts(readFileSync(path, "utf8"));
	} catch (err) {
		const why =
			err instanceof z.ZodError
				? err.issues.map((i) => `${i.path.join(".")} ${i.message}`.trim()).join("; ")
				: "it is not readable JSON";
		throw new Error(`Accounts file ${path}: ${why}`);
	}
	return cached;
}

// The file is read once per process; tests change it.
export function forgetAccounts(): void {
	cached = null;
}

export const hasSeveralAccounts = (): boolean => configuredAccounts().length > 1;

export function isConfiguredAccount(key: string): boolean {
	return configuredAccounts().some((account) => account.key === key);
}

// Purchases of an account that was removed from the configuration keep its key
// as their name.
export function accountName(key: string): string {
	return configuredAccounts().find((account) => account.key === key)?.name ?? key;
}

// What a tool call names, by key or by name.
export function findAccount(label: string): Account {
	const wanted = fold(label);
	const found = configuredAccounts().find(
		(account) => account.key === wanted || fold(account.name) === wanted,
	);
	if (found) return found;
	const names = configuredAccounts().map(({ name }) => name);
	throw new Error(`No account "${label}". The accounts are: ${names.join(", ")}.`);
}

// The accounts a call covers: the one it names, or all.
export function selectAccounts(label: string | undefined): Account[] {
	return label === undefined ? configuredAccounts() : [findAccount(label)];
}
