import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";

export const SITE = "https://shop.example.test";
export const SESSION_HEADER = "x-dinkus-accounts-session";

/** EmDash plugin storage, in memory: revisions, compare-and-set, and expiresAt range queries. */
export function collection() {
  const rows = new Map();
  let revision = 0;
  return {
    rows,
    async get(id) { return rows.has(id) ? structuredClone(rows.get(id).value) : null; },
    async getVersioned(id) { return rows.has(id) ? structuredClone(rows.get(id)) : null; },
    async compareAndSet(id, expected, value) {
      const current = rows.get(id);
      if ((current?.revision ?? null) !== expected) return { applied: false };
      const next = { value: structuredClone(value), revision: String(++revision) };
      rows.set(id, next);
      return { applied: true, revision: next.revision };
    },
    async delete(id) { return rows.delete(id); },
    async compareAndDelete(id, expected) {
      if (rows.get(id)?.revision !== expected) return { applied: false };
      rows.delete(id);
      return { applied: true };
    },
    async deleteMany(ids) { return ids.filter(id => rows.delete(id)).length; },
    async query({ where, limit = 50 }) {
      const matching = [...rows].filter(([, row]) => row.value.expiresAt <= where.expiresAt.lte);
      return { items: matching.slice(0, limit).map(([id, row]) => ({ id, data: row.value })), hasMore: matching.length > limit };
    },
  };
}

export function store({ email = true, failSend = false, site = SITE } = {}) {
  const sent = [];
  const ctx = {
    site: { url: site, name: "Corner Shop" },
    storage: { shoppers: collection(), sign_in_codes: collection(), sessions: collection(), send_limits: collection() },
    email: email ? { send: async message => { if (failSend) throw new Error("smtp down"); sent.push(message); } } : undefined,
    cron: {
      scheduled: [],
      schedule: async (name, opts) => { ctx.cron.scheduled = [...ctx.cron.scheduled.filter(task => task[0] !== name), [name, opts.schedule]]; },
      list: async () => ctx.cron.scheduled.map(([name, schedule]) => ({ name, schedule, nextRunAt: "", lastRunAt: null })),
    },
  };
  return { ctx, sent };
}

export const sameSite = { origin: SITE, "sec-fetch-site": "same-origin" };
export const call = (ctx, name, { input, headers = sameSite, ip = null, url = `${SITE}/_emdash/api/plugins/dinkus-accounts/${name}`, method } = {}) => {
  const route = plugin.routes[name];
  return route.handler({ input, request: { url, method: method ?? route.methods[0], headers }, requestMeta: { ip, userAgent: null, referer: null, geo: null } }, ctx);
};
export const codeIn = message => message.text.match(/\b(\d{6})\b/)[1];

export async function signIn(ctx, sent, email = "Pat@Example.test") {
  const { ok, challenge } = await call(ctx, "sign-in/start", { input: { email } });
  assert.equal(ok, true);
  const verified = await call(ctx, "sign-in/verify", { input: { email, code: codeIn(sent.at(-1)), challenge } });
  assert.equal(verified.ok, true);
  return verified;
}


/** Every storage, email and cron call the plugin makes; each is one call against EmDash's sandbox limit. */
export function countCalls(ctx) {
  const counter = { calls: 0, names: [] };
  const wrap = (target, label) => new Proxy(target, {
    get(object, key) {
      const value = object[key];
      if (typeof value !== "function") return value;
      return (...args) => {
        counter.calls += 1;
        counter.names.push(`${label}.${String(key)}`);
        return value.apply(object, args);
      };
    },
  });
  const storage = Object.fromEntries(Object.entries(ctx.storage).map(([name, rows]) => [name, wrap(rows, name)]));
  return { counter, ctx: { ...ctx, storage, cron: wrap(ctx.cron, "cron"), email: ctx.email && wrap(ctx.email, "email") } };
}
