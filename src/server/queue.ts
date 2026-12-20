import { db, json } from "./db/client";

export interface JobRow {
  id: string;
  type: string;
  movie_id: string | null;
  payload: Record<string, unknown>;
  dedupe_key: string | null;
  status: "queued" | "running" | "succeeded" | "failed" | "canceled";
  priority: number;
  run_at: string;
  attempts: number;
  max_attempts: number;
  locked_by: string | null;
  locked_until: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface EnqueueOptions {
  movieId?: string | null;
  payload?: Record<string, unknown>;
  /**
   * Jobs with the same dedupe key are coalesced: a queued job is re-armed, a
   * finished one is reset to queued, and a running one is flagged to run once
   * more after the current attempt (so no trigger is ever lost).
   */
  dedupeKey?: string;
  delayMs?: number;
  priority?: number;
  maxAttempts?: number;
}

export async function enqueue(type: string, opts: EnqueueOptions = {}): Promise<string> {
  const sql = await db();
  const runAt = new Date(Date.now() + (opts.delayMs ?? 0));
  if (opts.dedupeKey) {
    const [row] = await sql<{ id: string }[]>`
      insert into jobs (type, movie_id, payload, dedupe_key, run_at, priority, max_attempts)
      values (${type}, ${opts.movieId ?? null}, ${json(opts.payload ?? {})}, ${opts.dedupeKey}, ${runAt}, ${opts.priority ?? 0}, ${opts.maxAttempts ?? 5})
      on conflict (dedupe_key) do update set
        payload = excluded.payload,
        run_at = case when jobs.status = 'running' then jobs.run_at else least(jobs.run_at, excluded.run_at) end,
        rerun_requested = jobs.status = 'running' or jobs.rerun_requested,
        rerun_at = case when jobs.status = 'running' then least(coalesce(jobs.rerun_at, excluded.run_at), excluded.run_at) else jobs.rerun_at end,
        status = case when jobs.status in ('succeeded','failed','canceled') then 'queued' else jobs.status end,
        attempts = case when jobs.status in ('succeeded','failed','canceled') then 0 else jobs.attempts end,
        last_error = case when jobs.status in ('succeeded','failed','canceled') then null else jobs.last_error end,
        updated_at = now()
      returning id`;
    return row!.id;
  }
  const [row] = await sql<{ id: string }[]>`
    insert into jobs (type, movie_id, payload, run_at, priority, max_attempts)
    values (${type}, ${opts.movieId ?? null}, ${json(opts.payload ?? {})}, ${runAt}, ${opts.priority ?? 0}, ${opts.maxAttempts ?? 5})
    returning id`;
  return row!.id;
}

/**
 * Atomically lease the next runnable job. Jobs whose lease expired (crashed worker)
 * are picked up again — this is what makes the pipeline restart-safe.
 */
export async function leaseJob(
  workerId: string,
  types: string[],
  leaseMs: number,
): Promise<JobRow | undefined> {
  const sql = await db();
  const until = new Date(Date.now() + leaseMs);
  const [row] = await sql<JobRow[]>`
    update jobs set status = 'running', locked_by = ${workerId}, locked_until = ${until},
      attempts = attempts + 1, updated_at = now()
    where id = (
      select id from jobs
      where type = any(${types}::text[])
        and ((status = 'queued' and run_at <= now())
          or (status = 'running' and locked_until < now()))
      order by priority desc, run_at asc
      for update skip locked
      limit 1
    )
    returning *`;
  return row;
}

export async function heartbeat(
  jobId: string,
  workerId: string,
  leaseMs: number,
): Promise<boolean> {
  const sql = await db();
  const res = await sql`
    update jobs set locked_until = ${new Date(Date.now() + leaseMs)}, updated_at = now()
    where id = ${jobId} and locked_by = ${workerId} and status = 'running'`;
  return res.count > 0;
}

export async function completeJob(
  jobId: string,
  workerId: string,
  result?: unknown,
): Promise<void> {
  const sql = await db();
  await sql`
    update jobs set
      status = case when rerun_requested then 'queued' else 'succeeded' end,
      run_at = case when rerun_requested then coalesce(rerun_at, now()) else run_at end,
      attempts = case when rerun_requested then 0 else attempts end,
      rerun_requested = false, rerun_at = null,
      locked_by = null, locked_until = null,
      result = ${json(result ?? null)}, updated_at = now()
    where id = ${jobId} and locked_by = ${workerId}`;
}

/** Re-schedule a running job (e.g. waiting on an external prediction) without counting a failure. */
export async function deferJob(jobId: string, workerId: string, delayMs: number): Promise<void> {
  const sql = await db();
  await sql`
    update jobs set status = 'queued', locked_by = null, locked_until = null,
      attempts = greatest(attempts - 1, 0),
      run_at = case when rerun_requested then least(${new Date(Date.now() + delayMs)}, coalesce(rerun_at, now())) else ${new Date(Date.now() + delayMs)} end,
      rerun_requested = false, rerun_at = null, updated_at = now()
    where id = ${jobId} and locked_by = ${workerId}`;
}

export async function failJob(
  job: JobRow,
  workerId: string,
  error: string,
  opts: { retryable: boolean },
): Promise<"retry" | "failed"> {
  const sql = await db();
  const canRetry = opts.retryable && job.attempts < job.max_attempts;
  const backoff = Math.min(5 * 60_000, 2_000 * 2 ** Math.max(0, job.attempts - 1));
  await sql`
    update jobs set status = ${canRetry ? "queued" : "failed"}, locked_by = null, locked_until = null,
      last_error = ${error.slice(0, 4000)}, run_at = ${new Date(Date.now() + backoff)},
      rerun_requested = false, rerun_at = null, updated_at = now()
    where id = ${job.id} and locked_by = ${workerId}`;
  return canRetry ? "retry" : "failed";
}

export async function cancelMovieJobs(movieId: string): Promise<void> {
  const sql = await db();
  await sql`update jobs set status = 'canceled', updated_at = now()
            where movie_id = ${movieId} and status = 'queued'`;
}
