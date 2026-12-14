/** Runtime proof for edge inputs: trimming, malformed shapes, repeated saves, and @ in request URLs. */
import { expect, test } from "vitest";
import { call, host, refused, SAME_ORIGIN, session, SESSION_HEADER, signIn, SITE } from "./support.js";

const delivery = { name: "Pat Shopper", line1: "1 Main St", city: "Springfield", region: "IL", postalCode: "62701", country: "US" };
const readAccount = (token: string) => call("account", { method: "GET", headers: { [SESSION_HEADER]: token } });
const saveAccount = (token: string, fields: Record<string, unknown>) =>
  call("account", { headers: { ...SAME_ORIGIN, [SESSION_HEADER]: token, "content-type": "application/json" }, rawBody: JSON.stringify(fields) });

test("padded sign-in email, code, phone and address fields are trimmed in the sandbox", async () => {
  expect(await call("sign-in/start", { body: { email: "\tPat@Example.test\n" } })).toMatchObject({ ok: true, email: "Pat@Example.test" });
  const [message] = await host.inspect.email();
  const code = /sign-in code: ([0-9]{6})$/.exec(String(message!.subject))![1]!;
  const verified = await call("sign-in/verify", { body: { email: "Pat@Example.test", code: ` ${code} ` } });
  expect(verified).toMatchObject({ ok: true, email: "Pat@Example.test" });
  const token = verified.session!;
  const formToken = (await readAccount(token)).formToken as string;
  const saved = await saveAccount(token, { formToken, phone: "\t555-0100\n", delivery: { ...delivery, name: "\tPat Shopper\n", country: " us " } });
  expect(saved).toMatchObject({ ok: true, phone: "555-0100", delivery: { name: "Pat Shopper", country: "US" } });
  expect(await host.inspect.storage.get("shoppers", "pat@example.test")).toMatchObject({ phone: "555-0100", delivery: { name: "Pat Shopper", country: "US" } });
});

test("malformed shapes, numeric codes and comma keys are refused in the sandbox", async () => {
  refused(await call("sign-in/start", { body: { "code,email": "123456" } }), "INVALID_INPUT");
  refused(await call("sign-in/verify", { body: { "code,email": "123456" } }), "INVALID_INPUT");
  refused(await call("sign-in/start", { body: { email: 5 } }), "EMAIL_REQUIRED");
  expect(await call("sign-in/start", { body: { email: "pat@example.test" } })).toMatchObject({ ok: true });
  const [message] = await host.inspect.email();
  const code = /sign-in code: ([0-9]{6})$/.exec(String(message!.subject))![1]!;
  refused(await call("sign-in/verify", { body: { email: "pat@example.test", code: Number(code) } }), "CODE_INVALID");
  refused(await call("sign-in/verify", { body: { email: "pat@example.test", code: "12345" } }), "CODE_INVALID");
  const verified = await call("sign-in/verify", { body: { email: "pat@example.test", code } });
  expect(verified).toMatchObject({ ok: true });
  expect(await host.inspect.storage.get("sign_in_codes", "pat@example.test")).toMatchObject({ tries: 1, used: true });
  const token = verified.session!;
  const headers = { ...SAME_ORIGIN, [SESSION_HEADER]: token };
  for (const rawBody of ["null", "[]", "5", "{"]) {
    refused(await call("account", { headers, rawBody }), "INVALID_INPUT");
  }
  expect(await readAccount(token)).toMatchObject({ ok: true, email: "pat@example.test", phone: null, delivery: null });
});

test("repeating saves and clears stays consistent across a restart", async () => {
  const token = await signIn("pat@example.test");
  const formToken = (await readAccount(token)).formToken as string;
  const body = { formToken, phone: "555-0100", delivery };
  expect(await saveAccount(token, body)).toMatchObject({ ok: true, phone: "555-0100", delivery });
  expect(await saveAccount(token, body)).toMatchObject({ ok: true, phone: "555-0100", delivery });
  await host.restart();
  expect(await saveAccount(token, body)).toMatchObject({ ok: true, phone: "555-0100", delivery });
  expect(await saveAccount(token, { formToken, phone: null })).toMatchObject({ ok: true, phone: null, delivery });
  expect(await saveAccount(token, { formToken, phone: null })).toMatchObject({ ok: true, phone: null, delivery });
  expect(await call("sign-out", { headers: { ...SAME_ORIGIN, [SESSION_HEADER]: token }, body: {} })).toEqual({ ok: true, signedOut: true });
  refused(await call("sign-out", { headers: { ...SAME_ORIGIN, [SESSION_HEADER]: token }, body: {} }), "SESSION_DENIED");
  refused(await session(token), "SESSION_DENIED");
});

test("URLs with @ in the query work; credentialed hosts do not", async () => {
  const token = await signIn("pat@example.test");
  const headers = { [SESSION_HEADER]: token };
  expect(await call("session", {
    method: "GET",
    url: `${SITE}/_emdash/api/plugins/${host.manifest.id}/session?next=/@pat&email=a@b.test`,
    headers,
  })).toMatchObject({ ok: true, email: "pat@example.test" });
  refused(await call("session", {
    method: "GET",
    url: `https://user@shop.example.test/_emdash/api/plugins/${host.manifest.id}/session`,
    headers,
  }), "ORIGIN_DENIED");
  refused(await call("session", {
    method: "GET",
    url: `https://shop.example.test@evil.example.test/_emdash/api/plugins/${host.manifest.id}/session`,
    headers,
  }), "ORIGIN_DENIED");
});
