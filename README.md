# Muona

Muona lets your AI assistant take care of the grocery side of everyday life. Connect it
to Claude or any other MCP client, and you can ask things like *"how much did I spend on
coffee this year?"*, *"how much bonus have I earned this month?"* or *"put milk and rye
bread on our shopping list"*.

What it can do:

- **Your S-Etukortti receipts** ([s-etukortti.fi](https://s-etukortti.fi)): every purchase
  from S-ryhmä stores, plus your bonus, coupons and discounts. Receipts are kept in a local
  purchase history that you can search and dig into.
- **Your open S-kaupat orders** ([s-kaupat.fi](https://www.s-kaupat.fi)): what you have
  ordered online that is still to be delivered, and until when you can change it. Also which
  delivery and pickup times are on offer.
- **Your S-ostoslista shopping lists**: read and edit the same lists you use in the
  S-ostoslista app on your phone.
- **Your Lidl receipts and Lidl Plus coupons** ([lidl.fi](https://www.lidl.fi)), if you give
  Muona a Lidl login: the receipts go into the same purchase history. See [Lidl](#lidl).
- **Your K-ryhmä receipts**, one by one: those you share from the K-Ruoka app as PDFs. See
  [K-ryhmä receipts](#k-ryhmä-receipts).
- **Product search** across K-ryhmä's K-Ruoka, S-ryhmä's S-Kaupat and Alko.

Muona is a personal tool for one person. It only ever touches your own data, and you stay
in charge of every login step: when S-Etukortti asks for a one-time code or bank ID,
Muona hands the step to you and never tries to get past it on its own.

### Under the hood

- **S-Etukortti**: a persistent Playwright browser profile holds the login you complete
  yourself (email one-time code). API calls reuse the profile's HttpOnly session cookies
  and a CSRF token picked up from the page's own traffic.
- **S-ostoslista**: the SOK shopping-list app's GraphQL API, signed in through the same
  S-tunnus session. Lists move between your phone and Muona via share links.
- **S-kaupat orders**: the web store's GraphQL API, signed in through the same S-tunnus
  session and only ever read. Delivery times come from the same API without a login.
- **Lidl**: direct HTTPS with the cookies of a login you made in a browser. No browser of its
  own, and Muona says who it is (`mcp-muona (personal use)`).
- **K-Ruoka**: a Playwright browser with the stealth plugin (Cloudflare Turnstile bypass).
- **S-Kaupat**: direct HTTP with persisted GraphQL query hashes (extracted via Playwright).
- **Alko**: direct HTTP with a NextAuth guest session, no browser needed.

## Credits

Muona started as a fork of [mcp-ruoka](https://github.com/p18a/mcp-ruoka) by
[Panu Linnala (p18a)](https://github.com/p18a). A large part of the code is his: the MCP
server and its HTTP/stdio transports, OAuth and bearer authentication, the shared
browser session, and the K-Ruoka, S-Kaupat and Alko product search. Muona adds the
S-Etukortti, S-ostoslista, S-kaupat order and purchase-history parts on top. Thank you, Panu!

## S-Etukortti login (email OTP, human in the loop)

The receipt tools need a login session in the persistent browser profile
(`.browser-data-s-etukortti/`, override with `S_ETUKORTTI_DATA_DIR`).

**Agent-driven flow (primary).** The connected agent establishes the session through
MCP tools, relaying every human step to the user:

1. Agent asks the user for their email and calls `s_etukortti_login_start`.
2. If a captcha challenge appears, the tool returns the captcha image; the agent shows
   it to the user and passes their answer to `s_etukortti_login_captcha`.
3. The service emails a one-time code; the user reads it from their inbox and tells the
   agent, which calls `s_etukortti_login_otp`. The agent never reads the inbox itself.
4. At least on a fresh browser profile, the service then requires strong authentication
   (Telia broker: S-Pankki, Mobiilivarmenne, other banks). Bank credentials and PINs
   must never pass through the chat — Mobiilivarmenne is the recommended method: the
   agent relays only the phone number (`s_etukortti_login_strong_auth` +
   `s_etukortti_login_strong_auth_phone`), tells the user the verification code shown
   on the page (tapahtumatunniste), and the user approves with their PIN on their own
   phone while the agent polls `s_etukortti_login_strong_auth_wait` (call it in short
   chunks; Telia may error transiently — resubmitting the phone number retries).
   **Without Mobiilivarmenne (bank login):** the agent calls
   `s_etukortti_login_remote_screen`, which returns a noVNC link to a live view of the
   login browser, reachable only from the owner's Tailscale devices. The user opens it
   on their phone, picks the bank and types the credentials directly into the bank page,
   approves in the bank app, and the agent keeps polling
   `s_etukortti_login_strong_auth_wait`. The screen closes by itself when the login
   leaves `awaiting_strong_auth` or after `S_ETUKORTTI_REMOTE_SCREEN_MINUTES` (15).
5. Done — the session lives in the persistent profile. A background keepalive refreshes
   it every `S_ETUKORTTI_KEEPALIVE_HOURS` hours (default 6) for as long as the server
   runs, and `s_etukortti_session_status` is the cheap health check the agent should
   call periodically; when it reports `loggedIn: false`, the agent restarts the login
   flow with the user.

**CLI fallback.** `bun run login` drives the same state machine interactively in a
terminal (captcha image is saved to `screenshots/captcha.png`). The browser profile is
locked to one process, so this works only while the server is stopped; normally log in
through the MCP tools above. `bun run login --account NAME` logs in another of
[several accounts](#several-accounts).

The OTP and captcha steps are deliberately manual and must never be automated. The
profile directory is equivalent to a live login session: it is gitignored and should be
kept out of unencrypted backups (`chmod 700`).

## Tools

- **search_products** — Search products by query. Supports all three chains. `storeId` required for K-Ruoka/S-Kaupat, optional for Alko (national catalog).
- **get_stores** — List stores, optionally filtered by city and/or chain.
- **get_receipts** — List S-Etukortti, Lidl and K-ryhmä receipts (id, chain, store, time, total) for a date range; defaults to the current month. If some chain cannot be read, `problems` says which and why.
- **get_receipt** — One receipt of any chain with the raw printed text plus parsed line items (name, price, weight/quantity, unit price, campaign discounts).
- **get_bonus_status** — Quick look at this month's bonus: percentage, purchases so far, and how much more is needed for the next bonus level.
- **get_bonus_summary** — Monthly bonus percentage, benefit amounts, purchase totals and the co-op's bonus level table.
- **get_benefit_totals** — Accumulated benefits (bonus, fuel discount, surplus) over a month range.
- **get_discounts** — Campaign discounts received, per month and per purchase.
- **s_etukortti_session_status** — Cheap health check: is the receipt session valid, current login phase, last keepalive result.
- **s_etukortti_login_start / _captcha / _otp / _cancel** — Step-by-step email-OTP login driven by the agent with the human answering the captcha and the emailed code.
- **s_etukortti_login_strong_auth / _strong_auth_phone / _strong_auth_wait** — Strong-authentication step (Mobiilivarmenne recommended); approval happens on the user's own device.
- **s_etukortti_login_remote_screen / _remote_screen_close** — Tailnet-only live view of the login browser for bank-credential strong auth; auto-closes.
- **s_ostoslista_status / get_shopping_lists / get_shopping_list / get_past_products / search_shopping_list_products** — S-ostoslista (SOK shopping-list app) via its GraphQL API. Logs in by itself through the S-Etukortti S-tunnus session while it is alive (once per call, 20 min cooldown after a failed flow); otherwise the human finishes the S-Etukortti login.
- **create_shopping_list / add_shopping_list_items / update_shopping_list_items / remove_shopping_list_items / delete_shopping_list** — edit S-ostoslista lists. Items are free text or store products by EAN plus product name (matched in a store search for the name, since the API's EAN lookup is not open to this client; an EAN not found aborts the write). To add a product, search it with search_shopping_list_products and pass the result's ean and name. An item already open on the list (same EAN or same text) is not added twice but reported back, as are near matches. Never places orders; Scan & Go, shelf-label blinking and recommendation feedback are left out on purpose.
- **share_shopping_list / claim_shared_shopping_list** — move lists between the phone and Muona with share links (`https://s-ostoslista.fi/liity/<id>`); see [S-ostoslista lists and sharing](#s-ostoslista-lists-and-sharing).
- **get_basket_link** — turns a list into an s-kaupat.fi link that shows its products with an "add all to basket" button. You open it where you shop and order there; Muona orders and changes nothing. With an order that can still be changed, the link has only what that order lacks (`onlyMissing: false` for the whole list). It also says what the link leaves out: text items, products the web store does not have, and amounts in another unit. No login beyond the list's own. The link format is the site's own and undocumented.
- **sync_receipts** — Downloads S-Etukortti and Lidl receipts, and imports K-ryhmä's PDFs, into the local SQLite purchase-history database (`data/receipts.sqlite`, `MUONA_DB_PATH`).
- **search_purchases** — Searches the local purchase history by item name, date range, store, chain and account (no network).
- **get_purchased_items** — Everything bought between two dates in one call, from the local purchase history (no network): one row per product (times and weeks bought, quantity, total, first and last date) or every line, for one account or all. Up to 1,000 rows at a time; it always says what is left out. `foodTotals` and `byCategory` split the products' total into food, not food and not yet categorised.
- **get_often_bought / set_product_names** — What is bought again and again, with readable names in Finnish and Swedish, and correcting them; see "Product names" below.
- **get_uncategorised_products / set_product_categories** — Which products have no category yet, and setting or correcting them; see "Product categories" below.
- **get_open_orders** — Online orders from s-kaupat.fi that are neither delivered nor cancelled, asked live: store, when ordered and last changed, delivery day and window, status, lines, fees and discounts, total, and whether and until when the order can still be changed or cancelled. See [S-kaupat orders and delivery times](#s-kaupat-orders-and-delivery-times).
- **get_delivery_slots** — Delivery times on offer at s-kaupat.fi for a postal code, or pickup times of a store: day, window, price, last moment to order and to change. No login needed; reserves nothing.
- **purchase_history_stats** — Local history coverage: receipt/item counts, date range, totals, also per account and chain.
- **configure_auto_sync / auto_sync_status** — Turn the background receipt sync on or off, change how often and at which hours it runs, and see when it last ran and when it runs next.
- **get_coupons** — Your personalised S-Etukortti coupons and offers. Prices are read from the coupon text, and whether you have already used a coupon is a guess based on the local purchase history, so run `sync_receipts` first.
- **get_lidl_coupons** — Your Lidl Plus coupons: offer, prices, validity and whether each is activated.
- **lidl_session_status** — Whether the Lidl login works, and when Lidl's receipts were last synced.

## Local purchase history

Muona keeps your receipts in a local SQLite database, so searching your purchases and
working out statistics is fast and needs no network. The database is
`data/receipts.sqlite` by default; set `MUONA_DB_PATH` to keep it somewhere else.

**What is stored.** One row per receipt (store, time, total and the original receipt
text) and one row per receipt line (product name, price, quantity, unit price,
discount). The same file holds Muona's own settings, such as the auto-sync
configuration. This is your personal shopping history: `data/` is gitignored, so it
never ends up in the repository, and backing it up is up to you. Back up the whole
`data/` folder, which also holds the S-ostoslista device identity (see below).

**Keeping it up to date.**

- *Automatically:* while the server runs, it syncs every 60 minutes between 06:00 and
  23:00 Helsinki time. Ask your assistant to change the interval or the hours, or to turn
  it off, with `configure_auto_sync`; `auto_sync_status` shows when it last ran and when
  it runs next.
- *On request:* `sync_receipts` without dates fetches what is new; with dates it fetches
  any period you ask for, e.g. a whole year when you first set Muona up.
- *From the command line:* `bun run sync`, or `bun run sync --start YYYY-MM-DD --end
  YYYY-MM-DD` for a given period. It uses the same browser profile as the server, and only
  one process may use the profile at a time, so it only works while the server is
  stopped. While the server runs, use `sync_receipts` instead.

Muona remembers the last day up to which the history is complete, and a sync without
dates asks S-Etukortti only for that day and the ones after it, starting a day early in
case a receipt shows up late. Usually that is yesterday and today; after the server has
been off for a while, it is the whole gap. The very first sync fetches the last 14 days
(automatic) or from the first day of the month two months ago (`sync_receipts`,
`bun run sync`). A receipt whose details fail to download is tried again by every sync
for 14 days after Muona first saw it; after that, only a sync with dates covering it
fetches it. `auto_sync_status` shows how many failed in the last run (`detailErrors`).

When the S-Etukortti session has expired and only you can renew it (one-time code or
bank ID), automatic syncing pauses instead of asking S-Etukortti every hour for nothing;
`auto_sync_status` shows this as `waitingForLogin`. It continues by itself once you have
logged in.

Syncing the same period again is safe: receipt summaries are refreshed and only receipt
details not yet stored are downloaded.

**Using it.** `search_purchases` finds purchases by product name, date range and store,
and `purchase_history_stats` shows how much history there is. `get_coupons` uses the
history to guess which coupons you have already used.

`get_purchased_items` is for questions about a whole period, such as what you buy every week
and what only now and then. Fuel, car washes, deposits, web shop delivery, packaging and picking,
and separate discounts are summed apart from the products, and a returned product lowers that product's
sums. Receipts have no product ids, so products are joined only by the exact same name.

**Product categories.** So that food can be told from detergent, clothes and the like, each product
name has a category, kept in the purchase database apart from the receipts: `fruit_vegetables`,
`meat_fish`, `dairy_eggs`, `bread`, `pantry`, `frozen_ready_meals`, `snacks_sweets`, `drinks` and
`eating_out` are food; `alcohol`, `household`, `personal_care`, `baby_care`, `pets`, `clothes`,
`home_leisure` and `other` are not. A later purchase with the same name has it at once. Muona does
not decide categories and calls no language model for them. They come from outside, two ways:

- *In a chat:* the agent asks `get_uncategorised_products` and answers with
  `set_product_categories`. What you say yourself ("the candles are household") is stored as yours,
  and no model's answer replaces it.
- *From a program of your own:* `bun run categories list` prints the categories and the names nobody
  has been asked about as JSON, and `bun run categories set` takes
  `{"products": [{"name": "...", "category": "..."}]}` on stdin. `unknown` is accepted there for a name
  that cannot be told. `bun run categories sample 100` shows a random hundred to read through.

What has no category is counted as `unknown`, never as food. One name has one category: a name that
means different things in two chains cannot be told apart. Fuel, deposits, fees and separate
discounts have none.

**Product names.** Receipts print names cut short, in Finnish or Swedish depending on the shop. Each printed
name can have a readable name in both languages and, when it is certain, the S-group web shop's product (EAN and
the shop's own name). `get_often_bought` counts the printed names of one product together by these. Muona decides
none of them: `set_product_names` sets or corrects them in a chat, and `bun run names list | set | sample` is for a
program of your own, as with the categories. `list` has only products bought at least three times in the last year.
What you say yourself is never replaced by a model's answer.

**Receipt parsing.** Each receipt's text is split into product lines and checked against
the receipt total (the `parser_ok` column); grocery, fuel, car wash and EV-charging
receipts are supported. When an update improves the parser, the server parses every
stored receipt again once at its next start, without downloading anything. While working on
the parser (`src/receipt-text.ts`), `bun run reparse` does the same at once.

## Lidl

Lidl is optional. Without a login nothing about it is asked, and the tools give S-ryhmä's
receipts only.

**Logging in.** Muona has no login page for Lidl and never sees your password. You log in to
www.lidl.fi in a browser, and whatever runs that browser hands its cookies over:

```ts
import { adoptLidlSession } from "./src/lidl/session.ts";

// Those of www.lidl.fi and accounts.lidl.com, as Playwright gives them; others are left out.
await adoptLidlSession("main", cookies);
```

It tries the login first and throws, with the reason, if it does not work; an earlier login
then stays. The login is kept in `lidl-session.json` in the folder of the purchase database
(`lidl-session-<key>.json` for an extra account). The file is as good as a login, so keep it
private.

**The login can run out.** Muona renews it by itself while Lidl allows that. How long that is,
is not known. After that every Lidl tool says `lidl_login` in its error, S-ryhmä's receipts keep
coming, and you have to log in again.

**Receipts** go into the same history as S-ryhmä's: `chain` is `lidl` or `s-ryhma`, and a Lidl
receipt's id begins with `lidl-`. The first syncs work through your older receipts some dozens
at a time, newest first, so a long history takes a few runs. A line's total is after its
discounts. A receipt whose lines do not add up to its total is stored and marked (`parser_ok`
0), and its total is right all the same.

**Coupons** are only read. Activating one starts a 15-minute countdown to use it, so do that in
Lidl's app at the shop. Muona changes nothing at Lidl.

Lidl has no public API for this. Muona uses the one behind www.lidl.fi, which is undocumented
and can change or close any day. It asks one thing at a time, and when Lidl refuses (HTTP 403 or
429) it stops for at least 15 minutes.

## K-ryhmä receipts

Muona does not log in to K-ryhmä. The K-Ruoka app can share a receipt as a PDF, and Muona reads
those from a folder:

1. Set `MUONA_K_RECEIPTS_DIR` to a folder on the machine that runs Muona, and install
   `pdftotext` there (package `poppler-utils`).
2. In the app, open a receipt, share it as a PDF, and get the file into that folder: a synced
   folder will do.

New files are found at the next question about receipts or purchases, or by the automatic sync.
Muona only reads the folder, and only files named as the app names them (`Kuitti_K….pdf`), also
in folders inside it. A receipt shared twice is one purchase, and deleting a file does not remove
its purchase from the history. A file that cannot be read is named in `problems` until it is
replaced or removed.

The history holds only the receipts you have shared, so its K-ryhmä sums are not everything you
bought there. The kept text ends with the purchase: no payment card section, no warranty slips.
The receipts belong to the main account. Without the setting there is none of this.

## S-kaupat orders and delivery times

Both tools only look. Muona never makes, changes, pays or cancels an order and never
reserves a delivery time, and it does not ask for your address, contact details, payment card
or delivery tracking. An answer is reused for a minute, so a dashboard may poll; `fetchedAt`
says when it was fetched.

**Open orders** (`get_open_orders`):

- **Not purchases yet.** Open orders are not stored and are in no receipt, sum or purchase
  history. S-Etukortti lists a delivered order as a receipt, and the next sync picks it up
  from there, so it is counted once.
- **What counts as open** follows the shop's own order list: everything but cancelled and
  delivered orders and those whose delivery day is over. Prices and contents can still
  change; the shop's remarks on that come along as `priceNotes`.
- **None, or not known?** `accounts` says for each account whether it could be asked
  (`checked`) and, if not, why. `complete` is false when any is missing.

Muona logs in to S-kaupat by itself with the S-tunnus login you made for S-Etukortti. When
only you can renew that login, `needsLogin` is true: finish the S-Etukortti login and ask
again. After a login that failed for another reason Muona waits 20 minutes, and longer each
time it fails again.

The S-kaupat login is kept in `s-kaupat-tokens.json` in the folder of the purchase database
(`s-kaupat-tokens-<key>.json` for an extra account). It is as good as a login, so keep it
private; losing it only costs a new login.

**Delivery times** (`get_delivery_slots`):

- Give a postal code for home delivery (every store that delivers there), a store id from
  `get_stores` for its pickup points (at most 10), or both. This needs no login. Without
  either, Muona uses the delivery area of your newest order, which does need the login.
- The default is a week from today; ask for up to 28 days.
- The shop mostly lists only times that can still be booked. A missing day is full, too late
  or without deliveries, and the shop does not say which. Deliveries within the hour and
  times for contract customers (companies) are left out.

## Several accounts

Muona can read the purchases of several S-ryhmä accounts, for example of everyone in a
household. List them in `accounts.json` beside the purchase database (or in the file
`MUONA_ACCOUNTS_PATH` names), and restart Muona:

```json
[
  { "key": "main", "name": "Matti" },
  { "key": "second", "name": "Maija" }
]
```

- `key` is permanent: files, settings and stored purchases carry it, so changing one later
  makes a new, empty account. Lower-case letters, digits and hyphens, starting with a
  letter, at most 31 characters. `main` is the account Muona has used so far, and it must be
  on the list; it keeps its login and everything stored.
- `name` is what the tools show and accept. Change it whenever you like.

Without the file there is one account and nothing changes. With a mistake in the file Muona
does not start, and says what is wrong.

Each person then logs in with their own S-tunnus: the agent calls `s_etukortti_login_start`
with the `account`. The accounts share no cookies or tokens. An extra account has its own
browser profile (the main one's folder name plus `-<key>`), which is as good as a login, so
keep it private. Its browser starts when it is first needed and then stays running; an idle
one measured about 50 MB on top of the main account's.

- **Covering all accounts:** receipts, purchase history, open orders, syncing, session status and
  login. A Lidl login belongs to one account too, and an account can do without. Each purchase has its `account`, and an `account` parameter limits a tool to one.
  Syncs go through the accounts one after the other. If one fails or needs a login, the
  others go on, and `failedAccounts` names it.
- **Main account only:** shopping lists, past products, S-ryhmä coupons, bonus and discounts.
  Lidl coupons are the main account's unless you name another.

A receipt that two accounts can see is stored and counted once, for the account that was
synced first. An account you take off the list is no longer synced, but its purchases stay
in the history and in the sums, under its key.

## S-ostoslista lists and sharing

S-ostoslista lists belong to the app's **anonymous device identity**, not to the S-tunnus
login: the phone app and Muona each have their own, so with the same login they still see
different lists (verified live). Purchase-history data such as `get_past_products` follows
the S-tunnus; lists do not.

- **Phone → Muona:** in the app, share the list (Jaa) and give the link — or the whole
  "Sinulle on jaettu S-ostoslista: …" message — to `claim_shared_shopping_list`. Muona then
  sees and edits the same list as the phone.
- **Muona → phone:** `share_shopping_list` returns a link; open it on the phone.

Muona's device identity is the `anonymousToken` in `data/s-ostoslista-tokens.json`
(`S_OSTOSLISTA_TOKEN_PATH`). It is fetched once and never replaced — a new one would orphan
every list Muona owns or has joined — so back that file up with the rest of `data/`. An
unreadable token file is moved aside as `….corrupt-<timestamp>` rather than overwritten; if
its anonymous token could not be salvaged, the S-ostoslista tools refuse to fetch a new one
until you copy the `anonymousToken` back into the token file or delete the kept file to
start over with an empty identity.

## Running as a service

Run the HTTP server under a process manager (e.g. a systemd unit with
`WorkingDirectory` set to the repo and `ExecStart=bun run src/index.ts`). Set `PORT` and
`MCP_AUTH_TOKEN` in `.env` (bearer auth). The startup warmup re-opens the S-Etukortti
session from the persistent profile and starts the keepalive.

After updating dependencies, run `bunx playwright install chromium chromium-headless-shell`
before restarting. A new Playwright version looks for a new browser build, and without it
every browser launch fails: S-Etukortti looks logged out, and the K-Ruoka and S-Kaupat
searches stop working. Muona's own deploy script (`scripts/deploy.sh`) does this for you.

Optional remote login screen (bank strong auth), bound to localhost and exposed only over
a private network such as a Tailscale tailnet:

- Run a virtual display, e.g. `Xvfb :<display> -screen 0 480x960x24` (phone-shaped), as a
  service tied to the main one.
- Give the server `DISPLAY=:<display>`, `S_ETUKORTTI_SCREEN_SIZE=480x960` (the S-Etukortti
  browser then runs headed on that display) and `S_ETUKORTTI_REMOTE_SCREEN_URL` (the
  public HTTPS origin of the viewer).
- Expose websockify/noVNC (port 6080) privately, e.g.
  `tailscale serve --bg --https=<port> http://127.0.0.1:6080`. x11vnc (port 5901) and
  websockify/noVNC only run while a screen is open. Packages: `xvfb x11vnc novnc websockify`.

## Install as Claude Code plugin

Requires [Bun](https://bun.sh) installed.

```
/plugin marketplace add midnight-builds/mcp-muona
/plugin install muona@muona
```

Dependencies and Playwright browser are installed automatically on first load.

## Connect via stdio

Runs the server as a subprocess — simplest option for local use.

```bash
git clone https://github.com/midnight-builds/mcp-muona.git
cd mcp-muona
bun install
```

Then add to your MCP client config:

```json
{
  "mcpServers": {
    "muona": {
      "command": "bun",
      "args": ["run", "/path/to/mcp-muona/src/index.ts", "--stdio"]
    }
  }
}
```

## Connect via Streamable HTTP

Run the HTTP server (see [Running as a service](#running-as-a-service)) and point your MCP
client at it:

```json
{
  "mcpServers": {
    "muona": {
      "type": "streamable-http",
      "url": "https://<your-host>/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

For direct bearer token auth, set `MCP_AUTH_TOKEN` in `.env` and use it in the header
above. For OAuth (e.g. claude.ai), configure `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET`
on both the server and your MCP client. Keep the server off the public internet unless
one of these is set.

## Local development

```bash
bun install
cp .env.example .env
bun run dev
```

`bun install` does not download browsers. Install the Chromium build that this
Playwright version expects (again after every Playwright update):

```bash
bunx playwright install chromium chromium-headless-shell
```

The server runs on `http://localhost:3001/mcp` by default (Streamable HTTP). Pass `--stdio` for stdio transport.

Checks, in the order CI runs them; all must pass before merging:

```bash
bun run lint        # Biome and the comment rules
bun run typecheck
bun test            # unit tests in src/
bun run build
bun run test:e2e    # smoke test against the built bundle
```

`bun run check` applies Biome's fixes, and `bun install` sets up a pre-commit hook that
runs lint and the type check.

## Environment variables

| Variable | Description |
|---|---|
| `OAUTH_CLIENT_ID` | OAuth client ID (required for claude.ai) |
| `OAUTH_CLIENT_SECRET` | OAuth client secret (required for claude.ai) |
| `MCP_AUTH_TOKEN` | Static bearer token (alternative to OAuth) |
| `PORT` | Server port (default: 3001) |
| `LOG_LEVEL` | pino log level (default: info) |
| `BROWSER_DATA_DIR` | Persistent browser data directory (default: `.browser-data/`) |
| `MUONA_DB_PATH` | Purchase-history SQLite database (default: `data/receipts.sqlite`) |
| `MUONA_K_RECEIPTS_DIR` | [K-ryhmä receipts](#k-ryhmä-receipts): the folder of the PDFs that the K-Ruoka app shares (default: none) |
| `MUONA_ACCOUNTS_PATH` | [Several accounts](#several-accounts): the file that lists them (default: `accounts.json` in the folder of the purchase database, if there is one) |
| `S_ETUKORTTI_DATA_DIR` | S-Etukortti browser profile holding the login session (default: `.browser-data-s-etukortti/`) |
| `S_ETUKORTTI_KEEPALIVE_HOURS` | How often the S-Etukortti session is refreshed, in hours (default 6, 1–24) |
| `S_ETUKORTTI_SCREEN_SIZE` | e.g. `480x960`: run the S-Etukortti browser headed on `DISPLAY` at this size |
| `S_ETUKORTTI_REMOTE_SCREEN_URL` | Public (tailnet) base URL of the noVNC remote login screen |
| `S_ETUKORTTI_REMOTE_SCREEN_MINUTES` | Remote screen time limit (default 15) |
| `S_OSTOSLISTA_API_KEY` | AppSync API key shipped in the S-ostoslista app (in `.env`) |
| `MUONA_SKIP_WARMUP` | `1` skips opening the browsers at startup (used by the e2e smoke test) |
| `LOGIN_EMAIL` | `bun run login` only: use this email instead of asking for it |
| `S_OSTOSLISTA_TOKEN_PATH` | S-ostoslista token file (default `data/s-ostoslista-tokens.json`); holds the device identity that owns the lists — back it up |

## Usage examples

<img src="example.png" alt="Example: comparing butter prices between Citymarket and Prisma in Lempäälä" width="600">

<img src="example2.png" alt="Example: finding the best price-to-alcohol ratio for fortified wines at Alko" width="600">

## License

[MIT](LICENSE). Original mcp-ruoka code © Panu Linnala; Muona additions © Midnight builds.

## Disclaimer

This project is unofficial and not affiliated with S Group (SOK), S-Etukortti, S-Kaupat,
K Group, K-Ruoka, Lidl, or Alko. Product search uses publicly available data through their
websites; the S-Etukortti, S-ostoslista, S-kaupat order and Lidl tools access only the logged-in
user's own account. Use responsibly.
