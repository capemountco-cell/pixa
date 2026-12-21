import { getConfig } from "./config";
import { ensureMigrated } from "./db/client";
import { logEvent } from "./events";
import { completeJob, deferJob, enqueue, failJob, heartbeat, leaseJob, type JobRow } from "./queue";
import { getSettings } from "./settings";
import {
  advanceMovie,
  exportJob,
  JOB_ADVANCE,
  JOB_EXPORT,
  JOB_RENDER,
  markMovieFailed,
  renderShotJob,
} from "./pipeline/orchestrator";
import { db, json } from "./db/client";
import { ReplicateError } from "./replicate/client";

export interface WorkerHandle {
  stop: () => Promise<void>;
  idle: () => boolean;
}

/**
 * Persistent background worker. Leases jobs from Postgres; a crashed worker's
 * leases expire and are picked up again, and every job is idempotent.
 */
export async function startWorker(
  opts: { workerId?: string; pollMs?: number; leaseMs?: number } = {},
): Promise<WorkerHandle> {
  await ensureMigrated();
  const LEASE_MS = opts.leaseMs ?? 90_000;
  const beatEvery = Math.max(500, Math.min(20_000, LEASE_MS / 4));
  const workerId = opts.workerId ?? getConfig().workerId;
  const running = new Map<string, number>();
  const active = new Set<Promise<void>>();
  let stopped = false;

  const limits = async (): Promise<Record<string, number>> => {
    const s = await getSettings();
    return { [JOB_ADVANCE]: 2, [JOB_RENDER]: s.production.renderConcurrency, [JOB_EXPORT]: 1 };
  };

  async function execute(job: JobRow): Promise<void> {
    let lastBeat = Date.now();
    let leaseOk = true;
    const beat = setInterval(async () => {
      leaseOk = await heartbeat(job.id, workerId, LEASE_MS).catch(() => leaseOk);
      lastBeat = Date.now();
    }, beatEvery);
    const onWait = async () => {
      if (stopped) return false;
      if (Date.now() - lastBeat > beatEvery) {
        leaseOk = await heartbeat(job.id, workerId, LEASE_MS);
        lastBeat = Date.now();
      }
      return leaseOk;
    };
    try {
      let deferMs: number | undefined;
      if (job.type === JOB_ADVANCE) await advanceMovie(job.movie_id!, { onWait });
      else if (job.type === JOB_RENDER)
        deferMs = (await renderShotJob(String(job.payload["shotId"]), { onWait })).deferMs;
      else if (job.type === JOB_EXPORT)
        deferMs = (await exportJob(job.movie_id!, { onWait })).deferMs;
      if (deferMs) await deferJob(job.id, workerId, deferMs);
      else await completeJob(job.id, workerId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (stopped) return; // lease will expire and another worker resumes it
      const retryable =
        !(e instanceof ReplicateError && !e.retryable) && !/validation|invalid/i.test(msg);
      const outcome = await failJob(job, workerId, msg, { retryable });
      await logEvent(
        job.movie_id,
        job.type,
        `${job.type} ${outcome === "retry" ? "will retry" : "failed"}: ${msg}`,
        { level: outcome === "retry" ? "warn" : "error" },
      );
      if (outcome === "failed" && job.movie_id) {
        if (job.type === JOB_RENDER) {
          const sql = await db();
          await sql`update shots set status = 'failed', error = ${msg.slice(0, 2000)} where id = ${String(job.payload["shotId"])} and best_take_id is null`;
          await sql`update shots set status = 'flagged' where id = ${String(job.payload["shotId"])} and best_take_id is not null and status not in ('approved','flagged')`;
          await enqueue(JOB_ADVANCE, {
            movieId: job.movie_id,
            dedupeKey: `advance:${job.movie_id}`,
          });
        } else {
          await markMovieFailed(job.movie_id, msg);
        }
      }
    } finally {
      clearInterval(beat);
    }
  }

  let lastPresence = 0;
  const loop = (async () => {
    while (!stopped) {
      let leased = false;
      try {
        if (Date.now() - lastPresence > 10_000) {
          lastPresence = Date.now();
          const sql = await db();
          const value = {
            workerId,
            at: new Date().toISOString(),
            running: Object.fromEntries(running),
          };
          await sql`insert into settings (key, value) values (${"worker:" + workerId}, ${json(value)})
            on conflict (key) do update set value = excluded.value, updated_at = now()`;
        }
        const lim = await limits();
        for (const [type, max] of Object.entries(lim)) {
          while (!stopped && (running.get(type) ?? 0) < max) {
            const job = await leaseJob(workerId, [type], LEASE_MS);
            if (!job) break;
            leased = true;
            running.set(type, (running.get(type) ?? 0) + 1);
            const p = execute(job).finally(() => {
              running.set(type, (running.get(type) ?? 1) - 1);
              active.delete(p);
            });
            active.add(p);
          }
        }
      } catch (e) {
        console.error("[worker] loop error", e);
      }
      await new Promise((r) => setTimeout(r, leased ? 50 : (opts.pollMs ?? 1000)));
    }
  })();

  return {
    idle: () => active.size === 0,
    stop: async () => {
      stopped = true;
      await loop;
      await Promise.race([
        Promise.allSettled([...active]),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    },
  };
}
