import type { StorageCollection } from "emdash";
import { isRecord, normalizeEmail, randomSecret, randomSixDigitCode, sha256Hex, sortedKeys, timingSafeEqual } from "./shared.js";

/** The numbers DinkusKit Commerce uses today, carried over (accounts-v1-scope-20261121). */
export const CODE_LIFETIME_SECONDS = 600;
export const CODE_TRIES = 5;
export const CODE_COOLDOWN_SECONDS = 30;
export const SESSION_LIFETIME_SECONDS = 30 * 86400;

const HOUR_SECONDS = 3600;
const DAY_SECONDS = 86400;
/** Codes sent in any rolling hour and any rolling day. */
interface SendLimit { hour: number; day: number }
/** Per email address. */
export const ADDRESS_LIMIT: SendLimit = { hour: 5, day: 20 };
/** Per client network; higher, because one office or phone carrier can put many shoppers behind one IP address. */
export const CLIENT_LIMIT: SendLimit = { hour: 30, day: 100 };

/** The store's server pages pass the shopper's session token in this header, read from their cookie. */
export const SESSION_HEADER = "x-dinkus-accounts-session";

export const SHOPPERS = "shoppers";
export const SIGN_IN_CODES = "sign_in_codes";
export const SESSIONS = "sessions";
export const SEND_LIMITS = "send_limits";

/** A delivery address in DinkusKit Commerce checkout's shape, so checkout can take it as it is. */
export interface DeliveryAddress {
  name: string;
  line1: string;
  line2?: string;
  city: string;
  region?: string;
  postalCode: string;
  /** ISO 3166-1 alpha-2, upper case. */
  country: string;
}

export interface ShopperRecord {
  emailKey: string;
  email: string;
  /** One phone number and one delivery address (accounts-saved-address-20261122); absent until saved. */
  phone?: string;
  delivery?: DeliveryAddress;
  createdAt: string;
  updatedAt: string;
}

export interface SignInCodeRecord {
  emailKey: string;
  /** SHA-256 of "emailKey:code"; the code itself is never stored. */
  verifier: string;
  tries: number;
  issuedAt: number;
  expiresAt: number;
  used: boolean;
  /**
   * SHA-256 of "emailKey:challenge"; the challenge is only in the cookie of the browser that asked
   * for the code. Absent on rows stored before the field existed; those still sign in without one.
   */
  challengeVerifier?: string;
}

/** The codes one address or one client network was sent in the last day. The row's ID is a hash of which one. */
export interface SendLimitRecord {
  sentAt: number[];
  /** When the newest send leaves the rolling day; clean-up deletes the row after it. */
  expiresAt: number;
}

export interface SessionRecord {
  sessionId: string;
  emailKey: string;
  /** SHA-256 of "sessionId:emailKey:secret"; the secret is only in the shopper's cookie. */
  verifier: string;
  /** The store's origin when the session began; a session never works on another site. */
  site: string;
  createdAt: number;
  expiresAt: number;
}

type Collection<T> = Pick<StorageCollection<T>, "get" | "getVersioned" | "compareAndSet" | "delete">;

export interface SignInStore {
  shoppers: Collection<ShopperRecord>;
  codes: Collection<SignInCodeRecord>;
  sessions: Collection<SessionRecord>;
  limits: Collection<SendLimitRecord>;
}

export interface SignInHost {
  /** The store's own origin, from EmDash's site settings. */
  site: string;
  storeName: string;
  /** The shopper's network from the IP address EmDash resolved; undefined when it resolved none. */
  client?: string;
  send?: (message: { to: string; subject: string; text: string }) => Promise<void>;
  /** Test seams. */
  now?: () => number;
  newCode?: () => string;
  newSessionId?: () => string;
  newSecret?: () => string;
}

export type SignInErrorCode =
  | "CODE_EXHAUSTED" | "CODE_EXPIRED" | "CODE_INVALID" | "CONTENTION" | "EMAIL_INVALID" | "EMAIL_REQUIRED"
  | "EMAIL_UNAVAILABLE" | "INVALID_INPUT" | "ORIGIN_DENIED" | "RATE_LIMITED" | "SESSION_DENIED" | "UNAVAILABLE"
  | "ADDRESS_INVALID" | "ADDRESS_REQUIRED" | "PHONE_INVALID" | "STALE_FORM";

/** The message a shopper sees for each refusal. */
export const SIGN_IN_ERRORS: Record<SignInErrorCode, string> = {
  CODE_EXHAUSTED: "That code has had 5 tries. Ask for a new code.",
  CODE_EXPIRED: "That sign-in code has expired. Ask for a new one.",
  CODE_INVALID: "That sign-in code is not right. Check the latest email, or ask for a new code.",
  CONTENTION: "Something changed at the same moment. Please try again.",
  EMAIL_INVALID: "Enter a valid email address.",
  EMAIL_REQUIRED: "Enter your email address.",
  EMAIL_UNAVAILABLE: "This store cannot send sign-in emails right now. You can still check out as a guest.",
  INVALID_INPUT: "That request was not understood.",
  ORIGIN_DENIED: "That request did not come from this store.",
  RATE_LIMITED: "Please wait 30 seconds before asking for another code.",
  SESSION_DENIED: "You are not signed in.",
  UNAVAILABLE: "Shopper accounts are unavailable right now.",
  ADDRESS_INVALID: "Check the address and try again.",
  ADDRESS_REQUIRED: "Fill in name, address, city, postal code and country, or clear the whole address.",
  PHONE_INVALID: "Enter a phone number of up to 64 characters.",
  STALE_FORM: "This page is out of date because you signed in or out in another tab. Reload it and try again.",
};

/** RATE_LIMITED's message once an hourly or daily limit is reached, when waiting 30 seconds would not help. */
const LIMIT_REACHED = "Too many sign-in codes have been asked for. Please try again later.";

export type Refusal = { ok: false; error: { code: SignInErrorCode; message: string } };
export const refusal = (code: SignInErrorCode, message = SIGN_IN_ERRORS[code]): Refusal => ({ ok: false, error: { code, message } });

class Refused extends Error {
  constructor(readonly code: SignInErrorCode, readonly shopperMessage?: string) { super(code); }
}
export function refuse(code: SignInErrorCode, message?: string): never {
  throw new Refused(code, message);
}
/** Runs the work and turns a refusal, or any surprise, into { ok: false, error }. */
export async function answer<T>(work: () => Promise<T>): Promise<T | Refusal> {
  try {
    return await work();
  } catch (error) {
    return error instanceof Refused ? refusal(error.code, error.shopperMessage) : refusal("UNAVAILABLE");
  }
}

export const clock = (host: SignInHost) => host.now?.() ?? Math.floor(Date.now() / 1000);
export const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

function email(input: unknown, ...shapes: string[]) {
  if (!isRecord(input)) refuse("INVALID_INPUT");
  const actual = sortedKeys(input);
  const matches = shapes.some(shape => {
    const expected = shape.split(",").sort();
    return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
  });
  if (!matches) refuse("INVALID_INPUT");
  const normalized = normalizeEmail(input.email);
  if (typeof normalized === "string") refuse(normalized);
  return normalized;
}

/**
 * True when the sender may already have accepted the message. A timeout or abort is that case:
 * the provider can accept the message and only then stop answering. A definite refusal is not.
 */
function deliveryMayHaveBeenAccepted(error: unknown): boolean {
  if (isRecord(error) && error.accepted === false) return false;
  if (isRecord(error) && error.accepted === true) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  return /timed out|timeout/i.test(error.message);
}

const challengeHash = (emailKey: string, challenge: string) => sha256Hex(`${emailKey}:${challenge}`);

const sentSince = (sentAt: number[], start: number) => sentAt.filter(at => at > start);
const atLimit = (sentAt: number[], limit: SendLimit, now: number) =>
  sentSince(sentAt, now - HOUR_SECONDS).length >= limit.hour || sentSince(sentAt, now - DAY_SECONDS).length >= limit.day;

/** Shoppers behind one IP address can ask at the same moment, so a lost write is read again this many times. */
const LIMIT_ATTEMPTS = 3;

/** Counts one code against a limit before it is sent, or refuses when the limit is reached. */
async function countSend(limits: Collection<SendLimitRecord>, id: string, limit: SendLimit, now: number): Promise<void> {
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt += 1) {
    const row = await limits.getVersioned(id);
    const sentAt = sentSince(row?.value.sentAt ?? [], now - DAY_SECONDS);
    if (atLimit(sentAt, limit, now)) refuse("RATE_LIMITED", LIMIT_REACHED);
    const next = { sentAt: [...sentAt, now], expiresAt: now + DAY_SECONDS };
    if ((await limits.compareAndSet(id, row?.revision ?? null, next)).applied) return;
  }
  refuse("CONTENTION");
}

/** Takes back one counted code that was never sent. */
async function uncountSend(limits: Collection<SendLimitRecord>, id: string, sent: number): Promise<void> {
  for (let attempt = 0; attempt < LIMIT_ATTEMPTS; attempt += 1) {
    const row = await limits.getVersioned(id);
    const index = row?.value.sentAt.indexOf(sent) ?? -1;
    if (!row || index < 0) return;
    if ((await limits.compareAndSet(id, row.revision, { ...row.value, sentAt: row.value.sentAt.filter((_, at) => at !== index) })).applied) return;
  }
}

/**
 * Emails a 6-digit code. It answers the same whether or not the address has signed in before,
 * so the form never tells a stranger who shops here. The challenge it returns goes into the
 * shopper's cookie: only the browser that asked for a code can try it.
 */
export function startSignIn(store: SignInStore, host: SignInHost, input: unknown) {
  return answer(async () => {
    if (!host.send) refuse("EMAIL_UNAVAILABLE");
    const { email: address, emailKey } = email(input, "email");
    const now = clock(host);
    const existing = await store.codes.getVersioned(emailKey);
    if (existing && now - existing.value.issuedAt < CODE_COOLDOWN_SECONDS) refuse("RATE_LIMITED");
    // A request refused for a limit counts against neither, so a client over its own limit never uses up the address's.
    const addressId = await sha256Hex(`address:${emailKey}`);
    if (atLimit((await store.limits.get(addressId))?.sentAt ?? [], ADDRESS_LIMIT, now)) refuse("RATE_LIMITED", LIMIT_REACHED);
    const clientId = host.client ? await sha256Hex(`client:${host.client}`) : null;
    if (clientId) await countSend(store.limits, clientId, CLIENT_LIMIT, now);
    try {
      await countSend(store.limits, addressId, ADDRESS_LIMIT, now);
    } catch (error) {
      if (clientId) await uncountSend(store.limits, clientId, now).catch(() => {});
      throw error;
    }
    const code = (host.newCode ?? randomSixDigitCode)();
    if (!/^[0-9]{6}$/.test(code)) {
      await uncountSend(store.limits, addressId, now).catch(() => {});
      if (clientId) await uncountSend(store.limits, clientId, now).catch(() => {});
      refuse("UNAVAILABLE");
    }
    const challenge = randomSecret();
    const record: SignInCodeRecord = {
      emailKey, verifier: await sha256Hex(`${emailKey}:${code}`), challengeVerifier: await challengeHash(emailKey, challenge),
      tries: 0, issuedAt: now, expiresAt: now + CODE_LIFETIME_SECONDS, used: false,
    };
    const written = await store.codes.compareAndSet(emailKey, existing?.revision ?? null, record);
    if (!written.applied) {
      await uncountSend(store.limits, addressId, now).catch(() => {});
      if (clientId) await uncountSend(store.limits, clientId, now).catch(() => {});
      refuse("CONTENTION");
    }
    try {
      await host.send({
        to: address,
        subject: `Your ${host.storeName} sign-in code: ${code}`,
        text: `Your ${host.storeName} sign-in code is ${code}. It expires in 10 minutes. If you did not ask for it, you can ignore this email.`,
      });
    } catch (error) {
      // A code that was never delivered must not hold the 30-second wait or replace one that was. No one
      // has this code's challenge yet, so only a newer request can have changed the row; that one is kept.
      const restored = existing?.value ?? { ...record, issuedAt: 0, expiresAt: 0, used: true };
      await store.codes.compareAndSet(emailKey, written.revision, restored).catch(() => {});
      // Nor does it count against the address. It stays counted against the client, who could otherwise
      // keep the store's email sender busy with addresses it refuses.
      if (!deliveryMayHaveBeenAccepted(error)) await uncountSend(store.limits, addressId, now).catch(() => {});
      refuse("EMAIL_UNAVAILABLE");
    }
    return { ok: true as const, email: address, challenge, expiresAt: iso(record.expiresAt) };
  });
}

/**
 * Checks the code and starts a 30-day session. The session token goes into the shopper's cookie.
 * Without the challenge from the request that sent the code, every answer is CODE_INVALID and no
 * try is counted: a stranger can neither use up a shopper's tries nor tell from the answer whether
 * the address has a code.
 */
export function verifySignIn(store: SignInStore, host: SignInHost, input: unknown) {
  return answer(async () => {
    const { email: address, emailKey } = email(input, "code,email", "challenge,code,email");
    const { code, challenge } = input as { code: unknown; challenge?: unknown };
    if (typeof code !== "string" || !/^[0-9]{6}$/.test(code.trim())) refuse("CODE_INVALID");
    const now = clock(host);
    const presented = await challengeHash(emailKey, typeof challenge === "string" ? challenge : "");
    const stored = await store.codes.getVersioned(emailKey);
    if (!stored || stored.value.used) refuse("CODE_INVALID");
    const issued = stored.value;
    // A code sent before challenges existed has none to match. It still works, and its tries still
    // count, but it never says why it was refused.
    const challenged = issued.challengeVerifier !== undefined && timingSafeEqual(issued.challengeVerifier, presented);
    if (!challenged && issued.challengeVerifier !== undefined) refuse("CODE_INVALID");
    if (issued.tries >= CODE_TRIES) refuse(challenged ? "CODE_EXHAUSTED" : "CODE_INVALID");
    if (now >= issued.expiresAt) refuse(challenged ? "CODE_EXPIRED" : "CODE_INVALID");
    const matches = timingSafeEqual(issued.verifier, await sha256Hex(`${emailKey}:${code.trim()}`));
    // Every try counts, right or wrong, and a right one uses the code up.
    const counted = await store.codes.compareAndSet(emailKey, stored.revision, { ...issued, tries: issued.tries + 1, used: matches });
    if (!counted.applied) refuse(challenged || matches ? "CONTENTION" : "CODE_INVALID");
    if (!matches) refuse(challenged && issued.tries + 1 >= CODE_TRIES ? "CODE_EXHAUSTED" : "CODE_INVALID");

    const shopper = await store.shoppers.getVersioned(emailKey);
    if (!shopper) {
      const created = await store.shoppers.compareAndSet(emailKey, null, { emailKey, email: address, createdAt: iso(now), updatedAt: iso(now) });
      if (!created.applied && !(await store.shoppers.get(emailKey))) refuse("CONTENTION");
    }
    const sessionId = (host.newSessionId ?? (() => crypto.randomUUID()))();
    const secret = (host.newSecret ?? randomSecret)();
    if (!sessionId.trim() || sessionId.includes(".") || !secret.trim()) refuse("UNAVAILABLE");
    const session: SessionRecord = {
      sessionId, emailKey, verifier: await sha256Hex(`${sessionId}:${emailKey}:${secret}`), site: host.site, createdAt: now, expiresAt: now + SESSION_LIFETIME_SECONDS,
    };
    if (!(await store.sessions.compareAndSet(sessionId, null, session)).applied) refuse("CONTENTION");
    return { ok: true as const, email: shopper?.value.email ?? address, session: `${sessionId}.${secret}`, expiresAt: iso(session.expiresAt) };
  });
}

/** The live session a token names, or a refusal; any doubt counts as signed out. */
export async function findSession(store: SignInStore, host: SignInHost, token: string | undefined): Promise<SessionRecord> {
  const dot = token?.indexOf(".") ?? -1;
  if (!token || dot <= 0 || dot === token.length - 1) refuse("SESSION_DENIED");
  const sessionId = token.slice(0, dot);
  const stored = await store.sessions.get(sessionId);
  if (!stored || stored.sessionId !== sessionId || stored.site !== host.site || !Number.isSafeInteger(stored.expiresAt) || clock(host) >= stored.expiresAt) {
    refuse("SESSION_DENIED");
  }
  if (!timingSafeEqual(stored.verifier, await sha256Hex(`${sessionId}:${stored.emailKey}:${token.slice(dot + 1)}`))) refuse("SESSION_DENIED");
  return stored;
}

/** Who is signed in, for the store's own server pages. */
export function readSession(store: SignInStore, host: SignInHost, token: string | undefined) {
  return answer(async () => {
    const session = await findSession(store, host, token);
    const shopper = await store.shoppers.get(session.emailKey);
    if (!shopper) refuse("SESSION_DENIED");
    return { ok: true as const, email: shopper.email, expiresAt: iso(session.expiresAt) };
  });
}

export function signOut(store: SignInStore, host: SignInHost, token: string | undefined) {
  return answer(async () => {
    const session = await findSession(store, host, token);
    await store.sessions.delete(session.sessionId);
    return { ok: true as const, signedOut: true as const };
  });
}
