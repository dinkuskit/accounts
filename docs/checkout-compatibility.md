# Can shoppers sign in on Template Store?

**Checked 29 December 2026.** In [Template Store `ccb55979`](https://github.com/dinkuskit/template-store/blob/ccb559794ee26e27ace5305448d137ba9c789599/starter/src/pages/account.astro),
`/account` redirects to `/track-order` (HTTP 302). The header and menu also
open order lookup. Shoppers can check out as guests. Installing Accounts
alone leaves these pages unchanged.

## Match the storefront to the installed plugin

The tag and the later source both say 0.2.0. **Check the revision** before
implementing [sign-in](storefront.md#trying-a-code).

| Accounts revision | EmDash target | What the storefront can rely on |
| --- | --- | --- |
| [v0.1.0 · `03543c16`](https://github.com/dinkuskit/accounts/releases/tag/v0.1.0) | 1.5.0 | Latest GitHub Release at the check, published 23 November. |
| [v0.2.0 · `80cd7f2d`](https://github.com/dinkuskit/accounts/tree/80cd7f2db8cd716a824fffe9882ba001ca22af9a) | 1.7.1 | Tag commit dated 14 December UTC. Verification takes `email` and `code`. The tag supports bodyless sign-out and restores a previous code on a refused resend. The Registry listed 0.2.0 separately from GitHub Releases. |
| [Source · `6b52db2c`](https://github.com/dinkuskit/accounts/tree/6b52db2c4467875dc397bb1bf51bda253be1d1d9) | 1.8.0, manifest minimum 1.7.1 | Still labeled 0.2.0. [#16](https://github.com/dinkuskit/accounts/pull/16) changed verification. For newly issued codes, the requesting browser must also return `challenge`. This revision adds `send_limits`. |

At that source revision, [send limits](storefront.md#limits) were 5 per hour
and 20 per day per email address, 30 and 100 respectively per resolved client
network. Cleanup ran every 15 minutes within 26 of the sandbox’s 30 host
calls. [#18](https://github.com/dinkuskit/accounts/pull/18) at `fdc28268`
clarified the storefront and email requirements in the admin and installation
guide. Its sign-in behavior matched `6b52db2c`.

## Where the pieces meet

- **Storefront.** The [starter configuration](https://github.com/dinkuskit/template-store/blob/ccb559794ee26e27ace5305448d137ba9c789599/starter/scripts/lib/store-plugins.mjs)
  omitted Accounts. Checkout did not load saved addresses. [Host `281bb260`](https://github.com/dinkuskit/host/blob/281bb2604d0ee88a8880a79472c72cd75b6d963e/src/contract.ts)
  also lacked an Accounts entry in its plugin IDs.
- **Accounts.** The plugin keeps shoppers and sessions in private storage.
  Its [uncached shopper routes](storefront.md#shopper-routes) accept
  `x-dinkus-accounts-session` for signed-in requests. Staff use EmDash.
  The private **Shopper accounts** page checks `content:edit_any` and
  requires the admin page surface and a staff role of Editor or higher.
- **Email.** Accounts calls EmDash’s `ctx.email.send()` directly.
  [Store emails `3982c48e`](https://github.com/dinkuskit/email/blob/3982c48ed978bd75b983bd310f16618cba194287/emdash-plugin.jsonc)
  uses the same service independently. The [Cloudflare sender guard](https://github.com/dinkuskit/template-store/blob/ccb559794ee26e27ace5305448d137ba9c789599/starter/src/features/store-email/cloudflare-email.ts)
  targets abandoned-cart messages. Test shopper codes separately from
  the sign-in links used by staff.
- **Commerce.** [Order lookup `5a42af61`](https://github.com/dinkuskit/commerce/blob/5a42af6163dd0ef2511c5730b00ce7b0367a599c/src/features/orders/lookup.ts)
  returns one order by number and checkout email. [Order history](CHARTER.md)
  remains deferred. At checkout, Commerce applies [stricter US region and ZIP checks](https://github.com/dinkuskit/commerce/blob/5a42af6163dd0ef2511c5730b00ce7b0367a599c/src/features/checkout-contact/index.ts#L171)
  than Accounts does when saving an address.

## What the check proved

The [29 December test record](https://github.com/dinkuskit/.github/blob/2cd23a7bbdae2d852e7c2b8495997e8579ed28d4/COMPATIBILITY.md#shopper-accounts-integration-details)
used Accounts `6b52db2c`, Node 24.22.1 and EmDash 1.8.0.

- **Local tests.** Type checking, 40 unit tests and 14 workerd/D1 tests passed.
  The Registry backend measured 12,899 bytes with 118,173 bytes to spare.
- **Five simulated checks passed.** They covered the absence of an order
  history route, `EMAIL_UNAVAILABLE` with guest guidance, and `CODE_INVALID`
  without consuming a try when the challenge was missing. A valid challenge
  and code started a site-bound 30-day session. Saving one address and phone
  with `formToken` worked. Bodyless sign-out revoked that session. The admin
  check allowed roles 40 and 50 and refused lower roles, anonymous users
  and the editor panel.
- **Still unverified.** No storefront browser journey, external email or
  direct Registry package download was tested. The npm lookup for
  `@dinkuskit/accounts` returned `E404`.

## Next integration test

1. Configure **Settings → Email** with local mail capture. Install Accounts
   on an EmDash 1.8.0 test store. If using Host’s plugin IDs to mount
   Accounts, add its reviewed ID there. Keep the integration optional.
2. Add server-rendered sign-in and account pages. Follow the [cookie guide](storefront.md#cookies-the-storefront-sets)
   for the challenge and session. Verify saving and signing out in a browser.
3. Prefill checkout on the server, let shoppers correct rejected addresses,
   and test guest checkout and order lookup with Accounts unavailable.

Repeat the check when the plugin, Host IDs or storefront changes. The proposed
release plan gives the changed contract a distinct version (0.3.0), updates
GitHub and the Registry, and checks the [first npm publication](storefront.md#release)
separately.
