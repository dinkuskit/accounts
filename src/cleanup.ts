import type { PluginContext, StorageCollection } from "emdash";
import { SEND_LIMITS, SESSIONS, SIGN_IN_CODES } from "./sign-in.js";

export const CLEANUP_TASK = "accounts-cleanup";
export const CLEANUP_SCHEDULE = "*/15 * * * *";
/**
 * EmDash's sandbox allows 30 calls per run and every storage or cron call is one. A full run makes
 * at most 26: 2 to keep the schedule, 2 for sessions, 1 query each for codes and send limits, and
 * up to 10 revision-checked deletes (getVersioned + compareAndDelete) shared across codes first,
 * then send limits. The next run takes the rest.
 */
const ROWS_PER_RUN = 100;
const CHECKED_DELETES_PER_RUN = 10;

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
  const deleteChecked = async (name: string, budget: number) => {
    if (budget <= 0) return { removed: 0, checked: 0 };
    const table = collection(name);
    let removed = 0;
    let checked = 0;
    for (const { id } of (await table.query({ ...expired, limit: budget })).items) {
      // Mutable rows (codes and send-limit counters) may be renewed between query and delete.
      // Delete only the revision read here, and only while it is still expired.
      checked += 1;
      const current = await table.getVersioned(id);
      if (!current || !(current.value.expiresAt <= now)) continue;
      if ((await table.compareAndDelete(id, current.revision)).applied) removed += 1;
    }
    return { removed, checked };
  };

  // A session is never extended, so one that has expired can go without a second look.
  const sessions = collection(SESSIONS);
  const { items: expiredSessions } = await sessions.query({ ...expired, limit: ROWS_PER_RUN });
  let deleted = expiredSessions.length ? await sessions.deleteMany(expiredSessions.map(({ id }) => id)) : 0;

  const codes = await deleteChecked(SIGN_IN_CODES, CHECKED_DELETES_PER_RUN);
  deleted += codes.removed;
  const limits = await deleteChecked(SEND_LIMITS, CHECKED_DELETES_PER_RUN - codes.checked);
  return deleted + limits.removed;
}
