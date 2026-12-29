# DinkusKit Accounts

Let returning shoppers sign in with a six-digit email code and reuse their
delivery address and phone number at checkout. Guest checkout stays available.

## Before you install

Check your store’s **Account** link. If it opens `/track-order`, the store
offers order lookup and still needs sign-in and account pages. Installing
Accounts adds **Shopper accounts** to the EmDash admin. The storefront
provides the pages shoppers visit.

1. Choose a sender in **Settings → Email**.
2. Install **DinkusKit Accounts** (`dinkus-accounts`) from the EmDash Registry.
   The plugin uses `email:send` to deliver sign-in codes.
3. On a test storefront, use an inbox you control. Signing in sends a
   real code. Save a sample address and start checkout to check the prefill.
   The address stays saved even if you leave without ordering.

## Building the storefront

Use the [storefront guide](https://github.com/dinkuskit/accounts/blob/main/docs/storefront.md) for the
[shopper routes](https://github.com/dinkuskit/accounts/blob/main/docs/storefront.md#shopper-routes),
[cookies](https://github.com/dinkuskit/accounts/blob/main/docs/storefront.md#cookies-the-storefront-sets) and
[limits](https://github.com/dinkuskit/accounts/blob/main/docs/storefront.md#limits). The guide follows current source.
The browser that requests the code must return the challenge when verifying
it. Check the [release you installed](https://github.com/dinkuskit/accounts/tags)
before integrating. Version 0.2.0 predates this browser requirement.

Accounts keeps one delivery address and one phone number per shopper.
[Commerce](https://github.com/dinkuskit/commerce) owns orders and checkout.
Shoppers use the store’s sign-in, separate from staff access to EmDash.
See the [charter](https://github.com/dinkuskit/accounts/blob/main/docs/CHARTER.md) for the scope of order history.

## Develop

Use the Node version in [`.nvmrc`](https://github.com/dinkuskit/accounts/blob/main/.nvmrc). The runtime suite captures email locally.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run test:runtime
```

[Release process](https://github.com/dinkuskit/accounts/blob/main/docs/storefront.md#release) · [DinkusKit](https://github.com/dinkuskit) · MIT
