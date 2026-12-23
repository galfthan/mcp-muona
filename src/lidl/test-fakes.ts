// A Lidl to test against: its login redirects, receipts and coupons, all
// invented. It checks what a real server could not tell us: that every cookie
// stays with its host and that no request pretends to be something else.

import type { LidlCookie } from "./cookies.ts";
import { type Fetch, USER_AGENT } from "./http.ts";

export type FakeArticle = {
	line: number;
	id: string;
	name: string;
	price: string;
	quantity?: string;
};

// The name line, and for several pieces or a weight a second line after it.
export function article({ line, id, name, price, quantity }: FakeArticle): string {
	const open = (n: number) =>
		`<span id="purchase_list_line_${n}" class="article" data-art-id="${id}"` +
		`${quantity === undefined ? "" : ` data-art-quantity="${quantity}"`} data-unit-price="${price}"` +
		` data-tax-type="B" data-art-description="${name}">`;
	const first = `${open(line)}${name}                 9,99 B</span>`;
	if (quantity === undefined) return first;
	const amount = quantity.includes(",")
		? `${quantity} kg x ${price} &euro;/kg`
		: `${quantity} x ${price}`;
	return `${first}\n${open(line + 1)}      ${amount} </span>`;
}

export function discount(line: number, label: string, amount: string): string {
	const open = (extra: string) =>
		`<span id="purchase_list_line_${line}" class="discount${extra}" data-promotion-id="P-${line}">`;
	return (
		`${open("")}  </span>${open(" css_bold")}${label}</span>` +
		`${open("")}        </span>${open(" css_bold")}${amount}</span>`
	);
}

export function receiptHtml(lines: string[]): string {
	return `<html><head><style type=text/css>.css_bold { font-weight:bold }</style></head>
<body>
<pre>
<span class="header"><span id="header_line_1">            Lidl Testil&auml;           </span>
</span><span class="purchase_list"><span id="purchase_list_line_0" class="currency" data-currency="&euro;">                                   &euro;</span>
${lines.join("\n")}
</span><span class="purchase_summary"><span id="purchase_summary_1">----------------------------------------</span>
<span id="purchase_summary_2" class="css_bold">YHTEENS&Auml;</span><span id="purchase_summary_2" class="css_bold">     9,99</span>
<span id="purchase_summary_3" data-tender-description="KORTTI">KORTTI                              9,99</span>
</span><span class="vat_info"><span id="vat_info_line_2" data-tax-type="B">B 13,5 %   9,99   1,00</span>
</span></pre>
</body></html>`;
}

export type FakeReceipt = { id: string; date: string; totalAmount: number; html: string | null };

export function fakeReceipt(id: string, date: string, euros: number): FakeReceipt {
	const price = euros.toFixed(2).replace(".", ",");
	const html = receiptHtml([article({ line: 1, id: "1", name: `Testituote ${id}`, price })]);
	return { id, date: `${date}T13:15:48+00:00`, totalAmount: euros, html };
}

export type FakeCoupon = { id: string; isActivated: boolean } & Record<string, unknown>;

const SHOP = "https://www.lidl.fi";
const ACCOUNTS = "https://accounts.lidl.com";

export const cookie = (domain: string, name: string, value: string): LidlCookie => ({
	domain,
	name,
	value,
	path: "/",
	expires: -1,
	secure: true,
	httpOnly: true,
	sameSite: "Lax",
});

const json = (body: unknown, headers: [string, string][] = []) =>
	new Response(JSON.stringify(body), {
		headers: [["content-type", "application/json"], ...headers],
	});

const redirect = (to: string, headers: [string, string][] = []) =>
	new Response(null, { status: 302, headers: [["location", to], ...headers] });

export class FakeLidl {
	receipts: FakeReceipt[] = [];
	coupons: FakeCoupon[] = [];
	// The login at accounts.lidl.com. Its cookie changes at every renewal, and
	// only the newest one works.
	ssoAlive = true;
	sso = 0;
	token = 0;
	requests: string[] = [];
	// Answers a request in its place when it returns something.
	intercept: (method: string, url: URL) => Response | Error | null = () => null;

	// What a browser holds right after a login.
	cookies(): LidlCookie[] {
		return [
			cookie("www.lidl.fi", "authToken", `secret-token-${this.token}`),
			cookie(".lidl.fi", "ldi-session-info", "secret-info"),
			cookie("accounts.lidl.com", "idsrv.session", `secret-sso-${this.sso}`),
			cookie("accounts.lidl.com", ".AspNetCore.Identity.Application", "secret-identity"),
			cookie(".example.test", "tracker", "secret-foreign"),
		];
	}

	// The half hour is over.
	expireToken(): void {
		this.token += 1;
	}

	requestsTo(path: string): string[] {
		return this.requests.filter((request) => request.includes(path));
	}

	fetch: Fetch = async (href, init) => {
		const url = new URL(href);
		const headers = new Headers(init.headers);
		const method = init.method ?? "GET";
		const cookies = new Map(
			(headers.get("cookie") ?? "").split("; ").map((pair): [string, string] => {
				const at = pair.indexOf("=");
				return [pair.slice(0, at), pair.slice(at + 1)];
			}),
		);
		this.requests.push(`${method} ${url.host}${url.pathname}${url.search}`);
		if (init.redirect !== "manual") throw new Error("redirects must be followed by hand");
		if (headers.get("user-agent") !== USER_AGENT) throw new Error("a disguised request");
		if (cookies.has("tracker")) throw new Error("a foreign cookie was sent");
		if (cookies.has(url.origin === SHOP ? "idsrv.session" : "authToken")) {
			throw new Error("a cookie went to the wrong host");
		}
		const answer = this.intercept(method, url);
		if (answer instanceof Error) throw answer;
		if (answer) return answer;
		if (url.origin === ACCOUNTS) return this.accounts(url, cookies);
		if (url.origin !== SHOP) throw new Error(`asked ${url.origin}`);
		return this.shop(method, url, headers, cookies);
	};

	private accounts(url: URL, cookies: Map<string, string>): Response {
		if (url.pathname !== "/connect/authorize") return new Response("", { status: 404 });
		if (!this.ssoAlive || cookies.get("idsrv.session") !== `secret-sso-${this.sso}`) {
			return new Response("<html>Kirjaudu</html>", { headers: { "content-type": "text/html" } });
		}
		this.sso += 1;
		return redirect(`${SHOP}/user-api/signin-oidc?code=secret-code`, [
			["set-cookie", `idsrv.session=secret-sso-${this.sso}; path=/; secure; httponly`],
		]);
	}

	private shop(method: string, url: URL, headers: Headers, cookies: Map<string, string>): Response {
		const live = cookies.get("authToken") === `secret-token-${this.token}`;
		switch (url.pathname) {
			case "/user-api/login":
				return live
					? redirect("/mla/api/v1/token")
					: redirect("/user-api/oauth2/authorization/sso-fi", [
							["set-cookie", "ldi_redirect=x; Path=/user-api"],
						]);
			case "/user-api/oauth2/authorization/sso-fi":
				return redirect(`${ACCOUNTS}/connect/authorize?client_id=finlandretailclient`);
			case "/user-api/signin-oidc":
				if (cookies.get("ldi_redirect") !== "x") return new Response("", { status: 400 });
				this.token += 1;
				return redirect("/user-api/login", [
					["set-cookie", `authToken=secret-token-${this.token}; Path=/; Max-Age=31536000; Secure`],
					["set-cookie", "ldi_redirect=; Path=/user-api; Max-Age=0"],
				]);
			case "/mla/api/v1/token":
				return live
					? json({ token: `secret-bearer-${this.token}`, source: "cookie" })
					: redirect("/user-api/login");
		}
		if (!live) return new Response(null, { status: 401 });
		if (url.pathname.startsWith("/mre/")) return this.tickets(url);
		return this.promotions(method, url, headers, cookies);
	}

	private tickets(url: URL): Response {
		if (url.searchParams.get("country") !== "FI") return new Response("", { status: 400 });
		const id = url.pathname.split("/tickets/")[1];
		if (id === undefined) {
			const page = Number(url.searchParams.get("page"));
			const items = this.receipts.slice((page - 1) * 10, page * 10).map((receipt) => ({
				id: receipt.id,
				date: receipt.date,
				totalAmount: receipt.totalAmount,
				articlesCount: 1,
				store: "Testilä",
				isHtml: receipt.html !== null,
				vendor: null,
				badges: { coupons: 0, invoice: false, returns: false, isAvailable: true },
			}));
			return json({ page, size: 10, totalCount: this.receipts.length, items });
		}
		const receipt = this.receipts.find((r) => r.id === id);
		if (!receipt) return new Response("", { status: 404 });
		const store = { name: "Testilä", address: "Testitie 1", postalCode: "00000", locality: "X" };
		return json({
			ticket: {
				id,
				date: receipt.date.slice(0, 19),
				store,
				htmlPrintedReceipt: receipt.html,
				totalAmount: 0,
			},
			coupons: [],
		});
	}

	private promotions(
		method: string,
		url: URL,
		headers: Headers,
		cookies: Map<string, string>,
	): Response {
		const allowed = headers.get("authorization") === `Bearer secret-bearer-${this.token}`;
		if (url.pathname === "/prm/antiforgerytoken") {
			if (!allowed) return new Response(null, { status: 401 });
			return json({}, [["set-cookie", "XSRF-TOKEN=secret-csrf; Path=/"]]);
		}
		if (url.pathname === "/prm/api/v1/FI/promotionslist") {
			const activatedCount = this.coupons.filter((c) => c.isActivated).length;
			return json({ sections: [{ id: "AllStores", promotions: this.coupons }], activatedCount });
		}
		const id = /^\/prm\/api\/v1\/FI\/promotions\/([^/]+)\/activation$/.exec(url.pathname)?.[1];
		const coupon = this.coupons.find((c) => c.id === id);
		const csrf = headers.get("x-csrf-token");
		if (!coupon || !allowed || csrf !== "secret-csrf" || cookies.get("XSRF-TOKEN") !== csrf) {
			return new Response("", { status: 400 });
		}
		if (coupon.isActivated === (method === "POST")) {
			return new Response("PromotionIsProcessing", { status: 412 });
		}
		coupon.isActivated = method === "POST";
		return new Response(null, { status: 202 });
	}
}
