// How the tools speak of accounts. With one account they do not: no parameter,
// no field, no note.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import {
	type Account,
	accountName,
	configuredAccounts,
	findAccount,
	hasSeveralAccounts,
	isConfiguredAccount,
} from "../accounts.ts";
import { type LoginState, sGroupAccount } from "../browser/s-group/index.ts";
import { PHASES_NEEDING_HUMAN } from "../browser/s-group/ports.ts";
import { listStoredAccounts } from "../store/receipts-db.ts";

const ACCOUNT = z.string().min(1).optional();
type AccountShape = { account: typeof ACCOUNT };

const names = () =>
	configuredAccounts()
		.map(({ name }) => name)
		.join(", ");

// The `account` parameter, spread into a tool's input schema. The overload
// promises it always: a tool then reads an optional string, and with one
// account the schema drops whatever a caller passes.
export function accountInput(what: string): AccountShape;
export function accountInput(what: string): Partial<AccountShape> {
	if (!hasSeveralAccounts()) return {};
	return { account: ACCOUNT.describe(`${what} Accounts: ${names()}.`) };
}

export const ONLY_THIS_ACCOUNT = "Only this account's (default: all accounts').";

// For tools that read only the database, which may still hold purchases of an
// account that was removed from the configuration; those go by their key.
export function findStoredAccount(label: string | undefined): string | undefined {
	if (label === undefined) return undefined;
	const removed = listStoredAccounts().find((key) => key === label && !isConfiguredAccount(key));
	return removed ?? findAccount(label).key;
}

// The account field of a row or result.
export function accountField(key: string): { account?: string } {
	return hasSeveralAccounts() ? { account: accountName(key) } : {};
}

// Appended to the description of a tool that covers every account.
export function severalAccountsNote(): string {
	return hasSeveralAccounts()
		? ` Covers all accounts (${names()}); \`account\` says whose each one is.`
		: "";
}

export function mainAccountNote(): string {
	return hasSeveralAccounts() ? ` Only for the main account, ${accountName(MAIN_ACCOUNT)}.` : "";
}

// A server whose registerTool adds mainAccountNote() to every description, for
// a group of tools that all stay on the main account.
export function onMainAccount(server: McpServer): McpServer {
	if (!hasSeveralAccounts()) return server;
	return new Proxy(server, {
		get(target, property) {
			if (property !== "registerTool") return Reflect.get(target, property, target);
			return (name: string, config: { description?: string }, handler: unknown) =>
				Reflect.apply(target.registerTool, target, [
					name,
					{ ...config, description: `${config.description ?? ""}${mainAccountNote()}` },
					handler,
				]);
		},
	});
}

// Whose login a step without an `account` continues: the one waiting for a
// human. With two waiting, a guess could give one person's code to the
// other's login.
export async function accountOfLogin(
	label: string | undefined,
	stateOf: (account: string) => Promise<LoginState> = (account) =>
		sGroupAccount(account).session.login.state(),
): Promise<Account> {
	const accounts = configuredAccounts();
	if (label !== undefined) return findAccount(label);
	const waiting: Account[] = [];
	for (const account of accounts) {
		const { phase, starting } = await stateOf(account.key);
		if (starting || PHASES_NEEDING_HUMAN.includes(phase)) waiting.push(account);
	}
	if (waiting.length > 1) {
		throw new Error(
			`Several logins are waiting (${waiting.map(({ name }) => name).join(", ")}): say which with \`account\`.`,
		);
	}
	return waiting[0] ?? findAccount(MAIN_ACCOUNT);
}
