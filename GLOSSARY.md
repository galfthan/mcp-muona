# Glossary

Domain terms for accounts, authentication, chains and online orders. Code, logs and docs use these names.

**Account** — one person's S-tunnus as Muona knows it: a permanent key and a
display name from accounts.json. Everything below exists once per account and is
never shared. The **main account** (key `main`) is the one Muona has without any
configuration; the others are **extra accounts**.
_Avoid_: "user", "profile" (that is the browser's folder).

**Chain** — whose shop a purchase is from: `s-ryhma`, `lidl` or `k-ryhma`. Every stored
receipt has one. Not the web stores of the product search, which are
`k-ruoka`, `s-kaupat` and `alko`.
_Avoid_: "store" for it; that is one shop.

**Import** — reading the receipts that have come into the K-ryhmä folder as PDFs.
There is no K-ryhmä login or sync: only what the user shares is known.
_Avoid_: "K-Ruoka receipts"; K-Ruoka is the web store of the product search.

**Kind** — what a line of a receipt is: `product`, `deposit`, `fuel`, `fee` and so on.
Worked out from the line each time it is read.

**Category** — what goods a product is (`dairy_eggs`, `household`, ...), and through it
whether it is food. Stored once per product name; only lines of the kind `product` have one.
`unknown` when nobody has decided it.
_Avoid_: "kind" for it.

**Stored under** — the account a purchase belongs to in the database: the first
one whose sync listed it. It never changes afterwards.

**S-tunnus SSO session** — the identity-provider session at tunnistus.s-ryhma.fi,
held as cookies in the persistent S-Etukortti browser profile. Long-lived
(hundreds of hours observed). Shared by every S-group service we log in to.
_Avoid_: "the session" unqualified.

**App session** — a single service's own logged-in state on top of the SSO
session. For S-Etukortti: s-etukortti.fi cookies plus a CSRF token, dying in
under an hour. For S-ostoslista: the anonymous + access/refresh token chain.
For S-kaupat: the access/refresh token pair its web page keeps in localStorage.
_Avoid_: "login" for this; a login is what creates one.

**Silent login** — a login that completes without a human because the SSO
session is still alive (submit the saved email, land back on the service).
Takes seconds. The only kind of login the code ever starts on its own.

**Human login** — a login that needs an email one-time code, a captcha or
strong authentication (bank ID, done through the remote login screen). Never
automated: the code only drives the steps a human feeds it.

**Relogin** — the automatic attempt, after an app session is found expired, to
restore it with a silent login. Shared: every caller that hit the expiry waits
for the same attempt.

**Human step** — a captcha, one-time-code or strong-authentication screen. An
automatic flow that reaches one stops there and hands its open page over to a
human login, so the code it already mailed is the one the human types.

**Handed-over login** — a human login that took over an automatic flow's page
at a human step. One handed over from an S-ostoslista flow lands on the
S-ostoslista callback, not on s-etukortti.fi: S-ostoslista gets its tokens, and
the S-Etukortti app session is restored by the next relogin on the revived SSO.
One handed over from an S-kaupat flow lands on the S-kaupat page, whose stored
login goes to S-kaupat the same way.

**Relogin block** — persisted flag set when an automatic flow reaches a
recognised human step. While set, no automatic flow starts, so each SSO expiry
costs one one-time-code email, whichever service notices it first. While set, a
human login is forced through the IdP. Cleared only by a completed login that
went through the IdP (a handed-over one only once its callback was exchanged:
a cancelled or error callback proves nothing about the SSO).

**Cooldown** — the 20-minute wait after a *failed* relogin (network error,
site hiccup) before another may start; the automatic S-ostoslista login waits
the same after a failed flow, and the S-kaupat login the same at first, doubling
up to a day while it keeps failing. Any login that completes afterwards (a human
finishing a handed-over relogin, a manual login) lifts it. A successful relogin
starts no cooldown.

**Minimum relogin interval** — the 10 minutes after a *successful* relogin
completed in which another relogin is declined (still_unauthorized) while the
app session still looks alive (a CSRF token is issued but the API answers
401/403): a relogin would not fix that, so no IdP flow runs. A CSRF refresh
that answers logged out (a real logout) allows the relogin inside the window.

**IdP lease** — the in-process right to drive the shared SSO cookie jar.
Exclusive for human logins and silent logins; shared for background page
navigations, which never run while a human login holds it.

**Profile lock** — the cross-process lock on a browser profile directory, so
the server and `bun run login` never open the same profile at once.

**Lidl login** — the cookies of a login a human made at www.lidl.fi, handed over
to Muona (`adoptLidlSession`). One per account and optional. It holds the shop's
own token, which lasts half an hour, and the login at accounts.lidl.com behind it.

**Lidl renewal** — getting a new token by walking the site's login redirects.
Works without a human while the login at accounts.lidl.com is alive; once Lidl
shows its login page instead, the Lidl login has run out.

**Open order** — an online order at s-kaupat.fi that is neither delivered nor
cancelled. Read live and never stored; it becomes a purchase only as the
S-Etukortti receipt of its delivery.
_Avoid_: "purchase", "receipt" for it.

**Delivery slot** — one time window at s-kaupat.fi in which an order can be
delivered or picked up, with its own price. Muona looks at slots and never
reserves one.

**Delivery area** — what the shop hangs its slots on: a store's home-delivery
district or one pickup point. A postal code can be in several.

**Change deadline** — until when the shop takes changes to an order. It belongs
to the delivery slot, not to when the order was made.
