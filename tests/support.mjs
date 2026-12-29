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

export const SANDBOX_BRIDGE_LIMIT = 30;

/** Wraps a mock PluginContext to enforce EmDash's per-invocation 30-call sandbox bridge cap. */
export function meterBridge(ctx, { limit = SANDBOX_BRIDGE_LIMIT, label = "sandbox invocation" } = {}) {
  let calls = 0;
  let overflowError = null;
  const names = [];
  const take = (kind, key) => {
    calls += 1;
    const callName = `${kind}.${String(key)}`;
    names.push(callName);
    if (calls > limit) {
      const error = new Error(`${label}: sandbox bridge call ${calls} exceeded ${limit} (${callName})`);
      if (!overflowError) overflowError = error;
      throw error;
    }
  };
  const wrap = (target, kind) => {
    if (!target || typeof target !== "object") return target;
    return new Proxy(target, {
      get(object, key) {
        const value = object[key];
        if (typeof value !== "function") return value;
        return (...args) => {
          take(kind, key);
          return value.apply(object, args);
        };
      },
    });
  };
  const storage = ctx.storage && typeof ctx.storage === "object"
    ? new Proxy(ctx.storage, {
        get(object, name) {
          const table = object[name];
          return table && typeof table === "object" ? wrap(table, String(name)) : table;
        },
      })
    : ctx.storage;
  const metered = {
    ...ctx,
    ...(ctx.storage ? { storage } : {}),
    ...(ctx.kv ? { kv: wrap(ctx.kv, "kv") } : {}),
    ...(ctx.settings ? { settings: wrap(ctx.settings, "settings") } : {}),
    ...(ctx.http ? { http: wrap(ctx.http, "http") } : {}),
    ...(ctx.cron ? { cron: wrap(ctx.cron, "cron") } : {}),
    ...(ctx.email ? { email: wrap(ctx.email, "email") } : {}),
    ...(ctx.log ? { log: wrap(ctx.log, "log") } : {}),
    ...(ctx.users ? { users: wrap(ctx.users, "users") } : {}),
    ...(ctx.media ? { media: wrap(ctx.media, "media") } : {}),
  };
  const assertWithinBudget = () => {
    if (overflowError) throw overflowError;
    if (calls > limit) {
      throw new Error(`${label}: sandbox bridge calls ${calls} exceeded ${limit}`);
    }
  };
  return {
    ctx: metered,
    get calls() { return calls; },
    get exceeded() { return overflowError !== null || calls > limit; },
    get overflowError() { return overflowError; },
    names,
    assertWithinBudget,
  };
}

export async function withBridgeBudget(ctx, options, fn) {
  const meter = meterBridge(ctx, options);
  try {
    return await fn(meter.ctx, meter);
  } finally {
    meter.assertWithinBudget();
  }
}

export const sameSite = { origin: SITE, "sec-fetch-site": "same-origin" };
export const call = (ctx, name, { input, headers = sameSite, ip = null, url = `${SITE}/_emdash/api/plugins/dinkus-accounts/${name}`, method } = {}) => {
  const route = plugin.routes[name];
  return withBridgeBudget(ctx, { label: `route:${name}` }, meteredCtx =>
    route.handler({ input, request: { url, method: method ?? route.methods[0], headers }, requestMeta: { ip, userAgent: null, referer: null, geo: null } }, meteredCtx),
  );
};
export const hook = (ctx, name, event = {}) =>
  withBridgeBudget(ctx, { label: `hook:${name}` }, meteredCtx => plugin.hooks[name](event, meteredCtx));
export const codeIn = message => message.text.match(/\b(\d{6})\b/)[1];

export async function signIn(ctx, sent, email = "Pat@Example.test") {
  const { ok, challenge } = await call(ctx, "sign-in/start", { input: { email } });
  assert.equal(ok, true);
  const verified = await call(ctx, "sign-in/verify", { input: { email, code: codeIn(sent.at(-1)), challenge } });
  assert.equal(verified.ok, true);
  return verified;
}


/** Every bridge call the plugin makes; each counts against EmDash's 30-call sandbox limit. */
export function countCalls(ctx, options = {}) {
  const meter = meterBridge(ctx, options);
  return {
    counter: {
      get calls() { return meter.calls; },
      get exceeded() { return meter.exceeded; },
      names: meter.names,
      assertWithinBudget: meter.assertWithinBudget,
    },
    ctx: meter.ctx,
    assertWithinBudget: meter.assertWithinBudget,
  };
}
