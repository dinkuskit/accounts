# Connecting a storefront to Accounts

This guide follows the source on the default branch. Match your storefront to
the [version installed on your site](https://github.com/dinkuskit/accounts/tags).
The sign-in flow here requires a browser challenge. Read [Trying a code](#trying-a-code)
before upgrading an existing integration. For Template Store, check
[which sign-in flow the store supports](checkout-compatibility.md).

## Shopper routes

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

## Cookies the storefront sets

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

## Trying a code

A try counts only when it carries the challenge from the request that sent the code. Without a matching challenge, the answer is always `CODE_INVALID`, even for the right code, and nothing is written. So a stranger can neither use up a shopper's 5 tries nor learn whether an address has a code. With it, the shopper is also told when the code ran out (`CODE_EXPIRED`) or has had 5 tries (`CODE_EXHAUSTED`).

A storefront that does not send `challenge` cannot sign anyone in with this version, so update the storefront together with the plugin. A code sent by an earlier version has no challenge: it still works until it expires, with its 5 tries, and any refusal is `CODE_INVALID`.

## Limits

`sign-in/start` answers `RATE_LIMITED` in the 30 seconds after a code, and when one of these is reached:

| Codes sent to or for | In any hour | In any 24 hours |
|---|---|---|
| one email address | 5 | 20 |
| one client IP address (IPv6: one /64 network) | 30 | 100 |

The answer is the same whether or not the address belongs to a shopper. The counters are kept under a hash of the address and expire a day after the last code. A code the email provider refuses does not count against the email address, but does count against the client.

The client's IP address is the one EmDash resolves for the request; Accounts reads no header itself. On Cloudflare that is `CF-Connecting-IP`, used only when the request carries Cloudflare's `cf` object. Behind another proxy it is a header named in EmDash's `trustedProxyHeaders` setting or `EMDASH_TRUSTED_PROXY_HEADERS`. **When EmDash resolves none, only the email address limits apply.** That is the case when a store page builds a new `Request` for the plugin without passing on the shopper's `cf` and `CF-Connecting-IP`. A store page that calls over HTTP should check which address arrives: if it is the server's own, all shoppers share one client limit.

## Expired records

Accounts rejects expired records even before cleanup. Every 15 minutes it
deletes up to 100 expired sessions. It then checks up to ten expired codes
and rate counters for deletion, starting with codes. Each run uses at most
26 of the 30 host calls available in the EmDash sandbox.

## Testing and packaging

The source targets EmDash 1.8.0. The [manifest](../emdash-plugin.jsonc)
sets the Registry minimum to 1.7.1. The plugin asks for `email:send` and
no network hosts. The store supplies the shopper-facing pages.

The runtime suite uses workerd, D1 and local email capture. It exercises
sign-in, sign-out, saved addresses, limits and cleanup through EmDash’s
route dispatcher. The unit suite also checks the 128 KiB Registry file limit.

## Release

The [release workflow](../.github/workflows/release.yml) runs on a
`vX.Y.Z` tag matching `package.json`. Retry it on the same tag with **Run workflow**.
It checks and prepares the bundle, signs the build provenance and submits the
listing to the EmDash Registry. The owner has 30 minutes to approve the release
at releases.emdashcms.com. The recorded bundle must match the prepared bundle.

The service accepts public repositories only. See the
[release evidence](proof/registry-release-authority/) for how it verifies the
repository and workflow before writing.

After Registry verification, the shared npm workflow publishes the same
version using trusted publishing. The owner publishes the first version
manually and registers `release.yml` as the trusted publisher.

## Pull requests

Every pull request to `main` runs CI and gets a review of its exact commit. Only the reviewed commit may merge.

## License

MIT
