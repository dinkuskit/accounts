# DinkusKit Accounts

Shopper accounts for [DinkusKit Commerce](https://github.com/dinkuskit/commerce) stores on [EmDash](https://emdashcms.com): sign in with an emailed code and saved addresses.

## Status

Accounts is released through the EmDash Registry as `dinkus-accounts`; its versions are the [release tags](https://github.com/dinkuskit/accounts/tags). `main` builds and tests against EmDash 1.8.0, and the plugin installs on EmDash 1.7.1 or later (`release.requires` in `emdash-plugin.jsonc`). Changes on `main` are not in the installed plugin until a new version is published.

Installing Accounts adds **Shopper accounts** to the EmDash admin, but does not add storefront pages. A compatible storefront calls Accounts from its sign-in and account pages and uses it to fill in the saved address at checkout. If the starter's `/account` still opens `/track-order`, the starter is offering order lookup rather than shopper accounts; installing Accounts alone does not change that redirect.

What the plugin provides:
- **Sign-in with an emailed code.** A shopper gives their email and gets a 6-digit code from the store's own email setup in EmDash. The code lasts 10 minutes and allows 5 tries; a new one can be asked for after 30 seconds. Only the browser that asked for a code can try it. A right code starts a session that lasts 30 days.
- **Limits on codes sent.** At most 5 an hour and 20 a day to one email address, and 30 an hour and 100 a day for one client IP address (see [Limits](#limits)).
- **Clean-up every 15 minutes.** Each run deletes up to 100 expired sessions, then shares a budget of 10 checked deletions across expired codes and expired limit counters (codes first, then counters with any remaining budget), which keeps it within the 30 calls EmDash's sandbox allows (at most 26 calls per run); the next run takes the rest. An expired row is refused whether or not it has been deleted yet.
- **One delivery address and one phone number** per shopper, as Commerce saves today. The store's account page saves them and its checkout page fills them in. Billing is not saved; checkout keeps "same as delivery".
- One admin page, **Shopper accounts**, that says what works today.
- It asks for one capability, `email:send`, and no network host.

### Shopper routes

The store's own server pages call these public, uncached routes under `/_emdash/api/plugins/<installed-plugin-id>/`, using the ID EmDash assigned at Registry install. A store page runs in the same EmDash site as the plugin, so it can call the route directly through EmDash's runtime (`handlePluginApiRoute`) instead of over HTTP. Either way, writes must come from the store: its server page sends `Origin`, a browser sends `Sec-Fetch-Site: same-origin`.

Over HTTP, EmDash wraps the plugin's reply in `{ "success": true, "data": ... }`. Check the HTTP response and the outer `success` before reading `data`. A shopper-facing refusal still returns HTTP 200 and `success: true`: the result in `data` has `ok: false` and an `error` with `code` and `message`. Use `data.ok` to tell whether the shopper action succeeded.

| Route | Method | Sends | `data` on success |
|---|---|---|---|
| `sign-in/start` | POST | `{ "email" }` | `{ "ok": true, "email", "challenge", "expiresAt" }` and emails the code |
| `sign-in/verify` | POST | `{ "email", "code", "challenge" }` | `{ "ok": true, "email", "session", "expiresAt" }` |
| `session` | GET | header `x-dinkus-accounts-session` | `{ "ok": true, "email", "expiresAt" }` |
| `sign-out` | POST | header `x-dinkus-accounts-session` | `{ "ok": true, "signedOut": true }` |
| `account` | GET | header `x-dinkus-accounts-session` | `{ "ok": true, "email", "phone", "delivery", "formToken", "expiresAt" }` |
| `account` | POST | the header, and `{ "formToken", "phone"?, "delivery"? }` | the same as GET, after saving |

`delivery` has Commerce checkout's shape: `name`, `line1`, `line2` (optional), `city`, `region` (optional), `postalCode` and a two-letter `country`. Send at least one of `phone` or `delivery`. An omitted key keeps the saved value; `null` clears it. A `delivery` object replaces the saved address, so send the complete address even if only one field changed. Omitting `line2` or `region` from a replacement clears that field.

`formToken` comes from the GET that drew the page; a Save whose token belongs to an earlier sign-in (another tab signed out and in) is refused with `STALE_FORM`.

### Cookies the storefront sets

The plugin sets no cookies. The storefront keeps two values it returns, each in a cookie of its own; the plugin stores only a hash of each.

| Value | From | Sent back as | `Max-Age` |
|---|---|---|---|
| `challenge` | `sign-in/start` | `challenge` in the body of `sign-in/verify` | 600 (10 minutes, as the code) |
| `session` | `sign-in/verify` | the `x-dinkus-accounts-session` header | 2592000 (30 days, as the session) |

Set both like this, with names of your choice after `__Host-`:

```
Set-Cookie: __Host-accounts-session=<session>; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000
```

- `__Host-` makes the browser accept the cookie only with `Secure`, `Path=/` and no `Domain`, so another subdomain cannot set or read it.
- `Secure` keeps it off plain HTTP, and `HttpOnly` away from page scripts.
- `SameSite=Lax` keeps it off other sites' form posts, while a link to the store still arrives signed in.

Clear the challenge cookie after a successful `sign-in/verify`, and the session cookie after `sign-out` or `SESSION_DENIED`. Never put the challenge in the page, a link or the email: it is what shows that the browser typing the code is the one that asked for it.

### Trying a code

A try counts only when it carries the challenge from the request that sent the code. Without a matching challenge, the answer is always `CODE_INVALID`, even for the right code, and nothing is written. So a stranger can neither use up a shopper's 5 tries nor learn whether an address has a code. With it, the shopper is also told when the code ran out (`CODE_EXPIRED`) or has had 5 tries (`CODE_EXHAUSTED`).

A storefront that does not send `challenge` cannot sign anyone in with this version, so update the storefront together with the plugin. A code sent by an earlier version has no challenge: it still works until it expires, with its 5 tries, and any refusal is `CODE_INVALID`.

### Limits

`sign-in/start` answers `RATE_LIMITED` in the 30 seconds after a code, and when one of these is reached:

| Codes sent to or for | In any hour | In any 24 hours |
|---|---|---|
| one email address | 5 | 20 |
| one client IP address (IPv6: one /64 network) | 30 | 100 |

The answer is the same whether or not the address belongs to a shopper. The counters are kept under a hash of the address and expire a day after the last code. A code the email provider refuses does not count against the email address, but does count against the client.

The client's IP address is the one EmDash resolves for the request; Accounts reads no header itself. On Cloudflare that is `CF-Connecting-IP`, used only when the request carries Cloudflare's `cf` object. Behind another proxy it is a header named in EmDash's `trustedProxyHeaders` setting or `EMDASH_TRUSTED_PROXY_HEADERS`. **When EmDash resolves none, only the email address limits apply.** That is the case when a store page builds a new `Request` for the plugin without passing on the shopper's `cf` and `CF-Connecting-IP`. A store page that calls over HTTP should check which address arrives: if it is the server's own, all shoppers share one client limit.

What the first version will do, and what is still open, is in [docs/CHARTER.md](docs/CHARTER.md).

## How it fits with Commerce

- **Accounts owns** the shopper: signing in with an emailed 6-digit code, staying signed in, saved addresses and the account pages.
- **Commerce owns** products, prices, carts, checkout, orders and money. Accounts never changes any of them, and shoppers can always check out as guests.
- Shoppers are not EmDash users. Staff sign in to the EmDash admin; shoppers sign in to the store.
- EmDash keeps each plugin's data to itself, so Accounts cannot read Commerce's orders directly. A storefront with Accounts integration asks Accounts for the signed-in shopper's saved address when it draws checkout. A list of past orders is deferred; until then Commerce offers an order lookup by order number and email ([docs/CHARTER.md](docs/CHARTER.md)).

## Install type

Stores install Accounts from the EmDash Registry, where it runs sandboxed. The listing copy is in `docs/registry-listing/` and its icon in `assets/listing/`.

The release workflow also publishes the same build to npm as `@dinkuskit/accounts`, as the other DinkusKit plugins do, for sites that register plugins in their own code. Its peer dependency is the exact EmDash version it was built and tested with. The package's first npm version is still to be published.

## Develop

Node 24 (`.nvmrc`).

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run test:runtime
```

`npm test` builds the plugin, packages it the way the Registry does (failing if the backend passes 128 KiB), and runs the unit tests.
`npm run test:runtime` runs the plugin in the Cloudflare sandbox runner (workerd and a real D1 database, through `@emdash-cms/plugin-test`) using the EmDash version pinned in this checkout. It signs shoppers in and out and exercises saved addresses, the code limits and the clean-up through EmDash's route dispatcher with local test email capture.

## Release

`.github/workflows/release.yml` publishes to the EmDash Registry when a `vX.Y.Z` tag matching `package.json`'s version is pushed (Run workflow on the tag retries). It runs the checks, prepares the bundle with the pinned `emdash-plugin release prepare`, signs its build provenance, publishes with the pinned EmDash release-action (listing icon included), waits up to 30 minutes for the owner's approval at releases.emdashcms.com, and passes only when the Registry record carries exactly the prepared bundle. After that, the shared DinkusKit npm workflow publishes the same version to npm with trusted publishing (OIDC, no stored token). npm accepts that only for a package that already exists, so an owner publishes the first version by hand and then names `release.yml` as the package's trusted publisher. The service accepts releases only from a public repository. [`docs/proof/registry-release-authority/`](docs/proof/registry-release-authority/) shows how the service binds a release to the approved repository and workflow, and checks that authority again before it writes.

## Pull requests

Every pull request to `main` runs CI and gets a review of its exact commit. Only the reviewed commit may merge.

## License

MIT
