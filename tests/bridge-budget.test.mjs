import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { call, codeIn, countCalls, hook, meterBridge, SANDBOX_BRIDGE_LIMIT, sameSite, SESSION_HEADER, store, withBridgeBudget } from "./support.mjs";

test("bridge budget meter rejects the 31st bridge call in one invocation and resets between invocations", async () => {
  assert.equal(SANDBOX_BRIDGE_LIMIT, 30);
  const { ctx } = store();

  const first = meterBridge(ctx, { label: "first-invocation" });
  for (let i = 0; i < 30; i += 1) {
    await first.ctx.storage.shoppers.get(`shopper-${i}`);
  }
  assert.equal(first.calls, 30);
  await assert.rejects(
    async () => first.ctx.email.send({ to: "pat@example.test", subject: "Code", text: "123456" }),
    /first-invocation: sandbox bridge call 31 exceeded 30 \(email\.send\)/,
  );

  // A subsequent invocation gets a fresh 30-call budget.
  const second = meterBridge(ctx, { label: "second-invocation" });
  for (let i = 0; i < 30; i += 1) {
    await second.ctx.cron.list();
  }
  assert.equal(second.calls, 30);
});

test("post-invocation assertion rejects even when a handler catches the 31st-call error and causes zero side effects", async () => {
  const { ctx, sent } = store();
  let swallowed = false;
  await assert.rejects(
    () => withBridgeBudget(ctx, { label: "swallowed-overflow" }, async meteredCtx => {
      for (let i = 0; i < 30; i += 1) {
        await meteredCtx.storage.shoppers.get(`shopper-${i}`);
      }
      try {
        await meteredCtx.email.send({ to: "pat@example.test", subject: "Code", text: "123456" });
      } catch {
        swallowed = true;
      }
      try {
        await meteredCtx.storage.sessions.compareAndSet("sess-overflow", null, { shopperId: "s1" });
      } catch {
        // Also swallowed; first overflow error must still be preserved.
      }
      return { ok: true };
    }),
    /swallowed-overflow: sandbox bridge call 31 exceeded 30 \(email\.send\)/,
  );
  assert.equal(swallowed, true);
  assert.deepEqual(sent, [], "rejected 31st call must not send email");
  assert.equal(ctx.storage.sessions.rows.size, 0, "rejected 32nd call must not mutate storage");

  // Even when the handler throws a different non-budget error after exceeding budget, the budget error wins.
  await assert.rejects(
    () => withBridgeBudget(ctx, { label: "overflow-then-throw" }, async meteredCtx => {
      for (let i = 0; i < 30; i += 1) {
        await meteredCtx.storage.shoppers.get(`shopper-${i}`);
      }
      try {
        await meteredCtx.email.send({ to: "pat@example.test", subject: "Code", text: "123456" });
      } catch {
        throw new Error("unrelated handler failure");
      }
    }),
    /overflow-then-throw: sandbox bridge call 31 exceeded 30 \(email\.send\)/,
  );
  assert.deepEqual(sent, [], "rejected 31st call must have zero side effects");
});

test("countCalls enforces the 30-call default cap and key handlers stay within budget", async () => {
  const { ctx, sent } = store();
  const over = countCalls(ctx, { label: "countCalls-check" });
  for (let i = 0; i < 30; i += 1) {
    await over.ctx.storage.sessions.get(`s-${i}`);
  }
  await assert.rejects(
    async () => over.ctx.storage.sessions.get("s-30"),
    /countCalls-check: sandbox bridge call 31 exceeded 30 \(sessions\.get\)/,
  );
  assert.equal(over.counter.exceeded, true);
  assert.throws(
    () => over.assertWithinBudget(),
    /countCalls-check: sandbox bridge call 31 exceeded 30 \(sessions\.get\)/,
  );

  const installCount = countCalls(ctx, { label: "hook:plugin:install" });
  await hook(installCount.ctx, "plugin:install", {});
  installCount.assertWithinBudget();
  assert.ok(installCount.counter.calls <= SANDBOX_BRIDGE_LIMIT);

  const activateCount = countCalls(ctx, { label: "hook:plugin:activate" });
  await hook(activateCount.ctx, "plugin:activate", {});
  assert.ok(activateCount.counter.calls <= SANDBOX_BRIDGE_LIMIT);

  const startCount = countCalls(ctx, { label: "route:sign-in/start" });
  const started = await call(startCount.ctx, "sign-in/start", { input: { email: "pat@example.test" }, ip: "203.0.113.9" });
  assert.equal(started.ok, true);
  assert.ok(startCount.counter.calls <= SANDBOX_BRIDGE_LIMIT);

  const verifyCount = countCalls(ctx, { label: "route:sign-in/verify" });
  const verified = await call(verifyCount.ctx, "sign-in/verify", {
    input: { email: "pat@example.test", code: codeIn(sent.at(-1)), challenge: started.challenge },
  });
  assert.equal(verified.ok, true);
  assert.ok(verifyCount.counter.calls <= SANDBOX_BRIDGE_LIMIT);

  const sessionCount = countCalls(ctx, { label: "route:session" });
  assert.equal((await call(sessionCount.ctx, "session", { headers: { [SESSION_HEADER]: verified.session } })).ok, true);
  assert.ok(sessionCount.counter.calls <= SANDBOX_BRIDGE_LIMIT);

  const accountReadCount = countCalls(ctx, { label: "route:account:get" });
  const account = await call(accountReadCount.ctx, "account", { method: "GET", headers: { [SESSION_HEADER]: verified.session } });
  assert.equal(account.ok, true);
  assert.ok(accountReadCount.counter.calls <= SANDBOX_BRIDGE_LIMIT);

  const accountSaveCount = countCalls(ctx, { label: "route:account:post" });
  const saved = await call(accountSaveCount.ctx, "account", {
    method: "POST",
    input: JSON.stringify({ formToken: account.formToken, phone: "828-555-0100" }),
    headers: { ...sameSite, [SESSION_HEADER]: verified.session },
  });
  assert.equal(saved.ok, true);
  assert.ok(accountSaveCount.counter.calls <= SANDBOX_BRIDGE_LIMIT);

  const signOutCount = countCalls(ctx, { label: "route:sign-out" });
  assert.equal((await call(signOutCount.ctx, "sign-out", { input: {}, headers: { ...sameSite, [SESSION_HEADER]: verified.session } })).ok, true);
  assert.ok(signOutCount.counter.calls <= SANDBOX_BRIDGE_LIMIT);
});
