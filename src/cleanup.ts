import type { PluginContext, StorageCollection } from "emdash";
import { SEND_LIMITS, SESSIONS, SIGN_IN_CODES } from "./sign-in.js";

export const CLEANUP_TASK = "accounts-cleanup";
export const CLEANUP_SCHEDULE = "*/15 * * * *";
/**
 * EmDash's sandbox allows 30 calls per run and every storage or cron call is one. A full run makes
 * 27: 2 to keep the schedule, 2 for sessions, 1 + 2 per code, and 2 for send limits. The next run
 * takes the rest.
 */
const ROWS_PER_RUN = 100;
const CODES_PER_RUN = 10;

/** Registers the cleanup; scheduling the same task again only keeps it. */
export async function scheduleCleanup(ctx: PluginContext): Promise<void> {
  await ctx.cron?.schedule(CLEANUP_TASK, { schedule: CLEANUP_SCHEDULE });
}

/**
 * Replaces a schedule an earlier version registered. Updating the plugin does not run its
 * activation again, so the cleanup itself has to. EmDash has already set the next run by the old
 * schedule at this point; the new one takes over from there.
 */
export async function keepCleanupSchedule(ctx: PluginContext): Promise<void> {
  const task = (await ctx.cron?.list())?.find(({ name }) => name === CLEANUP_TASK);
  if (task?.schedule !== CLEANUP_SCHEDULE) await scheduleCleanup(ctx);
}

/**
 * Deletes expired sessions, sign-in codes and send limits. EmDash plugin storage keeps rows until a
 * plugin deletes them, and an expired row is already ignored, so this only stops them piling up.
 */
export async function cleanUpExpired(ctx: PluginContext, now = Math.floor(Date.now() / 1000)): Promise<number> {
  const expired = { where: { expiresAt: { lte: now } } };
  const collection = (name: string) => ctx.storage[name] as StorageCollection<{ expiresAt: number }>;
  const deleteAll = async (name: string) => {
    const { items } = await collection(name).query({ ...expired, limit: ROWS_PER_RUN });
    return items.length ? collection(name).deleteMany(items.map(({ id }) => id)) : 0;
  };

  // A session is never extended, so one that has expired can go without a second look.
  let deleted = await deleteAll(SESSIONS);

  const codes = collection(SIGN_IN_CODES);
  for (const { id } of (await codes.query({ ...expired, limit: CODES_PER_RUN })).items) {
    // sign-in/start may have put a fresh code under the same key since the query. Delete only
    // the revision read here, and only while it is still expired, so a new code is never lost.
    const current = await codes.getVersioned(id);
    if (!current || !(current.value.expiresAt <= now)) continue;
    if ((await codes.compareAndDelete(id, current.revision)).applied) deleted += 1;
  }

  // An expired row has no send left in its rolling day. One counted since the query is forgotten at worst.
  return deleted + await deleteAll(SEND_LIMITS);
}
