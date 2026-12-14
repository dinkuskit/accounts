import test from "node:test";
import assert from "node:assert/strict";
import { call, codeIn, sameSite, SESSION_HEADER, SITE, signIn, store } from "./support.mjs";

const HOME = { name: "Pat Lee", line1: "1 Main St", line2: "Apt 2", city: "Bryson City", region: "NC", postalCode: "28713", country: "us" };
const read = (ctx, session) => call(ctx, "account", { method: "GET", headers: { [SESSION_HEADER]: session } });
const save = (ctx, session, body, headers = sameSite) =>
  call(ctx, "account", { method: "POST", input: JSON.stringify(body), headers: { ...headers, [SESSION_HEADER]: session } });
const saveRaw = (ctx, session, raw) =>
  call(ctx, "account", { method: "POST", input: raw, headers: { ...sameSite, [SESSION_HEADER]: session } });
const start = (ctx, input) => call(ctx, "sign-in/start", { input });
const verify = (ctx, input) => call(ctx, "sign-in/verify", { input });

test("padded emails, phones and address fields are trimmed before the checks", async () => {
  const { ctx, sent } = store();
  const started = await start(ctx, { email: "\tPat@Example.test\n" });
  assert.deepEqual({ ok: started.ok, email: started.email }, { ok: true, email: "Pat@Example.test" });
  // Interior control characters are still refused after trimming the edges.
  assert.equal((await start(ctx, { email: "pat@exa\tmple.test" })).error.code, "EMAIL_INVALID");

  const { session } = await signIn(ctx, sent, "sam@example.test");
  const { formToken } = await read(ctx, session);
  const saved = await save(ctx, session, {
    formToken,
    phone: " \t555-0100\n ",
    delivery: { ...HOME, name: "\tPat Lee\n", city: " Bryson City\t", country: " us\n" },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.phone, "555-0100");
  assert.equal(saved.delivery.name, "Pat Lee");
  assert.equal(saved.delivery.city, "Bryson City");
  assert.equal(saved.delivery.country, "US");
  assert.equal((await save(ctx, session, { formToken, phone: "555\t0100" })).error.code, "PHONE_INVALID");
  assert.equal((await save(ctx, session, { formToken, delivery: { ...HOME, line1: "1 Main\tSt" } })).error.code, "ADDRESS_INVALID");
  assert.equal((await save(ctx, session, { formToken, phone: "555-0100" })).phone, "555-0100", "refused saves changed nothing");
});

test("length limits apply to the trimmed value, at the exact boundary", async () => {
  const { ctx, sent } = store();
  const { session } = await signIn(ctx, sent);
  const { formToken } = await read(ctx, session);
  // Address fields: 200 trimmed characters pass, 201 do not, padding does not count.
  assert.equal((await save(ctx, session, { formToken, delivery: { ...HOME, name: "n".repeat(200) } })).ok, true);
  assert.equal((await save(ctx, session, { formToken, delivery: { ...HOME, name: "n".repeat(201) } })).error.code, "ADDRESS_INVALID");
  const padded = await save(ctx, session, { formToken, delivery: { ...HOME, name: `  ${"n".repeat(200)}\t` } });
  assert.equal(padded.ok, true);
  assert.equal(padded.delivery.name.length, 200);
  // Phone: 64 trimmed characters pass, 65 do not, padding does not count.
  assert.equal((await save(ctx, session, { formToken, phone: "1".repeat(64) })).ok, true);
  assert.equal((await save(ctx, session, { formToken, phone: "1".repeat(65) })).error.code, "PHONE_INVALID");
  assert.equal((await save(ctx, session, { formToken, phone: `  ${"1".repeat(64)}\t` })).ok, true);
  // Email: 254 characters pass, 255 do not; the part before @ is at most 64.
  const longest = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`;
  assert.equal(longest.length, 254);
  assert.equal((await start(ctx, { email: longest })).ok, true);
  assert.equal((await start(ctx, { email: `${longest}d` })).error.code, "EMAIL_INVALID");
  const longestOther = `${"z".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`;
  assert.equal((await start(ctx, { email: `\t${longestOther}\n` })).ok, true, "padding around a 254-character email is trimmed first");
  assert.equal((await start(ctx, { email: `${"a".repeat(65)}@example.test` })).error.code, "EMAIL_INVALID");
});

test("the 30-second wait ends exactly at 30 seconds, and a code dies exactly at expiry", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-22T12:00:00Z") });
  const { ctx, sent } = store();
  assert.equal((await start(ctx, { email: "pat@example.test" })).ok, true);
  const code = codeIn(sent[0]);
  const wrong = code === "000000" ? "111111" : "000000";
  t.mock.timers.tick(29_000);
  assert.equal((await start(ctx, { email: "pat@example.test" })).error.code, "RATE_LIMITED");
  t.mock.timers.tick(1_000);
  // One second before the 10-minute expiry a wrong code is CODE_INVALID, not CODE_EXPIRED.
  t.mock.timers.tick(569_000);
  assert.equal((await verify(ctx, { email: "pat@example.test", code: wrong })).error.code, "CODE_INVALID");
  t.mock.timers.tick(1_000);
  assert.equal((await verify(ctx, { email: "pat@example.test", code })).error.code, "CODE_EXPIRED");
  // The resend wait is long past, so a fresh code can be asked for at once.
  assert.equal((await start(ctx, { email: "pat@example.test" })).ok, true);
});

test("sign-in start refuses malformed shapes and non-string emails", async () => {
  const { ctx, sent } = store();
  for (const input of [null, [], "pat@example.test", 5, true, {}]) {
    assert.equal((await start(ctx, input)).error.code, "INVALID_INPUT", JSON.stringify(input));
  }
  for (const email of [5, null, {}, ["pat@example.test"], true]) {
    assert.equal((await start(ctx, { email })).error.code, "EMAIL_REQUIRED", JSON.stringify(email));
  }
  assert.equal((await start(ctx, { email: "\t\n " })).error.code, "EMAIL_REQUIRED", "blank after trimming");
  assert.equal((await start(ctx, { email: "pat@example.test", code: "123456" })).error.code, "INVALID_INPUT", "extra key");
  assert.equal((await start(ctx, { email: "pat@example" })).error.code, "EMAIL_INVALID", "domain needs a dot");
  assert.equal((await start(ctx, { email: "pat@@example.test" })).error.code, "EMAIL_INVALID");
  assert.equal((await start(ctx, { email: "@example.test" })).error.code, "EMAIL_INVALID");
  assert.equal((await start(ctx, { email: "pat@example.test." })).error.code, "EMAIL_INVALID", "trailing dot");
  assert.equal(sent.length, 0, "nothing was sent for refused input");
  assert.equal(ctx.storage.sign_in_codes.rows.size, 0, "nothing was stored for refused input");
});

test("a comma inside a key cannot fake the exact shape", async () => {
  const { ctx } = store();
  assert.equal((await verify(ctx, { "code,email": "123456" })).error.code, "INVALID_INPUT");
  assert.equal((await start(ctx, { "email,x": "pat@example.test" })).error.code, "INVALID_INPUT");
  assert.equal((await verify(ctx, { email: "pat@example.test", "code,email": "123456" })).error.code, "INVALID_INPUT");
});

test("malformed codes neither match nor burn the five tries", async () => {
  const { ctx, sent } = store();
  assert.equal((await start(ctx, { email: "pat@example.test" })).ok, true);
  const code = codeIn(sent[0]);
  for (const bad of [Number(code), "12345", "1234567", "12 3456", "abcdef", "", null, {}, []]) {
    assert.equal((await verify(ctx, { email: "pat@example.test", code: bad })).error.code, "CODE_INVALID", JSON.stringify(bad));
  }
  assert.equal(ctx.storage.sign_in_codes.rows.get("pat@example.test").value.tries, 0, "malformed tries are not counted");
  assert.equal((await verify(ctx, { email: "pat@example.test" })).error.code, "INVALID_INPUT", "missing code key");
  assert.equal((await verify(ctx, { email: "pat@example.test", code, extra: 1 })).error.code, "INVALID_INPUT", "extra key");
  assert.equal((await verify(ctx, { email: "ghost@example.test", code })).error.code, "CODE_INVALID", "never requested");
  // The right code still works afterwards, padded or not, and counts as the single try.
  assert.equal((await verify(ctx, { email: "pat@example.test", code: ` ${code} ` })).ok, true);
  assert.equal(ctx.storage.sign_in_codes.rows.get("pat@example.test").value.tries, 1);
});

test("session tokens with extra dots, tampered secrets or swapped shoppers are refused", async () => {
  const { ctx, sent } = store();
  const pat = await signIn(ctx, sent);
  const sam = await signIn(ctx, sent, "sam@example.test");
  const [patId, patSecret] = pat.session.split(".");
  const [samId] = sam.session.split(".");
  const tampered = patSecret.replace(/.$/, c => (c === "0" ? "1" : "0"));
  for (const token of [
    `${patId}.${patSecret}.extra`,
    `${patId}.${tampered}`,
    `${samId}.${patSecret}`,
    ".",
    "..",
    `${"x".repeat(500)}.${patSecret}`,
    `${patId}.${sam.session.split(".")[1]}`,
  ]) {
    assert.equal((await call(ctx, "session", { headers: { [SESSION_HEADER]: token } })).error.code, "SESSION_DENIED", token.slice(0, 40));
    assert.equal((await read(ctx, token)).error.code, "SESSION_DENIED", token.slice(0, 40));
  }
  assert.equal((await call(ctx, "session", { headers: { [SESSION_HEADER]: pat.session } })).ok, true, "the real sessions still work");
  assert.equal((await call(ctx, "session", { headers: { [SESSION_HEADER]: sam.session } })).ok, true);
});

test("signing out twice stays signed out, and a forged sign-out harms nothing", async () => {
  const { ctx, sent } = store();
  const pat = await signIn(ctx, sent);
  const out = token => call(ctx, "sign-out", { input: {}, headers: { ...sameSite, [SESSION_HEADER]: token } });
  assert.equal((await out("forged.token")).error.code, "SESSION_DENIED");
  assert.equal((await read(ctx, pat.session)).ok, true, "a forged sign-out does not end the real session");
  assert.deepEqual(await out(pat.session), { ok: true, signedOut: true });
  assert.equal((await out(pat.session)).error.code, "SESSION_DENIED", "the second sign-out finds no session");
  assert.equal((await read(ctx, pat.session)).error.code, "SESSION_DENIED");
  // The shopper can sign in again afterwards; the old token stays refused.
  ctx.storage.sign_in_codes.rows.clear();
  const again = await signIn(ctx, sent, "pat@example.test");
  assert.equal((await read(ctx, again.session)).ok, true);
  assert.equal((await read(ctx, pat.session)).error.code, "SESSION_DENIED");
});

test("a session whose shopper record is gone is refused everywhere", async () => {
  const { ctx, sent } = store();
  const pat = await signIn(ctx, sent);
  ctx.storage.shoppers.rows.delete("pat@example.test");
  assert.equal((await call(ctx, "session", { headers: { [SESSION_HEADER]: pat.session } })).error.code, "SESSION_DENIED");
  assert.equal((await read(ctx, pat.session)).error.code, "SESSION_DENIED");
  assert.equal((await save(ctx, pat.session, { formToken: "x".repeat(64), phone: "555-0100" })).error.code, "SESSION_DENIED");
});

test("request URLs may contain @ outside the host, but credentialed hosts are refused", async () => {
  const { ctx, sent } = store();
  const pat = await signIn(ctx, sent);
  const headers = { [SESSION_HEADER]: pat.session };
  const atQuery = `${SITE}/_emdash/api/plugins/dinkus-accounts/session?next=/@pat&email=a@b.test`;
  assert.equal((await call(ctx, "session", { headers, url: atQuery })).ok, true);
  const upper = "HTTPS://SHOP.EXAMPLE.TEST/_emdash/api/plugins/dinkus-accounts/session";
  assert.equal((await call(ctx, "session", { headers, url: upper })).ok, true, "scheme and host case do not matter");
  for (const url of [
    "https://user@shop.example.test/_emdash/api/plugins/dinkus-accounts/session",
    "https://shop.example.test@evil.example.test/_emdash/api/plugins/dinkus-accounts/session",
    "https://user:pass@shop.example.test/_emdash/api/plugins/dinkus-accounts/session",
  ]) {
    assert.equal((await call(ctx, "session", { headers, url })).error.code, "ORIGIN_DENIED", url);
  }
  const credentialedOrigin = { origin: "https://shop.example.test@evil.example.test" };
  assert.equal((await call(ctx, "sign-in/start", { input: { email: "jo@example.test" }, headers: credentialedOrigin })).error.code, "ORIGIN_DENIED");
  const evilRead = { method: "GET", headers, url: "https://evil.example.test/_emdash/api/plugins/dinkus-accounts/account" };
  assert.equal((await call(ctx, "account", evilRead)).error.code, "ORIGIN_DENIED", "reads must be addressed to this store");
});

test("the account form refuses non-object JSON bodies and bad form tokens", async () => {
  const { ctx, sent } = store();
  const pat = await signIn(ctx, sent);
  const { formToken } = await read(ctx, pat.session);
  await save(ctx, pat.session, { formToken, phone: "555-0100", delivery: HOME });
  for (const raw of ["null", "[]", "5", "\"text\"", "", "   ", "{\"formToken\":1}", "{\"formToken\":null,\"phone\":\"1\"}", "{\"phone\":\"555-0199\"}"]) {
    assert.equal((await saveRaw(ctx, pat.session, raw)).error.code, "INVALID_INPUT", raw);
  }
  assert.equal((await save(ctx, pat.session, { formToken: "", phone: "555-0199" })).error.code, "STALE_FORM", "blank token");
  assert.equal((await save(ctx, pat.session, { formToken: "x".repeat(500), phone: "555-0199" })).error.code, "STALE_FORM", "oversized token");
  assert.equal((await save(ctx, pat.session, { formToken: 7, phone: "555-0199" })).error.code, "INVALID_INPUT", "numeric token");
  const after = await read(ctx, pat.session);
  assert.equal(after.phone, "555-0100", "refused saves changed nothing");
  assert.deepEqual(after.delivery, { ...HOME, country: "US" });
});

test("address fields with wrong types or country values are refused without changes", async () => {
  const { ctx, sent } = store();
  const pat = await signIn(ctx, sent);
  const { formToken } = await read(ctx, pat.session);
  await save(ctx, pat.session, { formToken, delivery: HOME });
  const invalid = [
    { ...HOME, line1: 5 },
    { ...HOME, postalCode: 28713 },
    { ...HOME, name: null },
    { ...HOME, line2: null },
    { ...HOME, line2: 5 },
    { ...HOME, region: false },
    { ...HOME, country: "USA" },
    { ...HOME, country: "U1" },
    { ...HOME, country: "u" },
    { ...HOME, country: " u s " },
  ];
  for (const delivery of invalid) {
    assert.equal((await save(ctx, pat.session, { formToken, delivery })).error.code, "ADDRESS_INVALID", JSON.stringify(delivery));
  }
  for (const delivery of [[], 5, true]) {
    assert.equal((await save(ctx, pat.session, { formToken, delivery })).error.code, "ADDRESS_INVALID", JSON.stringify(delivery));
  }
  assert.equal((await save(ctx, pat.session, { formToken, delivery: {} })).error.code, "ADDRESS_REQUIRED");
  assert.equal((await save(ctx, pat.session, { formToken, delivery: { ...HOME, country: " " } })).error.code, "ADDRESS_REQUIRED");
  assert.deepEqual((await read(ctx, pat.session)).delivery, { ...HOME, country: "US" }, "the saved address is untouched");
});

test("a refused save changes neither the phone nor the address", async () => {
  const { ctx, sent } = store();
  const pat = await signIn(ctx, sent);
  const { formToken } = await read(ctx, pat.session);
  await save(ctx, pat.session, { formToken, phone: "555-0100", delivery: HOME });
  assert.equal((await save(ctx, pat.session, { formToken, phone: "555-0199", delivery: { ...HOME, country: "USA" } })).error.code, "ADDRESS_INVALID");
  assert.equal((await save(ctx, pat.session, { formToken, phone: "1".repeat(65), delivery: { ...HOME, city: "Elsewhere" } })).error.code, "PHONE_INVALID");
  const after = await read(ctx, pat.session);
  assert.equal(after.phone, "555-0100");
  assert.deepEqual(after.delivery, { ...HOME, country: "US" });
});

test("repeating the same save keeps working, and one field never disturbs the other", async () => {
  const { ctx, sent } = store();
  const pat = await signIn(ctx, sent);
  const { formToken } = await read(ctx, pat.session);
  const body = { formToken, phone: "555-0100", delivery: HOME };
  for (let round = 0; round < 3; round += 1) {
    const saved = await save(ctx, pat.session, body);
    assert.equal(saved.ok, true, `round ${round}`);
    assert.equal(saved.phone, "555-0100");
    assert.deepEqual(saved.delivery, { ...HOME, country: "US" });
  }
  // The form token is tied to the session, so saves do not consume it.
  assert.equal((await save(ctx, pat.session, { formToken, phone: null })).phone, null);
  assert.deepEqual((await save(ctx, pat.session, { formToken, delivery: { ...HOME, city: "Elsewhere" } })).delivery.city, "Elsewhere", "delivery-only save keeps the cleared phone cleared");
  assert.equal((await save(ctx, pat.session, { formToken, phone: "555-0111" })).phone, "555-0111");
  assert.equal((await read(ctx, pat.session)).delivery.city, "Elsewhere", "phone-only save keeps the address");
  // Clearing twice, by null and by blank, stays cleared and keeps succeeding.
  assert.equal((await save(ctx, pat.session, { formToken, phone: null })).phone, null);
  assert.equal((await save(ctx, pat.session, { formToken, phone: "  " })).phone, null);
  assert.equal((await save(ctx, pat.session, { formToken, delivery: null })).delivery, null);
  assert.equal((await save(ctx, pat.session, { formToken, delivery: null })).delivery, null);
  assert.deepEqual({ phone: (await read(ctx, pat.session)).phone, delivery: (await read(ctx, pat.session)).delivery }, { phone: null, delivery: null });
});

test("mixed shopper tokens cannot read or save across accounts", async () => {
  const { ctx, sent } = store();
  const pat = await signIn(ctx, sent);
  const sam = await signIn(ctx, sent, "sam@example.test");
  const patForm = (await read(ctx, pat.session)).formToken;
  const samForm = (await read(ctx, sam.session)).formToken;
  await save(ctx, pat.session, { formToken: patForm, phone: "555-0100", delivery: HOME });
  assert.equal((await save(ctx, sam.session, { formToken: patForm, phone: "555-0199" })).error.code, "STALE_FORM");
  assert.equal((await save(ctx, pat.session, { formToken: samForm, phone: "555-0199" })).error.code, "STALE_FORM");
  assert.equal((await save(ctx, sam.session, { formToken: samForm, delivery: { ...HOME, city: "Samville" } })).ok, true, "each shopper can still save as itself");
  const patAfter = await read(ctx, pat.session);
  const samAfter = await read(ctx, sam.session);
  assert.equal(patAfter.phone, "555-0100");
  assert.equal(patAfter.delivery.city, "Bryson City");
  assert.equal(samAfter.email, "sam@example.test");
  assert.equal(samAfter.phone, null);
  assert.equal(samAfter.delivery.city, "Samville");
});


