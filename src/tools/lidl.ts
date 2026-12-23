import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "../account.ts";
import { type Account, findAccount, hasSeveralAccounts, selectAccounts } from "../accounts.ts";
import { fetchLidlCoupons, setLidlCoupon } from "../lidl/coupons.ts";
import { lidlSession } from "../lidl/session.ts";
import { getLidlSyncProgress } from "../store/lidl-sync.ts";
import { accountField, accountInput } from "./accounts.ts";
import { READ, WRITE } from "./annotations.ts";
import { ok, run } from "./tool-result.ts";

const WHOSE = "Whose Lidl login to use (default: the main account's).";

export function registerLidlTools(server: McpServer): void {
	server.registerTool(
		"get_lidl_coupons",
		{
			title: "Lidl: coupons",
			annotations: READ,
			description:
				"List the user's Lidl Plus coupons from www.lidl.fi, with their prices, validity (Finnish " +
				"time) and whether each is activated. A coupon counts at the till only when activated: " +
				"set_lidl_coupon does that. `locked` ones cannot be activated now, and `processing` " +
				"means Lidl is still working on the last change. Needs a Lidl login (see " +
				"lidl_session_status). S-ryhmä's coupons are in get_coupons.",
			inputSchema: z.object({ ...accountInput(WHOSE) }),
		},
		async ({ account }) =>
			run("Error fetching Lidl coupons", async () => {
				const { key } = findAccount(account ?? MAIN_ACCOUNT);
				const coupons = await fetchLidlCoupons(key);
				return ok({
					...accountField(key),
					count: coupons.length,
					activatedCount: coupons.filter(({ activated }) => activated).length,
					coupons,
				});
			}),
	);

	server.registerTool(
		"set_lidl_coupon",
		{
			title: "Lidl: activate or deactivate a coupon",
			annotations: { ...WRITE, idempotentHint: true },
			description:
				"Activate or deactivate one Lidl Plus coupon, by its id from get_lidl_coupons. Only when " +
				"the user asks for it. It is their real coupon, but nothing is bought, and it can be " +
				"turned back. `changed` is false when it already was so; `coupon` is how Lidl lists it " +
				"afterwards. If Lidl does not answer, read get_lidl_coupons before trying again.",
			inputSchema: z.object({
				couponId: z.string().min(1).describe("The coupon's id from get_lidl_coupons"),
				activated: z.boolean().describe("true to activate it, false to deactivate it"),
				...accountInput(WHOSE),
			}),
		},
		async ({ couponId, activated, account }) =>
			run("Error changing Lidl coupon", async () => {
				const { key } = findAccount(account ?? MAIN_ACCOUNT);
				const result = await setLidlCoupon(couponId, activated, key);
				return ok({ ...accountField(key), couponId, activated, ...result });
			}),
	);

	server.registerTool(
		"lidl_session_status",
		{
			title: "Lidl: login status",
			annotations: READ,
			description:
				"Whether Muona's Lidl login works, renewing it if need be. `loggedIn` is null when Lidl " +
				"did not answer, so that it is not known. When it is false, `reason` tells `no_login` " +
				"(never had one; Lidl is optional) from `expired` (it has run out, and the human must " +
				"log in to www.lidl.fi again). `lastSyncedAt` is when Lidl's receipts were last fetched " +
				"into the purchase history." +
				(hasSeveralAccounts()
					? " `accounts` has every account's own state; the other fields are the main account's."
					: ""),
			inputSchema: z.object({ ...accountInput("Check only this account (default: all).") }),
		},
		async ({ account }) =>
			run("Error checking the Lidl login", async () => {
				const statuses = await Promise.all(selectAccounts(account).map(statusOf));
				const [first] = statuses;
				if (statuses.length === 1) return ok(first);
				const { account: _name, ...main } = first ?? {};
				return ok({ ...main, accounts: statuses });
			}),
	);
}

async function statusOf({ key }: Account) {
	const { at, nextPage } = getLidlSyncProgress(key);
	return {
		...accountField(key),
		...(await lidlSession(key).probe()),
		lastSyncedAt: at,
		historyComplete: nextPage === null,
	};
}
