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
3. On a compatible test storefront, sign in with a test address. Save a
   delivery address, then start checkout to check the prefill. You can stop
   before placing an order.

## Building the storefront

Use the [storefront guide](https://github.com/dinkuskit/accounts/blob/main/docs/storefront.md) for the
[shopper routes](https://github.com/dinkuskit/accounts/blob/main/docs/storefront.md#shopper-routes),
[cookies](https://github.com/dinkuskit/accounts/blob/main/docs/storefront.md#cookies-the-storefront-sets) and
[limits](https://github.com/dinkuskit/accounts/blob/main/docs/storefront.md#limits). Check the [installed version](https://github.com/dinkuskit/accounts/tags)
before integrating. On this branch, the browser that requests the code must
also supply the challenge when verifying it.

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
