# DinkusKit Accounts

Shopper accounts for [DinkusKit Commerce](https://github.com/dinkuskit/commerce) stores on [EmDash](https://emdashcms.com): sign in with an emailed code and saved addresses.

## Status

[Accounts 0.1.0](https://github.com/dinkuskit/accounts/releases/tag/v0.1.0) is published in the EmDash Registry as `dinkus-accounts`. That release was built against EmDash 1.5.0; `main` builds and tests against EmDash 1.6.0. Changes on `main` are not in the installed plugin until a new version is published.

Installing Accounts adds **Shopper accounts** to the EmDash admin, but does not add storefront pages. A compatible storefront calls Accounts from its sign-in and account pages and uses it to fill in the saved address at checkout. If the starter's `/account` still opens `/track-order`, the starter is offering order lookup rather than shopper accounts; installing Accounts alone does not change that redirect.

What the plugin provides:
- **Sign-in with an emailed code.** A shopper gives their email and gets a 6-digit code from the store's own email setup in EmDash. The code lasts 10 minutes and allows 5 tries; a new one can be asked for after 30 seconds. A right code starts a session that lasts 30 days. Expired codes and sessions are cleared twice a day.
- **One delivery address and one phone number** per shopper, as Commerce saves today. The store's account page saves them and its checkout page fills them in. Billing is not saved; checkout keeps "same as delivery".
- One admin page, **Shopper accounts**, that says what works today.
- It asks for one capability, `email:send`, and no network host.

### Shopper routes

The store's own server pages call these public, uncached routes under `/_emdash/api/plugins/<installed-plugin-id>/`, using the ID EmDash assigned at Registry install. Writes must come from the store: its server page sends `Origin`, a browser sends `Sec-Fetch-Site: same-origin`.

Over HTTP, EmDash wraps the plugin's reply in `{ "success": true, "data": ... }`. Check the HTTP response and the outer `success` before reading `data`. A shopper-facing refusal still returns HTTP 200 and `success: true`: the result in `data` has `ok: false` and an `error` with `code` and `message`. Use `data.ok` to tell whether the shopper action succeeded.

| Route | Method | Sends | `data` on success |
|---|---|---|---|
| `sign-in/start` | POST | `{ "email" }` | `{ "ok": true, "email", "expiresAt" }` and emails the code |
| `sign-in/verify` | POST | `{ "email", "code" }` | `{ "ok": true, "email", "session", "expiresAt" }` |
| `session` | GET | header `x-dinkus-accounts-session` | `{ "ok": true, "email", "expiresAt" }` |
| `sign-out` | POST | header `x-dinkus-accounts-session` | `{ "ok": true, "signedOut": true }` |
| `account` | GET | header `x-dinkus-accounts-session` | `{ "ok": true, "email", "phone", "delivery", "formToken", "expiresAt" }` |
| `account` | POST | the header, and `{ "formToken", "phone"?, "delivery"? }` | the same as GET, after saving |

`delivery` has Commerce checkout's shape: `name`, `line1`, `line2` (optional), `city`, `region` (optional), `postalCode` and a two-letter `country`. Send at least one of `phone` or `delivery`. An omitted key keeps the saved value; `null` clears it. A `delivery` object replaces the saved address, so send the complete address even if only one field changed. Omitting `line2` or `region` from a replacement clears that field.

`formToken` comes from the GET that drew the page; a Save whose token belongs to an earlier sign-in (another tab signed out and in) is refused with `STALE_FORM`. Keep `session` in an HttpOnly cookie and pass it back in the `x-dinkus-accounts-session` header. Only a hash of it is stored.

What the first version will do, and what is still open, is in [docs/CHARTER.md](docs/CHARTER.md).

## How it fits with Commerce

- **Accounts owns** the shopper: signing in with an emailed 6-digit code, staying signed in, saved addresses and the account pages.
- **Commerce owns** products, prices, carts, checkout, orders and money. Accounts never changes any of them, and shoppers can always check out as guests.
- Shoppers are not EmDash users. Staff sign in to the EmDash admin; shoppers sign in to the store.
- EmDash keeps each plugin's data to itself, so Accounts cannot read Commerce's orders directly. A storefront with Accounts integration asks Accounts for the signed-in shopper's saved address when it draws checkout. A list of past orders is deferred; until then Commerce offers an order lookup by order number and email ([docs/CHARTER.md](docs/CHARTER.md)).

## Install type

Registry only, sandboxed. The listing copy is in `docs/registry-listing/` and its icon in `assets/listing/`.

## Develop

Node 24 (`.nvmrc`).

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run test:runtime
```

`npm test` builds the plugin, packages it the way the Registry does (failing if the backend passes 128 KiB), and runs the unit tests.
`npm run test:runtime` runs the plugin in the Cloudflare sandbox runner (workerd and a real D1 database, through `@emdash-cms/plugin-test`) using the EmDash version pinned in this checkout. It signs shoppers in and out and exercises saved addresses through EmDash's route dispatcher with local test email capture.

## Release

`.github/workflows/release.yml` publishes to the EmDash Registry when a `vX.Y.Z` tag matching `package.json`'s version is pushed (Run workflow on the tag retries). It runs the checks, prepares the bundle with the pinned `emdash-plugin release prepare`, signs its build provenance, publishes with the pinned EmDash release-action (listing icon included), waits up to 30 minutes for the owner's approval at releases.emdashcms.com, and passes only when the Registry record carries exactly the prepared bundle. The service accepts releases only from a public repository. [`docs/proof/registry-release-authority/`](docs/proof/registry-release-authority/) shows how the service binds a release to the approved repository and workflow, and checks that authority again before it writes.

## Pull requests

Every pull request to `main` runs CI and gets a ClawSweeper review. Only the reviewed commit may merge.

## License

MIT
