import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { type Account, selectAccounts } from "../accounts.ts";
import { deliveryKey, fetchOpenOrders, type OpenOrder } from "../browser/s-kaupat-orders.ts";
import { SKaupatLoginError } from "../browser/s-kaupat-session.ts";
import { accountLogger } from "../logger.ts";
import { accountField, accountInput, ONLY_THIS_ACCOUNT, severalAccountsNote } from "./accounts.ts";
import { READ } from "./annotations.ts";
import { type Cached, cachedForAMinute } from "./minute-cache.ts";
import { okCompact, run } from "./tool-result.ts";

type Fetched = Cached<OpenOrder[]>;
export type OpenOrderReader = (account: string) => Promise<Fetched>;

type AccountAnswer =
	| { account: Account; checked: true; fetched: Fetched }
	| { account: Account; checked: false; error: string; needsLogin: boolean };

async function askAccount(read: OpenOrderReader, account: Account): Promise<AccountAnswer> {
	try {
		return { account, checked: true, fetched: await read(account.key) };
	} catch (err) {
		accountLogger(account.key).warn({ err }, "Reading an account's open orders failed");
		return {
			account,
			checked: false,
			error: err instanceof Error ? err.message : String(err),
			needsLogin: err instanceof SKaupatLoginError && err.needsLogin,
		};
	}
}

export async function openOrders(accounts: Account[], read: OpenOrderReader) {
	// At the same time: each account has its own login, and a renewed one takes
	// some twenty seconds.
	const answers = await Promise.all(accounts.map((account) => askAccount(read, account)));
	const orders = answers
		.flatMap((answer) =>
			answer.checked
				? answer.fetched.value.map((order) => ({ ...accountField(answer.account.key), ...order }))
				: [],
		)
		.sort((a, b) => deliveryKey(a).localeCompare(deliveryKey(b)));
	return {
		// False: some account's orders are unknown, not absent.
		complete: answers.every(({ checked }) => checked),
		count: orders.length,
		orders,
		accounts: answers.map((answer) => ({
			...accountField(answer.account.key),
			checked: answer.checked,
			...(answer.checked
				? { openOrders: answer.fetched.value.length, fetchedAt: answer.fetched.fetchedAt }
				: { error: answer.error, needsLogin: answer.needsLogin }),
		})),
	};
}

// One for the process: every MCP client session registers the tools anew.
const readOnceAMinute = cachedForAMinute((account) => fetchOpenOrders(account));

export function registerOpenOrdersTool(
	server: McpServer,
	read: OpenOrderReader = readOnceAMinute,
): void {
	server.registerTool(
		"get_open_orders",
		{
			title: "S-kaupat: open orders",
			annotations: READ,
			description:
				"Online orders placed at s-kaupat.fi that are neither delivered nor cancelled, asked " +
				"live (an answer is reused for a minute; see `fetchedAt`). Next delivery first, times in " +
				"Finnish time. Use it for what is on its way or already ordered, e.g. before adding to a " +
				"shopping list.\n" +
				"They are not purchases yet: they are in no receipt, sum or purchase history, and a " +
				"delivered order appears there as an S-Etukortti receipt. Contents and prices can still " +
				"change; `priceNotes` has the shop's own remarks on that. In `contents`, `lines`, `fees` " +
				"and `discounts` add up to `total`, `unexplained` being any difference; " +
				"`discountsInPrices` are already in the line prices. Without `contents` the order " +
				"exists, but its lines could not be read (`contentsError`).\n" +
				"`canStillChange` and `canStillCancel` say whether the shop still lets the user do so now, " +
				"`changeDeadline` until when changes are taken, `slotClosesAt` when the shop stops taking " +
				"orders for that delivery window. A field the shop does not give is left out: say it is " +
				"not known, do not guess it. Muona never changes an order: the user does it at s-kaupat.fi or in its app.\n" +
				"Check `accounts` before saying there are no orders: with `checked` false that account " +
				"could not be asked, for the reason in `error`, and `complete` is false. With `needsLogin` " +
				"the human must finish the S-Etukortti login first (s_etukortti_login_start)." +
				severalAccountsNote(),
			inputSchema: z.object({ ...accountInput(ONLY_THIS_ACCOUNT) }),
		},
		async ({ account }) =>
			run("Error reading open S-kaupat orders", async () => {
				const result = await openOrders(selectAccounts(account), read);
				const nothingChecked = result.accounts.every(({ checked }) => !checked);
				return { ...okCompact(result), ...(nothingChecked ? { isError: true } : {}) };
			}),
	);
}
