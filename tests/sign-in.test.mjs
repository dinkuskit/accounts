import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import plugin from "../dist/plugin.mjs";

import { clientNetwork } from "../src/shared.ts";
import { call, codeIn, countCalls, sameSite, SESSION_HEADER, SITE, signIn, store } from "./support.mjs";

const declined = () => new Error("The email provider declined the message before accepting it");
const codeRow = ctx => ctx.storage.sign_in_codes.rows.get("pat@example.test").value;
const limitRow = (ctx, key) => ctx.storage.send_limits.rows.get(sha256(key))?.value;
const wrongFor = code => (code === "000000" ? "111111" : "000000");
const verify = (ctx, code, challenge, email = "pat@example.test") =>
  call(ctx, "sign-in/verify", { input: { email, code, ...(challenge === undefined ? {} : { challenge }) } });
const cleanUp = ctx => plugin.hooks.cron({ name: "accounts-cleanup", scheduledAt: "" }, ctx);
const CODE_INVALID = { ok: false, error: { code: "CODE_INVALID", message: "That sign-in code is not right. Check the latest email, or ask for a new code." } };
const sha256 = text => createHash("sha256").update(text).digest("hex");
function timedOut() {
  const error = new Error("SMTP operation timed out after 25000ms");
  error.name = "TimeoutError";
  return error;
}

test("the plugin has the admin route and five public shopper routes", () => {
  assert.deepEqual(Object.keys(plugin.routes).sort(), ["account", "admin", "session", "sign-in/start", "sign-in/verify", "sign-out"]);
  for (const name of ["account", "session", "sign-in/start", "sign-in/verify", "sign-out"]) {
    assert.equal(plugin.routes[name].public, true);
    assert.equal(plugin.routes[name].cacheControl, "no-store");
  }
  assert.deepEqual(plugin.routes.session.methods, ["GET"]);
  assert.deepEqual(plugin.routes["sign-out"].request.headers.sort(), ["origin", "sec-fetch-site", SESSION_HEADER].sort());
});

test("a shopper signs in with an emailed code, stays signed in, and signs out", async () => {
  const { ctx, sent } = store();
  const started = await call(ctx, "sign-in/start", { input: { email: " Pat@Example.test " } });
  assert.equal(started.ok, true);
  assert.equal(started.email, "Pat@Example.test");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "Pat@Example.test");
  assert.match(sent[0].subject, /^Your Corner Shop sign-in code: \d{6}$/);
  assert.match(sent[0].text, /expires in 10 minutes/);
  assert.match(started.challenge, /^[0-9a-f]{64}$/);
  const stored = ctx.storage.sign_in_codes.rows.get("pat@example.test").value;
  assert.equal(stored.challengeVerifier, sha256(`pat@example.test:${started.challenge}`), "only a hash of the challenge is stored");
  assert.doesNotMatch(sent[0].subject + sent[0].text, new RegExp(started.challenge), "the email never carries the challenge");
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(codeIn(sent[0])), "the code itself is never stored");

  const verified = await call(ctx, "sign-in/verify", { input: { email: "Pat@Example.test", code: codeIn(sent[0]), challenge: started.challenge } });
  assert.equal(verified.ok, true);
  assert.equal(verified.email, "Pat@Example.test");
  const days = (Date.parse(verified.expiresAt) - Date.now()) / 86400_000;
  assert.ok(days > 29.9 && days <= 30, "a session lasts 30 days");
  assert.equal(ctx.storage.shoppers.rows.size, 1);
  const secret = verified.session.split(".")[1];
  assert.doesNotMatch(JSON.stringify([...ctx.storage.sessions.rows.values()]), new RegExp(secret), "the session secret is never stored");

  const who = await call(ctx, "session", { headers: { [SESSION_HEADER]: verified.session } });
  assert.deepEqual({ ok: who.ok, email: who.email }, { ok: true, email: "Pat@Example.test" });

  assert.equal((await call(ctx, "sign-in/verify", { input: { email: "pat@example.test", code: codeIn(sent[0]), challenge: started.challenge } })).error.code, "CODE_INVALID", "a code works once");

  const out = await call(ctx, "sign-out", { input: {}, headers: { ...sameSite, [SESSION_HEADER]: verified.session } });
  assert.deepEqual(out, { ok: true, signedOut: true });
  assert.equal((await call(ctx, "session", { headers: { [SESSION_HEADER]: verified.session } })).error.code, "SESSION_DENIED");
});

test("signing in again keeps the one shopper record", async () => {
  const { ctx, sent } = store();
  await signIn(ctx, sent);
  ctx.storage.sign_in_codes.rows.clear();
  await signIn(ctx, sent, "pat@example.test");
  assert.equal(ctx.storage.shoppers.rows.size, 1);
  assert.equal(ctx.storage.shoppers.rows.get("pat@example.test").value.email, "Pat@Example.test");
  assert.equal(ctx.storage.sessions.rows.size, 2);
});

test("a code allows 5 tries, right or wrong, then says to ask for a new one", async () => {
  const { ctx, sent } = store();
  const { challenge } = await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } });
  const right = codeIn(sent[0]);
  const wrong = wrongFor(right);
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const answer = await verify(ctx, wrong, challenge);
    assert.equal(answer.error.code, "CODE_INVALID");
    assert.match(answer.error.message, /ask for a new code/);
  }
  assert.equal((await verify(ctx, wrong, challenge)).error.code, "CODE_EXHAUSTED", "the 5th wrong try");
  const late = await verify(ctx, right, challenge);
  assert.deepEqual(late.error, { code: "CODE_EXHAUSTED", message: "That code has had 5 tries. Ask for a new code." });
  assert.equal(ctx.storage.sessions.rows.size, 0);
});

test("a code expires after 10 minutes, and a new one waits 30 seconds", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-22T12:00:00Z") });
  const { ctx, sent } = store();
  const { challenge } = await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } });
  t.mock.timers.tick(29_000);
  const early = await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } });
  assert.deepEqual(early.error, { code: "RATE_LIMITED", message: "Please wait 30 seconds before asking for another code." });
  assert.equal(sent.length, 1);
  t.mock.timers.tick(571_000);
  assert.equal((await verify(ctx, codeIn(sent[0]), challenge)).error.code, "CODE_EXPIRED");
  assert.equal((await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } })).ok, true);
  assert.equal(sent.length, 2);
});

test("guesses without the challenge use up no tries, and the shopper's code still works", async () => {
  const { ctx, sent } = store();
  const { challenge } = await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } });
  const { challenge: another } = await call(ctx, "sign-in/start", { input: { email: "sam@example.test" } });
  const right = codeIn(sent[0]);
  const before = structuredClone(ctx.storage.sign_in_codes.rows.get("pat@example.test"));
  for (const guess of [undefined, null, 1, "", "0".repeat(64), `${challenge}0`, another]) {
    for (const code of [wrongFor(right), right]) {
      for (let attempt = 0; attempt < 6; attempt += 1) assert.deepEqual(await verify(ctx, code, guess), CODE_INVALID, `${guess} ${code === right}`);
    }
  }
  assert.deepEqual(ctx.storage.sign_in_codes.rows.get("pat@example.test"), before, "84 guesses wrote nothing");
  assert.equal(ctx.storage.sessions.rows.size, 0, "not even the right code signs in without the challenge");
  assert.equal((await verify(ctx, right, challenge)).ok, true);
});

test("without the challenge, every address gets the same answer", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-22T12:00:00Z") });
  const { ctx, sent } = store();
  const start = async email => ({ email, ...(await call(ctx, "sign-in/start", { input: { email } })), code: codeIn(sent.at(-1)) });
  const expired = await start("expired@example.test");
  const shopper = "shopper@example.test";
  await signIn(ctx, sent, shopper);
  t.mock.timers.tick(599_000);
  const exhausted = await start("exhausted@example.test");
  for (let attempt = 0; attempt < 5; attempt += 1) await verify(ctx, wrongFor(exhausted.code), exhausted.challenge, exhausted.email);
  const live = await start("live@example.test");
  t.mock.timers.tick(1000);

  // The browser that asked for each code is told what happened to it.
  assert.equal((await verify(ctx, expired.code, expired.challenge, expired.email)).error.code, "CODE_EXPIRED");
  assert.equal((await verify(ctx, exhausted.code, exhausted.challenge, exhausted.email)).error.code, "CODE_EXHAUSTED");
  for (const email of [expired.email, exhausted.email, live.email, shopper, "nobody@example.test"]) {
    for (const challenge of [undefined, "0".repeat(64), "x"]) {
      for (const code of ["000000", "123456", live.code]) assert.deepEqual(await verify(ctx, code, challenge, email), CODE_INVALID, email);
    }
  }
  // Asking for a code looks the same for a shopper and for a stranger.
  const [known, unknown] = [await start(shopper), await start("nobody@example.test")];
  assert.deepEqual(Object.keys(known), Object.keys(unknown));
  assert.deepEqual([known.ok, known.expiresAt], [unknown.ok, unknown.expiresAt]);
});

test("an address is sent at most 5 codes an hour and 20 a day", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-22T12:00:00Z") });
  const { ctx, sent } = store();
  const ask = (email = "pat@example.test") => call(ctx, "sign-in/start", { input: { email }, ip: "203.0.113.7" });
  for (let count = 0; count < 5; count += 1) {
    assert.equal((await ask(count % 2 ? "PAT@example.test" : undefined)).ok, true);
    t.mock.timers.tick(60_000);
  }
  const before = structuredClone(limitRow(ctx, "client:203.0.113.7"));
  assert.deepEqual((await ask()).error, { code: "RATE_LIMITED", message: "Too many sign-in codes have been asked for. Please try again later." });
  assert.equal(sent.length, 5);
  assert.deepEqual(limitRow(ctx, "client:203.0.113.7"), before, "a refused request does not count against the client");
  assert.equal((await ask("sam@example.test")).ok, true, "another address is not held up");

  // The hour rolls: the first code leaves it 60 minutes after it was sent, and makes room for one.
  t.mock.timers.tick(55 * 60_000 - 1000);
  assert.equal((await ask()).error.code, "RATE_LIMITED");
  t.mock.timers.tick(1000);
  assert.equal((await ask()).ok, true);
  t.mock.timers.tick(31_000);
  assert.equal((await ask()).error.code, "RATE_LIMITED");

  const toPat = () => sent.filter(message => message.to.toLowerCase() === "pat@example.test").length;
  while (toPat() < 20) {
    t.mock.timers.tick(20 * 60_000);
    assert.equal((await ask()).ok, true, `code ${toPat()}`);
  }
  t.mock.timers.tick(3 * 3600_000);
  assert.equal((await ask()).error.code, "RATE_LIMITED", "the 21st in a day");
  t.mock.timers.setTime(Date.parse("2026-11-23T12:00:00Z"));
  assert.equal((await ask()).ok, true, "the first code left the day");
  t.mock.timers.tick(31_000);
  assert.equal((await ask()).error.code, "RATE_LIMITED");
});

test("one client is sent at most 30 codes an hour and 100 a day, whatever addresses it types", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-22T12:00:00Z") });
  const { ctx, sent } = store();
  let person = 0;
  const ask = (ip, options = {}) => call(ctx, "sign-in/start", { input: { email: `p${person += 1}@example.test` }, ip, ...options });
  for (let count = 0; count < 30; count += 1) assert.equal((await ask("203.0.113.7")).ok, true);
  const refusedAsk = await call(ctx, "sign-in/start", { input: { email: "pat@example.test" }, ip: "203.0.113.7" });
  assert.equal(refusedAsk.error.code, "RATE_LIMITED");
  assert.equal(limitRow(ctx, "address:pat@example.test"), undefined, "a client over its limit uses up nothing of the address's");
  assert.equal(ctx.storage.sign_in_codes.rows.has("pat@example.test"), false);
  assert.equal((await ask("::ffff:203.0.113.7")).error.code, "RATE_LIMITED", "the same address written as IPv6");
  const forged = { ...sameSite, "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "198.51.100.1" };
  assert.equal((await ask("203.0.113.7", { headers: forged })).error.code, "RATE_LIMITED", "a header cannot name another client");
  assert.equal((await ask("203.0.113.8")).ok, true, "another client is not held up");
  assert.equal((await ask(null)).ok, true, "with no address from EmDash only the address limit applies");

  for (let hour = 1; hour <= 3; hour += 1) {
    t.mock.timers.tick(3600_000);
    for (let count = 0; count < (hour === 3 ? 10 : 30); count += 1) assert.equal((await ask("203.0.113.7")).ok, true);
  }
  assert.equal((await ask("203.0.113.7")).error.code, "RATE_LIMITED", "the 101st in a day");
  assert.equal(sent.length, 102);
  assert.doesNotMatch(JSON.stringify([...ctx.storage.send_limits.rows]), /203\.0\.113|example\.test/, "limits keep neither IP nor email address");
});

test("a client is one IPv4 address or one IPv6 /64", () => {
  for (const [ip, network] of [
    ["203.0.113.7", "203.0.113.7"], [" 203.0.113.7 ", "203.0.113.7"], ["::ffff:203.0.113.7", "203.0.113.7"], ["::FFFF:cb00:7107", "203.0.113.7"],
    ["2001:db8:a:b::1", "2001:db8:a:b::/64"], ["2001:0DB8:000a:000b:ffff:1:2:3", "2001:db8:a:b::/64"], ["2001:db8::1", "2001:db8:0:0::/64"], ["::1", "0:0:0:0::/64"],
    ["", undefined], ["unknown", undefined], ["1:2", undefined], [null, undefined], [undefined, undefined], [7, undefined],
  ]) assert.equal(clientNetwork(ip), network, String(ip));
});

test("requests at the same moment send and count one code", async () => {
  const { ctx, sent } = store();
  const input = { email: "pat@example.test" };
  const answers = await Promise.all([1, 2, 3].map(() => call(ctx, "sign-in/start", { input, ip: "203.0.113.7" })));
  assert.equal(answers.filter(answer => answer.ok).length, 1);
  assert.equal(sent.length, 1);
  assert.equal(limitRow(ctx, "address:pat@example.test").sentAt.length, 1);
});

test("a session ends after 30 days", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-22T12:00:00Z") });
  const { ctx, sent } = store();
  const { session } = await signIn(ctx, sent);
  t.mock.timers.tick(30 * 86400_000 - 1000);
  assert.equal((await call(ctx, "session", { headers: { [SESSION_HEADER]: session } })).ok, true);
  t.mock.timers.tick(1000);
  assert.equal((await call(ctx, "session", { headers: { [SESSION_HEADER]: session } })).error.code, "SESSION_DENIED");
});

test("a made-up or altered session token is refused", async () => {
  const { ctx, sent } = store();
  const { session } = await signIn(ctx, sent);
  const [id, secret] = session.split(".");
  for (const token of [undefined, "", "nodot", `${id}.`, `.${secret}`, `${id}.${secret.replace(/.$/, c => (c === "0" ? "1" : "0"))}`, `other.${secret}`]) {
    const headers = token === undefined ? {} : { [SESSION_HEADER]: token };
    assert.equal((await call(ctx, "session", { headers })).error.code, "SESSION_DENIED", String(token));
  }
});

test("a session from one store does not work on another", async () => {
  const first = store();
  const { session } = await signIn(first.ctx, first.sent);
  const moved = { ...first.ctx, site: { url: "https://other.example.test", name: "Other" } };
  const answer = await call(moved, "session", { headers: { [SESSION_HEADER]: session }, url: "https://other.example.test/_emdash/api/plugins/dinkus-accounts/session" });
  assert.equal(answer.error.code, "SESSION_DENIED");
});

test("writes must come from the store itself", async () => {
  const { ctx, sent } = store();
  const input = { email: "pat@example.test" };
  for (const headers of [{}, { origin: "https://evil.example.test" }, { "sec-fetch-site": "cross-site" }, { origin: SITE, "sec-fetch-site": "cross-site" }]) {
    assert.equal((await call(ctx, "sign-in/start", { input, headers })).error.code, "ORIGIN_DENIED", JSON.stringify(headers));
  }
  assert.equal((await call(ctx, "sign-in/start", { input, url: "https://evil.example.test/x" })).error.code, "ORIGIN_DENIED");
  assert.equal(sent.length, 0);
  // The store's own server page sends Origin only; a browser form sends Sec-Fetch-Site only.
  assert.equal((await call(ctx, "sign-in/start", { input, headers: { origin: SITE } })).ok, true);
  assert.equal((await call(ctx, "session", { url: "https://evil.example.test/session" })).error.code, "ORIGIN_DENIED");
});

test("bad input is refused with the shopper's message", async () => {
  const { ctx } = store();
  const start = input => call(ctx, "sign-in/start", { input });
  assert.equal((await start({ email: "" })).error.code, "EMAIL_REQUIRED");
  assert.equal((await start({ email: "not-an-email" })).error.code, "EMAIL_INVALID");
  assert.equal((await start({ email: "pat@example.test", extra: 1 })).error.code, "INVALID_INPUT");
  assert.equal((await start("pat@example.test")).error.code, "INVALID_INPUT");
  const verify = await call(ctx, "sign-in/verify", { input: { email: "pat@example.test", code: "12345" } });
  assert.deepEqual(verify, { ok: false, error: { code: "CODE_INVALID", message: "That sign-in code is not right. Check the latest email, or ask for a new code." } });
});

test("with no email set up, sign-in says so and stores nothing", async () => {
  const { ctx } = store({ email: false });
  const answer = await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } });
  assert.equal(answer.error.code, "EMAIL_UNAVAILABLE");
  assert.match(answer.error.message, /check out as a guest/);
  assert.equal(ctx.storage.sign_in_codes.rows.size, 0);
});

test("a code that could not be sent is cancelled and does not hold the wait", async () => {
  const failing = store({ failSend: true });
  assert.equal((await call(failing.ctx, "sign-in/start", { input: { email: "pat@example.test" } })).error.code, "EMAIL_UNAVAILABLE");
  const row = failing.ctx.storage.sign_in_codes.rows.get("pat@example.test").value;
  assert.equal(row.used, true);
  assert.equal(row.issuedAt, 0);
  failing.ctx.email = { send: async message => failing.sent.push(message) };
  assert.equal((await call(failing.ctx, "sign-in/start", { input: { email: "pat@example.test" } })).ok, true);
});

test("expired codes, sessions and limits are cleared every 15 minutes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-22T12:00:00Z") });
  const { ctx, sent } = store();
  await plugin.hooks["plugin:install"]({}, ctx);
  await plugin.hooks["plugin:activate"]({}, ctx);
  assert.deepEqual(ctx.cron.scheduled, [["accounts-cleanup", "*/15 * * * *"]]);
  const { session } = await signIn(ctx, sent);
  t.mock.timers.tick(11 * 60_000);
  await cleanUp(ctx);
  assert.equal(ctx.storage.sessions.rows.size, 1, "a live session stays");
  assert.equal(ctx.storage.sign_in_codes.rows.size, 0);
  assert.equal(ctx.storage.send_limits.rows.size, 1, "a send still counts after its code is gone");
  t.mock.timers.tick(31 * 86400_000);
  await plugin.hooks.cron({ name: "something-else", scheduledAt: "" }, ctx);
  assert.equal(ctx.storage.sessions.rows.size, 1);
  await cleanUp(ctx);
  assert.equal(ctx.storage.sessions.rows.size, 0);
  assert.equal(ctx.storage.send_limits.rows.size, 0);
  assert.equal(ctx.storage.shoppers.rows.size, 1, "the shopper stays");
  assert.equal((await call(ctx, "session", { headers: { [SESSION_HEADER]: session } })).error.code, "SESSION_DENIED");
});

test("clean-up stays within EmDash's 30 calls a run and drains 60 codes and 150 sessions", async t => {
  const { ctx } = store();
  const now = Math.floor(Date.now() / 1000);
  const fill = async (name, count, expiresAt) => {
    for (let index = 0; index < count; index += 1) await ctx.storage[name].compareAndSet(`${name}-${expiresAt}-${index}`, null, { expiresAt });
  };
  await fill("sign_in_codes", 60, now - 1);
  await fill("sessions", 150, now - 1);
  await fill("send_limits", 150, now - 1);
  for (const name of ["sign_in_codes", "sessions", "send_limits"]) await fill(name, 2, now + 900);
  // As after an update from a version that ran twice a day.
  await ctx.cron.schedule("accounts-cleanup", { schedule: "0 */12 * * *" });

  const left = () => ["sessions", "sign_in_codes", "send_limits"].map(name => ctx.storage[name].rows.size - 2);
  const runs = [];
  while (left().some(Boolean)) {
    const counted = countCalls(ctx);
    await cleanUp(counted.ctx);
    runs.push({ calls: counted.counter.calls, left: left() });
    if (runs.length === 1) assert.deepEqual(counted.counter.names.slice(0, 5), ["cron.list", "cron.schedule", "sessions.query", "sessions.deleteMany", "sign_in_codes.query"]);
    assert.ok(counted.counter.calls <= 30, `run ${runs.length} made ${counted.counter.calls} calls`);
    assert.ok(runs.length <= 21, "60 codes and 150 limits take at most 21 runs at 10 checked deletes/run");
  }
  t.diagnostic(`calls and expired [sessions, codes, limits] left per run: ${JSON.stringify(runs)}`);
  assert.deepEqual(runs[0], { calls: 25, left: [50, 50, 150] }, "the fullest run");
  assert.equal(runs.length, 21);
  assert.deepEqual(ctx.cron.scheduled, [["accounts-cleanup", "*/15 * * * *"]]);
});

test("clean-up replaces an older schedule once and leaves the current one alone", async () => {
  const { ctx } = store();
  await ctx.cron.schedule("accounts-cleanup", { schedule: "0 */12 * * *" });
  for (const expected of [["cron.list", "cron.schedule"], ["cron.list"]]) {
    const counted = countCalls(ctx);
    await cleanUp(counted.ctx);
    assert.deepEqual(counted.counter.names.filter(name => name.startsWith("cron.")), expected);
    assert.deepEqual(ctx.cron.scheduled, [["accounts-cleanup", "*/15 * * * *"]]);
  }
});

test("asking for a code stays within EmDash's 30 calls, even when the send is refused", async t => {
  const { ctx } = store();
  const sentCalls = countCalls(ctx);
  assert.equal((await call(sentCalls.ctx, "sign-in/start", { input: { email: "pat@example.test" }, ip: "203.0.113.7" })).ok, true);
  const refusing = countCalls(store({ failSend: true }).ctx);
  assert.equal((await call(refusing.ctx, "sign-in/start", { input: { email: "pat@example.test" }, ip: "203.0.113.7" })).error.code, "EMAIL_UNAVAILABLE");
  t.diagnostic(`sent: ${sentCalls.counter.calls} calls; refused: ${refusing.counter.calls} calls`);
  assert.deepEqual([sentCalls.counter.calls, refusing.counter.calls], [8, 11]);
});

test("clean-up never deletes a code that was replaced after it looked", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-22T12:00:00Z") });
  const { ctx, sent } = store();
  await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } });
  t.mock.timers.tick(11 * 60_000);
  // The shopper asks for a new code while clean-up is between its query and its delete.
  const codes = ctx.storage.sign_in_codes;
  const query = codes.query.bind(codes);
  let challenge;
  codes.query = async options => {
    const page = await query(options);
    codes.query = query;
    ({ challenge } = await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } }));
    return page;
  };
  await cleanUp(ctx);
  assert.equal(codes.rows.size, 1, "the new code survives");
  assert.equal((await verify(ctx, codeIn(sent.at(-1)), challenge)).ok, true);
});

test("a refused resend restores the delivered code, whatever is tried while it is pending", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-22T12:00:00Z") });
  const { ctx, sent } = store();
  const { challenge } = await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } });
  const delivered = structuredClone(codeRow(ctx));
  const first = codeIn(sent[0]);
  t.mock.timers.tick(31_000);
  ctx.email = {
    send: async message => {
      assert.notEqual(codeRow(ctx).verifier, delivered.verifier, "the replacement is stored before delivery");
      // The replacement's challenge has not left the store yet, so nothing can count against it.
      for (const code of [first, codeIn(message)]) assert.deepEqual(await verify(ctx, code, challenge), CODE_INVALID);
      assert.equal(codeRow(ctx).tries, 0);
      throw declined();
    },
  };
  assert.equal((await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } })).error.code, "EMAIL_UNAVAILABLE");
  assert.equal(sent.length, 1, "the declined resend accepts no message");
  assert.deepEqual(codeRow(ctx), delivered);
  assert.equal(limitRow(ctx, "address:pat@example.test").sentAt.length, 1, "a code never sent does not count");
  assert.equal((await verify(ctx, first, challenge)).ok, true);
  assert.equal(codeRow(ctx).tries, 1, "only the successful try is counted");
  assert.equal(codeRow(ctx).expiresAt, delivered.expiresAt);
});

test("a refused resend does not replace a newer code", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-22T12:00:00Z") });
  const { ctx, sent } = store();
  const { challenge: firstChallenge } = await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } });
  const first = codeIn(sent[0]);
  t.mock.timers.tick(31_000);
  let decline = true;
  let superseded = null;
  let newest = null;
  let third = null;
  ctx.email = {
    send: async message => {
      if (decline) {
        decline = false;
        superseded = structuredClone(codeRow(ctx));
        t.mock.timers.tick(31_000);
        third = await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } });
        newest = structuredClone(codeRow(ctx));
        throw declined();
      }
      sent.push(message);
    },
  };
  const resend = await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } });
  assert.equal(resend.error.code, "EMAIL_UNAVAILABLE");
  assert.equal(third.ok, true);
  assert.notEqual(newest.verifier, superseded.verifier);
  assert.deepEqual(codeRow(ctx), newest, "the refused resend does not write over the newer code");
  assert.equal(sent.length, 2);
  assert.equal(limitRow(ctx, "address:pat@example.test").sentAt.length, 2, "the two that were sent");
  assert.equal((await verify(ctx, first, firstChallenge)).error.code, "CODE_INVALID");
  assert.equal((await verify(ctx, codeIn(sent[1]), third.challenge)).ok, true);
});

test("a send that may have gone out restores the delivered code and still counts", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-22T12:00:00Z") });
  const accepted = Object.assign(new Error("the provider accepted the message and then stopped answering"), { accepted: true });
  for (const error of [timedOut(), accepted]) {
    const { ctx, sent } = store();
    const { challenge } = await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } });
    const delivered = structuredClone(codeRow(ctx));
    t.mock.timers.tick(31_000);
    ctx.email = { send: async () => { throw error; } };
    assert.equal((await call(ctx, "sign-in/start", { input: { email: "pat@example.test" } })).error.code, "EMAIL_UNAVAILABLE");
    assert.deepEqual(codeRow(ctx), delivered);
    assert.equal(limitRow(ctx, "address:pat@example.test").sentAt.length, 2);
    assert.equal((await verify(ctx, codeIn(sent[0]), challenge)).ok, true);
  }
});

test("a code stored before challenges existed still signs in, with 5 counted tries and no telling answers", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-22T12:00:00Z") });
  const issuedAt = Math.floor(Date.now() / 1000) - 90;
  const previous = { emailKey: "pat@example.test", codeId: "earlier", verifier: sha256("pat@example.test:123456"), tries: 0, issuedAt, expiresAt: issuedAt + 600, used: false };
  const withRow = async row => {
    const made = store();
    await made.ctx.storage.sign_in_codes.compareAndSet("pat@example.test", null, structuredClone(row));
    return made.ctx;
  };
  for (const challenge of [undefined, "0".repeat(64)]) {
    const ctx = await withRow({ ...previous, tries: 3 });
    assert.deepEqual(await verify(ctx, "000000", challenge), CODE_INVALID);
    assert.equal((await verify(ctx, "123456", challenge)).ok, true);
    assert.deepEqual(codeRow(ctx), { ...previous, tries: 5, used: true });
  }

  const guessed = await withRow(previous);
  for (let attempt = 0; attempt < 5; attempt += 1) assert.deepEqual(await verify(guessed, "000000"), CODE_INVALID);
  assert.deepEqual(await verify(guessed, "123456"), CODE_INVALID, "5 tries still use it up");
  assert.deepEqual(await verify(await withRow({ ...previous, expiresAt: issuedAt + 1 }), "123456"), CODE_INVALID, "expired");

  // Two guesses at once: the one that loses the write does not reveal that there was a code.
  const raced = await withRow(previous);
  assert.deepEqual(await Promise.all([verify(raced, "000000"), verify(raced, "000001")]), [CODE_INVALID, CODE_INVALID]);

  const resend = await withRow(previous);
  resend.email = { send: async () => { throw declined(); } };
  assert.equal((await call(resend, "sign-in/start", { input: { email: "pat@example.test" } })).error.code, "EMAIL_UNAVAILABLE");
  assert.deepEqual(codeRow(resend), previous, "a refused resend puts that row back as it was");
});

test("clean-up never deletes a send-limit counter renewed after the query", async () => {
  const { ctx } = store();
  const limitId = "renewed-limit";
  const now = Math.floor(Date.now() / 1000);
  await ctx.storage.send_limits.compareAndSet(limitId, null, { sentAt: [now - 90_000], expiresAt: now - 10 });
  const limits = ctx.storage.send_limits;
  const query = limits.query.bind(limits);
  limits.query = async options => {
    const page = await query(options);
    limits.query = query;
    const old = await limits.getVersioned(limitId);
    await limits.compareAndSet(limitId, old.revision, { sentAt: [now], expiresAt: now + 86_400 });
    return page;
  };
  await cleanUp(ctx, now);
  const kept = await limits.get(limitId);
  assert.deepEqual(kept?.sentAt, [now]);
});

test("concurrent sign-in/start refunds client quota when losing the code CAS", async () => {
  const { ctx, sent } = store();
  const [a, b] = await Promise.all([
    call(ctx, "sign-in/start", { input: { email: "pat@example.test" }, ip: "203.0.113.10" }),
    call(ctx, "sign-in/start", { input: { email: "pat@example.test" }, ip: "203.0.113.10" }),
  ]);
  assert.equal([a, b].filter(r => r.ok).length, 1);
  assert.equal(sent.length, 1);
  assert.equal(limitRow(ctx, "client:203.0.113.10").sentAt.length, 1, "only the winning request stays counted against the client");
});
