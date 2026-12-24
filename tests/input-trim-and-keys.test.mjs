import test from "node:test";
import assert from "node:assert/strict";
import { call, sameSite, SESSION_HEADER, SITE, signIn, store } from "./support.mjs";

const DELIVERY = { name: "\tPat Shopper\n", line1: " 1 Main St ", city: "Springfield\n", region: "IL", postalCode: "62701\t", country: " us " };

test("trims tabs and newlines in email, phone and address fields", async () => {
  const { ctx, sent } = store();
  const started = await call(ctx, "sign-in/start", { input: { email: "\tPat@Example.test\n" } });
  assert.equal(started.ok, true);
  assert.equal(started.email, "Pat@Example.test");
  const { session } = await signIn(ctx, sent, "alex@example.test");
  const formToken = (await call(ctx, "account", { method: "GET", headers: { [SESSION_HEADER]: session } })).formToken;
  const saved = await call(ctx, "account", {
    method: "POST",
    headers: { ...sameSite, [SESSION_HEADER]: session },
    input: JSON.stringify({ formToken, phone: "\t555-0100\n", delivery: DELIVERY }),
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.phone, "555-0100");
  assert.deepEqual(saved.delivery, { name: "Pat Shopper", line1: "1 Main St", city: "Springfield", region: "IL", postalCode: "62701", country: "US" });
});

test("refuses comma-joined object keys on sign-in routes", async () => {
  const { ctx } = store();
  const r1 = await call(ctx, "sign-in/start", { input: { "code,email": "123456" } });
  const r2 = await call(ctx, "sign-in/verify", { input: { "code,email": "123456" } });
  assert.equal(r1.error.code, "INVALID_INPUT");
  assert.equal(r2.error.code, "INVALID_INPUT");
});

test("allows @ in query strings and refuses credentialed origins", async () => {
  const { ctx, sent } = store();
  const { session } = await signIn(ctx, sent, "alex@example.test");
  const okRes = await call(ctx, "session", { method: "GET", url: `${SITE}/_emdash/api/plugins/dinkus-accounts/session?next=/@pat&email=a@b.test`, headers: { [SESSION_HEADER]: session } });
  assert.equal(okRes.ok, true);
  const bad1 = await call(ctx, "session", { method: "GET", url: "https://user@shop.example.test/_emdash/api/plugins/dinkus-accounts/session", headers: { [SESSION_HEADER]: session } });
  const bad2 = await call(ctx, "session", { method: "GET", url: "https://shop.example.test@other.example.test/_emdash/api/plugins/dinkus-accounts/session", headers: { [SESSION_HEADER]: session } });
  assert.equal(bad1.error.code, "ORIGIN_DENIED");
  assert.equal(bad2.error.code, "ORIGIN_DENIED");
});
