/**
 * Runtime proof: the built plugin runs inside EmDash's production Cloudflare sandbox runner
 * (workerd, real D1, PluginBridge), called through EmDash's own plugin route dispatcher.
 */
import { env } from "cloudflare:workers";
import { expect, test } from "vitest";
import { call, host, nowSeconds, refused, SAME_ORIGIN, session, SESSION_HEADER, sha256Hex, signIn, SITE, start } from "./support.js";

const CODE_INVALID = { ok: false, error: { code: "CODE_INVALID", message: "That sign-in code is not right. Check the latest email, or ask for a new code." } };
const verify = (email: string, code: string, challenge?: string) =>
  call("sign-in/verify", { body: { email, code, ...(challenge === undefined ? {} : { challenge }) } });
const stored = (email: string) => host.inspect.storage.get<Record<string, unknown>>("sign_in_codes", email);
const wrongFor = (code: string) => (code === "000000" ? "111111" : "000000");
/** Moves EmDash's clock to the clean-up's next run and lets it finish. */
async function runCleanUp() {
  const [task] = await host.inspect.scheduledTasks();
  host.scheduled.setTime(String(task!.nextRunAt));
  await host.scheduled.run();
  await host.waitForDeferredTasks();
}

test("a shopper signs in with the emailed code, is read back, and signs out", async () => {
  expect(await host.inspect.scheduledTasks()).toEqual([
    expect.objectContaining({ name: "accounts-cleanup", schedule: "*/15 * * * *", enabled: 1 }),
  ]);

  const { challenge } = await start("Pat@Example.test");
  const [message] = await host.inspect.email();
  expect(message).toMatchObject({ to: "Pat@Example.test", source: host.manifest.id });
  const code = /sign-in code: ([0-9]{6})$/.exec(String(message!.subject))![1]!;
  expect(String(message!.text)).toContain(`Your Corner Shop sign-in code is ${code}. It expires in 10 minutes.`);

  // Storage keeps only hashes of the code and of the browser's challenge.
  const [row] = await host.inspect.storage.list<Record<string, unknown>>("sign_in_codes");
  expect(row!.id).toBe("pat@example.test");
  expect(row!.data.verifier).toBe(await sha256Hex(`pat@example.test:${code}`));
  expect(row!.data.challengeVerifier).toBe(await sha256Hex(`pat@example.test:${challenge}`));
  expect(JSON.stringify(row)).not.toContain(code);
  expect(JSON.stringify(row)).not.toContain(challenge);

  // The shopper is saved with the address as typed at the first sign-in.
  const verified = await verify("Pat@Example.test", code, challenge);
  expect(verified).toMatchObject({ ok: true, email: "Pat@Example.test" });
  const token = verified.session!;
  const [sessionId, secret] = token.split(".") as [string, string];

  // Storage keeps only a hash of the session secret, tied to this store.
  const [savedSession] = await host.inspect.storage.list<Record<string, unknown>>("sessions");
  expect(savedSession!.data).toMatchObject({
    sessionId, emailKey: "pat@example.test", site: SITE, verifier: await sha256Hex(`${sessionId}:pat@example.test:${secret}`),
  });
  expect(JSON.stringify(await host.inspect.storage.list("sessions"))).not.toContain(secret);
  expect((await host.inspect.storage.get("sign_in_codes", "pat@example.test")) as Record<string, unknown>).toMatchObject({ used: true, tries: 1 });

  expect(await session(token)).toEqual({ ok: true, email: "Pat@Example.test", expiresAt: verified.expiresAt });

  // A used code cannot start a second session.
  refused(await verify("pat@example.test", code, challenge), "CODE_INVALID");

  // The storefront server sends Origin and the session header, without a JSON body.
  const headers = { [SESSION_HEADER]: token };
  refused(await call("sign-out", { headers }), "ORIGIN_DENIED");
  expect(await session(token)).toMatchObject({ ok: true, email: "Pat@Example.test" });
  expect(await call("sign-out", { headers: { ...headers, origin: SITE } })).toEqual({ ok: true, signedOut: true });
  // Signed out is signed out, even after EmDash restarts.
  await host.restart();
  refused(await session(token), "SESSION_DENIED");
  expect(await host.inspect.storage.list("sessions")).toEqual([]);
});

test("the nearest forbidden callers are refused before any shopper data is returned", async () => {
  const pat = await signIn("pat@example.test");
  const sam = await signIn("sam@example.test");
  const [patId, patSecret] = pat.split(".") as [string, string];
  const [samId] = sam.split(".") as [string, string];

  expect(await session(pat)).toMatchObject({ ok: true, email: "pat@example.test" });
  refused(await session(`${patId}.${patSecret.slice(0, -1)}${patSecret.endsWith("A") ? "B" : "A"}`), "SESSION_DENIED"); // altered secret
  refused(await session(`${samId}.${patSecret}`), "SESSION_DENIED"); // another shopper's session id
  refused(await session(patId), "SESSION_DENIED"); // no secret
  refused(await session(""), "SESSION_DENIED");

  // A session that has run out, and one begun on another store, both with a correct secret.
  const secret = "known-secret";
  await host.fixtures.plugin.storage("sessions", "expired", {
    sessionId: "expired", emailKey: "pat@example.test", verifier: await sha256Hex(`expired:pat@example.test:${secret}`),
    site: SITE, createdAt: nowSeconds() - 31 * 86400, expiresAt: nowSeconds() - 60,
  });
  await host.fixtures.plugin.storage("sessions", "elsewhere", {
    sessionId: "elsewhere", emailKey: "pat@example.test", verifier: await sha256Hex(`elsewhere:pat@example.test:${secret}`),
    site: "https://other-shop.example.test", createdAt: nowSeconds(), expiresAt: nowSeconds() + 86400,
  });
  refused(await session(`expired.${secret}`), "SESSION_DENIED");
  refused(await session(`elsewhere.${secret}`), "SESSION_DENIED");

  // The same valid token, sent to a different host name for this store.
  refused(await call("session", {
    method: "GET", url: `https://other-shop.example.test/_emdash/api/plugins/${host.manifest.id}/session`, headers: { [SESSION_HEADER]: pat },
  }), "ORIGIN_DENIED");

  // Writes from another site's page are refused, and sign-out does nothing for them.
  const crossSite = { origin: "https://evil.example.test", "sec-fetch-site": "cross-site" };
  refused(await call("sign-out", { headers: { ...crossSite, [SESSION_HEADER]: pat }, body: {} }), "ORIGIN_DENIED");
  refused(await call("sign-out", { headers: { origin: SITE, "sec-fetch-site": "cross-site", [SESSION_HEADER]: pat }, body: {} }), "ORIGIN_DENIED");
  refused(await call("sign-out", { headers: { [SESSION_HEADER]: pat }, body: {} }), "ORIGIN_DENIED"); // no Origin or Sec-Fetch-Site
  refused(await call("sign-in/start", { headers: crossSite, body: { email: "pat@example.test" } }), "ORIGIN_DENIED");
  expect(await session(pat)).toMatchObject({ ok: true, email: "pat@example.test" });
});

test("a code runs out after 10 minutes and after 5 tries, and only the browser that asked is told", async () => {
  const challenge = "c".repeat(64);
  const fixture = {
    emailKey: "pat@example.test", verifier: await sha256Hex("pat@example.test:123456"), challengeVerifier: await sha256Hex(`pat@example.test:${challenge}`),
    tries: 0, issuedAt: nowSeconds() - 601, expiresAt: nowSeconds() - 1, used: false,
  };
  await host.fixtures.plugin.storage("sign_in_codes", "pat@example.test", fixture);
  refused(await verify("pat@example.test", "123456", challenge), "CODE_EXPIRED");
  const strangers = [await verify("pat@example.test", "123456"), await verify("pat@example.test", "123456", "d".repeat(64))];

  await host.fixtures.plugin.storage("sign_in_codes", "pat@example.test", { ...fixture, issuedAt: nowSeconds() - 60, expiresAt: nowSeconds() + 540 });
  // Guesses without the challenge do not count, and neither does the right code.
  for (let attempt = 0; attempt < 6; attempt += 1) strangers.push(await verify("pat@example.test", "000000"));
  strangers.push(await verify("pat@example.test", "123456"));
  expect(await stored("pat@example.test")).toMatchObject({ tries: 0, used: false });

  for (let attempt = 1; attempt <= 4; attempt += 1) refused(await verify("pat@example.test", "000000", challenge), "CODE_INVALID");
  refused(await verify("pat@example.test", "000000", challenge), "CODE_EXHAUSTED");
  // Even the right code is refused once 5 tries are used, and no session is made.
  refused(await verify("pat@example.test", "123456", challenge), "CODE_EXHAUSTED");
  strangers.push(await verify("pat@example.test", "123456"));

  // To anyone else, expired, live, exhausted and unknown are the same answer.
  strangers.push(await verify("nobody@example.test", "123456"), await verify("nobody@example.test", "123456", challenge));
  for (const answer of strangers) expect(answer).toEqual(CODE_INVALID);
  expect(await host.inspect.storage.list("sessions")).toEqual([]);
  expect(await host.inspect.storage.list("shoppers")).toEqual([]);
});

test("asking for a code looks the same for a shopper and a stranger", async () => {
  await signIn("pat@example.test");
  // Past the 30-second wait.
  await host.fixtures.plugin.storage("sign_in_codes", "pat@example.test", { ...(await stored("pat@example.test")), issuedAt: nowSeconds() - 31 });
  const shape = (answer: Awaited<ReturnType<typeof call>>) => ({ ...answer, email: "", challenge: answer.challenge?.length, expiresAt: typeof answer.expiresAt });
  const known = await call("sign-in/start", { body: { email: "pat@example.test" } });
  const unknown = await call("sign-in/start", { body: { email: "nobody@example.test" } });
  expect(shape(known)).toEqual({ ok: true, email: "", challenge: 64, expiresAt: "string" });
  expect(shape(known)).toEqual(shape(unknown));
});

test("an address over 5 codes an hour or 20 a day is sent no more until one leaves the window", async () => {
  const id = await sha256Hex("address:pat@example.test");
  const sentAt = (...ages: number[]) => host.fixtures.plugin.storage("send_limits", id, { sentAt: ages.map(age => nowSeconds() - age), expiresAt: nowSeconds() + 86400 });
  const ask = () => call("sign-in/start", { body: { email: "Pat@example.test" } });
  const limited = { ok: false, error: { code: "RATE_LIMITED", message: "Too many sign-in codes have been asked for. Please try again later." } };

  await sentAt(3500, 3000, 2000, 1000, 60);
  expect(await ask()).toEqual(limited);
  await sentAt(...Array.from({ length: 20 }, (_, index) => 86000 - index * 4000));
  expect(await ask()).toEqual(limited);
  expect(await host.inspect.email()).toEqual([]);
  expect(await host.inspect.storage.list("sign_in_codes")).toEqual([]);

  await sentAt(86401, 3601, 3000, 2000, 1000, 60);
  expect(await ask()).toMatchObject({ ok: true });
  const row = await host.inspect.storage.get<{ sentAt: number[] }>("send_limits", id);
  expect(row!.sentAt).toHaveLength(6); // the one older than a day is dropped and the new one added
});

test("a client's limit follows the IP address EmDash resolved, not one the caller names", async () => {
  // The dispatcher resolves the IP address, so these go straight to the plugin's route with one resolved.
  const id = await sha256Hex("client:203.0.113.7");
  const ask = (email: string, ip: string | null) => host.transport.invokeRoute("sign-in/start", { email }, {
    url: `${SITE}/_emdash/api/plugins/${host.manifest.id}/sign-in/start`, method: "POST",
    headers: { ...SAME_ORIGIN, "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "198.51.100.1" },
    meta: { ip, userAgent: null, referer: null, geo: null },
  }) as Promise<Awaited<ReturnType<typeof call>>>;
  expect(await ask("a@example.test", "203.0.113.7")).toMatchObject({ ok: true });
  expect(await host.inspect.storage.get("send_limits", id)).toMatchObject({ sentAt: [expect.any(Number)] });
  await host.fixtures.plugin.storage("send_limits", id, { sentAt: Array.from({ length: 30 }, () => nowSeconds() - 60), expiresAt: nowSeconds() + 86340 });
  refused(await ask("b@example.test", "203.0.113.7"), "RATE_LIMITED");
  expect(await stored("b@example.test")).toBeNull();
  expect(await ask("b@example.test", "203.0.113.8")).toMatchObject({ ok: true });
  expect(await ask("c@example.test", null)).toMatchObject({ ok: true });
  // One row for each of a, b and c, and one for each client; the forged headers made none.
  const rows = (await host.inspect.storage.list("send_limits")).map(row => row.id).sort();
  expect(rows).toEqual((await Promise.all(["address:a@example.test", "address:b@example.test", "address:c@example.test", "client:203.0.113.7", "client:203.0.113.8"].map(sha256Hex))).sort());
});

test("the clean-up deletes only expired codes and sessions", async () => {
  const live = await signIn("pat@example.test");
  const past = nowSeconds() - 60;
  await host.fixtures.plugin.storage("sign_in_codes", "old@example.test", {
    emailKey: "old@example.test", verifier: "x", tries: 0, issuedAt: past - 600, expiresAt: past, used: false,
  });
  await host.fixtures.plugin.storage("sessions", "old", {
    sessionId: "old", emailKey: "old@example.test", verifier: "x", site: SITE, createdAt: past - 86400, expiresAt: past,
  });
  await runCleanUp();

  expect((await host.inspect.storage.list("sign_in_codes")).map(row => row.id)).toEqual(["pat@example.test"]);
  expect((await host.inspect.storage.list("sessions")).map(row => row.id)).toEqual([live.split(".")[0]]);
  expect(await session(live)).toMatchObject({ ok: true, email: "pat@example.test" });
});

test("the clean-up drains 60 codes and 150 sessions, 10 codes and 100 sessions a run", async () => {
  const past = nowSeconds() - 60;
  for (let index = 0; index < 60; index += 1) {
    await host.fixtures.plugin.storage("sign_in_codes", `old${index}@example.test`, { emailKey: `old${index}@example.test`, verifier: "x", tries: 0, issuedAt: past - 600, expiresAt: past, used: false });
  }
  for (let index = 0; index < 150; index += 1) {
    await host.fixtures.plugin.storage("sessions", `old${index}`, { sessionId: `old${index}`, emailKey: "old@example.test", verifier: "x", site: SITE, createdAt: past - 86400, expiresAt: past });
  }
  await host.fixtures.plugin.storage("send_limits", "old", { sentAt: [past - 86400], expiresAt: past });
  const left = async () => [(await host.inspect.storage.list("sessions")).length, (await host.inspect.storage.list("sign_in_codes")).length, (await host.inspect.storage.list("send_limits")).length];
  const runs = [];
  for (let run = 0; run < 7; run += 1) {
    await runCleanUp();
    runs.push(await left());
  }
  expect(runs).toEqual([[50, 50, 1], [0, 40, 1], [0, 30, 1], [0, 20, 1], [0, 10, 1], [0, 0, 1], [0, 0, 0]]);
});

test("after an update, the first clean-up replaces the twice-a-day schedule", async () => {
  // EmDash does not run plugin:activate again when a store updates the plugin, so the old schedule is still there.
  await (env as { DB: D1Database }).DB.prepare("UPDATE _emdash_cron_tasks SET schedule = '0 */12 * * *' WHERE task_name = 'accounts-cleanup'").run();
  expect(await host.inspect.scheduledTasks()).toEqual([expect.objectContaining({ schedule: "0 */12 * * *" })]);
  await runCleanUp();
  expect(await host.inspect.scheduledTasks()).toEqual([expect.objectContaining({ name: "accounts-cleanup", schedule: "*/15 * * * *", enabled: 1 })]);
});

test("a sign-in code stored before this version still signs the shopper in", async () => {
  const issuedAt = nowSeconds() - 90;
  const expiresAt = issuedAt + 600;
  const verifier = await sha256Hex("pat@example.test:123456");
  await host.fixtures.plugin.storage("sign_in_codes", "pat@example.test", {
    emailKey: "pat@example.test", verifier, tries: 2, issuedAt, expiresAt, used: false,
  });
  expect(await verify("pat@example.test", "000000")).toEqual(CODE_INVALID);
  expect(await host.inspect.storage.get("sign_in_codes", "pat@example.test")).toMatchObject({
    tries: 3, used: false, expiresAt, verifier,
  });
  const verified = await verify("pat@example.test", "123456");
  expect(verified).toMatchObject({ ok: true, email: "pat@example.test" });
  expect(await stored("pat@example.test")).toMatchObject({ tries: 4, used: true, expiresAt, verifier });
});

test("a new code after the wait replaces the stored one", async () => {
  const issuedAt = nowSeconds() - 31;
  const expiresAt = issuedAt + 600;
  await host.fixtures.plugin.storage("sign_in_codes", "pat@example.test", {
    emailKey: "pat@example.test",
    verifier: await sha256Hex("pat@example.test:123456"),
    tries: 1,
    issuedAt,
    expiresAt,
    used: false,
  });
  const { code, challenge } = await start("pat@example.test");
  const replaced = await stored("pat@example.test");
  expect(replaced).toMatchObject({ used: false, tries: 0, verifier: await sha256Hex(`pat@example.test:${code}`) });
  expect(Number(replaced?.expiresAt)).toBeGreaterThan(expiresAt);
  refused(await verify("pat@example.test", wrongFor(code), challenge), "CODE_INVALID");
  const verified = await verify("pat@example.test", code, challenge);
  expect(verified).toMatchObject({ ok: true, email: "pat@example.test" });
});
