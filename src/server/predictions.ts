import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import fs from "node:fs/promises";

import { getConfig } from "./config";
import { db, json } from "./db/client";
import { logEvent } from "./events";
import { createAssetFromFile, type AssetRow, mimeFor } from "./assets";
import { probe } from "./media/ffmpeg";
import { replicate, ReplicateError, sleep, type ReplicatePrediction } from "./replicate/client";
import {
  getPricing,
  priceUnits,
  type CostContext,
  type CostEstimate,
  type Metric,
} from "./replicate/pricing";
import { webhookUrl } from "./replicate/webhooks";
import { downloadToFile, sha256, workDir } from "./storage";

export interface PredictionRow {
  id: string;
  purpose_key: string;
  purpose: string;
  movie_id: string | null;
  shot_id: string | null;
  provider: string;
  model: string;
  model_version: string | null;
  input: Record<string, unknown>;
  input_hash: string;
  status: "reserved" | "starting" | "processing" | "succeeded" | "failed" | "canceled" | "lost";
  replicate_id: string | null;
  output: unknown;
  output_asset_ids: string[];
  error: string | null;
  metrics: Record<string, number> | null;
  estimated_cost: number;
  confirmed_cost: number | null;
  cost_basis: string | null;
  units: Record<string, number> | null;
  submitted_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export class BudgetExceededError extends Error {
  constructor(
    public committed: number,
    public requested: number,
    public budget: number,
  ) {
    super(
      `Budget limit reached: $${committed.toFixed(2)} committed + $${requested.toFixed(2)} requested exceeds the $${budget.toFixed(2)} budget`,
    );
  }
}
/**
 * The movie is paused (usually by an earlier budget refusal). Work already in flight
 * stops at its next paid request. It reuses the budget-pause handling, which keeps
 * paid takes and leaves the movie paused with its original reason.
 */
export class PausedError extends BudgetExceededError {
  constructor(reason: string, committed: number, budget: number) {
    super(committed, 0, budget);
    this.message = reason;
  }
}
export class PredictionFailedError extends Error {
  constructor(
    message: string,
    public prediction: PredictionRow,
  ) {
    super(message);
  }
}
export class CanceledError extends Error {
  constructor() {
    super("Production canceled");
  }
}

export type OutputMode = "files" | "text" | "json";

export interface RunPredictionOptions {
  purposeKey: string;
  purpose: string;
  movieId?: string | null;
  shotId?: string | null;
  universeId?: string | null;
  model: string;
  input: Record<string, unknown>;
  estimate: CostEstimate;
  costContext?: CostContext;
  outputMode: OutputMode;
  /** Asset role for downloaded files. */
  outputRole?: string;
  outputExt?: string;
  timeoutMs?: number;
  /** Called while waiting; return false to stop (lease lost). */
  onWait?: () => Promise<boolean | void>;
}

export interface PredictionResult {
  row: PredictionRow;
  text: string;
  assets: AssetRow[];
  raw: unknown;
}

function hashInput(model: string, input: unknown): string {
  return sha256(JSON.stringify({ model, input }));
}

async function getRow(purposeKey: string): Promise<PredictionRow | undefined> {
  const sql = await db();
  const [row] = await sql<
    PredictionRow[]
  >`select * from predictions where purpose_key = ${purposeKey}`;
  return row;
}

export async function movieCommittedCost(movieId: string): Promise<number> {
  const sql = await db();
  const [r] = await sql<{ total: number | null }[]>`
    select sum(case
      when status = 'succeeded' then coalesce(confirmed_cost, estimated_cost)
      when status in ('failed','canceled') then coalesce(confirmed_cost, 0)
      else estimated_cost end)::float8 as total
    from predictions where movie_id = ${movieId}`;
  return r?.total ?? 0;
}

/** Reserve a prediction slot after checking the movie budget (serialised per movie). */
async function reserve(opts: RunPredictionOptions, inputHash: string): Promise<PredictionRow> {
  const sql = await db();
  return sql.begin(async (tx) => {
    if (opts.movieId) {
      const [movie] = await tx<
        {
          params: { budgetUsd?: number };
          cancel_requested: boolean;
          status: string;
          pause_reason: string | null;
        }[]
      >`
        select params, cancel_requested, status, pause_reason from movies where id = ${opts.movieId} for update`;
      if (movie?.cancel_requested) throw new CanceledError();
      if (movie?.status === "paused") {
        throw new PausedError(
          movie.pause_reason ?? "Production is paused",
          0,
          movie.params?.budgetUsd ?? 0,
        );
      }
      const budget = movie?.params?.budgetUsd;
      if (budget !== undefined) {
        const [r] = await tx<{ total: number | null }[]>`
          select sum(case
            when status = 'succeeded' then coalesce(confirmed_cost, estimated_cost)
            when status in ('failed','canceled') then coalesce(confirmed_cost, 0)
            else estimated_cost end)::float8 as total
          from predictions where movie_id = ${opts.movieId}`;
        const committed = r?.total ?? 0;
        if (committed + opts.estimate.usd > budget + 1e-9) {
          throw new BudgetExceededError(committed, opts.estimate.usd, budget);
        }
      }
    }
    const [row] = await tx<PredictionRow[]>`
      insert into predictions (purpose_key, purpose, movie_id, shot_id, provider, model, input, input_hash, status, estimated_cost)
      values (${opts.purposeKey}, ${opts.purpose}, ${opts.movieId ?? null}, ${opts.shotId ?? null},
              ${getConfig().providerMode}, ${opts.model}, ${json(opts.input)}, ${inputHash}, 'reserved', ${opts.estimate.usd})
      on conflict (purpose_key) do nothing
      returning *`;
    if (row) return row;
    const [existing] = await tx<
      PredictionRow[]
    >`select * from predictions where purpose_key = ${opts.purposeKey}`;
    return existing!;
  });
}

/**
 * A reservation without a Replicate id means we crashed (or the network failed)
 * around submission. Look for a matching prediction on Replicate before submitting
 * again so we never pay twice for the same work.
 */
async function reconcileReserved(row: PredictionRow): Promise<ReplicatePrediction | undefined> {
  let cursor: string | undefined;
  const since = new Date(row.created_at).getTime() - 120_000;
  for (let page = 0; page < 3; page++) {
    let res: { next: string | null; results: ReplicatePrediction[] };
    try {
      res = await replicate().listPredictions(cursor);
    } catch {
      return undefined;
    }
    for (const p of res.results) {
      if (Date.parse(p.created_at) < since) return undefined;
      const sameModel = p.model === row.model.split(":")[0];
      if (sameModel && isDeepStrictEqual(p.input, row.input)) {
        return p;
      }
    }
    if (!res.next) return undefined;
    cursor = res.next;
  }
  return undefined;
}

async function markSubmitted(row: PredictionRow, p: ReplicatePrediction): Promise<PredictionRow> {
  const sql = await db();
  const [updated] = await sql<PredictionRow[]>`
    update predictions set replicate_id = ${p.id}, status = ${normalizeStatus(p.status)},
      model_version = ${p.version ?? null}, submitted_at = coalesce(submitted_at, now()), updated_at = now()
    where id = ${row.id} returning *`;
  return updated!;
}

function normalizeStatus(s: string): PredictionRow["status"] {
  if (s === "aborted") return "canceled";
  if (
    s === "starting" ||
    s === "processing" ||
    s === "succeeded" ||
    s === "failed" ||
    s === "canceled"
  )
    return s;
  return "processing";
}

async function isCanceled(movieId: string | null | undefined): Promise<boolean> {
  if (!movieId) return false;
  const sql = await db();
  const [m] = await sql<
    { cancel_requested: boolean }[]
  >`select cancel_requested from movies where id = ${movieId}`;
  return !!m?.cancel_requested;
}

function collectUrls(output: unknown): string[] {
  if (typeof output === "string") return /^(https?:|data:)/.test(output) ? [output] : [];
  if (Array.isArray(output)) return output.flatMap(collectUrls);
  if (output && typeof output === "object") {
    return Object.values(output as Record<string, unknown>).flatMap((v) =>
      typeof v === "string" && /^https?:/.test(v) ? [v] : [],
    );
  }
  return [];
}

function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output))
    return output.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("");
  if (output && typeof output === "object") {
    const o = output as Record<string, unknown>;
    if (typeof o["transcription"] === "string") return o["transcription"];
    if (typeof o["text"] === "string") return o["text"];
    return JSON.stringify(output);
  }
  return "";
}

async function persistOutputs(
  row: PredictionRow,
  opts: RunPredictionOptions,
  output: unknown,
): Promise<AssetRow[]> {
  if (opts.outputMode !== "files") return [];
  const urls = collectUrls(output);
  const dir = await workDir("downloads", row.id);
  const assets: AssetRow[] = [];
  try {
    for (const [i, url] of urls.entries()) {
      let ext = opts.outputExt ?? "";
      if (!ext) {
        try {
          ext = path.extname(new URL(url).pathname) || "";
        } catch {
          ext = "";
        }
      }
      const filename = `${opts.purpose}-${row.id.slice(0, 8)}-${i}${ext || ".bin"}`;
      const dest = path.join(dir, filename);
      await downloadToFile(url, dest, replicate().downloadHeaders(url));
      const asset = await createAssetFromFile({
        filePath: dest,
        filename,
        role: opts.outputRole ?? opts.purpose,
        movieId: opts.movieId ?? null,
        universeId: opts.universeId ?? null,
        mime: mimeFor(filename),
        meta: {
          prediction_id: row.id,
          replicate_id: row.replicate_id,
          source_url: url,
          model: row.model,
        },
      });
      assets.push(asset);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
  return assets;
}

/** Metered units after completion: provider metrics first, measured outputs second. */
async function meteredUnits(
  row: PredictionRow,
  p: ReplicatePrediction,
  assets: AssetRow[],
  text: string,
): Promise<Partial<Record<Metric, number>>> {
  const m = p.metrics ?? {};
  const units: Partial<Record<Metric, number>> = {};
  const videos = assets.filter((a) => a.kind === "video");
  const audios = assets.filter((a) => a.kind === "audio");
  const images = assets.filter((a) => a.kind === "image");
  if (m["video_output_duration_seconds"] !== undefined)
    units.video_output_duration_seconds = m["video_output_duration_seconds"];
  else if (videos.length)
    units.video_output_duration_seconds = videos.reduce((a, v) => a + (v.duration_s ?? 0), 0);
  if (m["image_output_count"] !== undefined) units.image_output_count = m["image_output_count"];
  else if (images.length) units.image_output_count = images.length;
  if (audios.length) {
    units.audio_output_count = audios.length;
    units.audio_output_duration_seconds = audios.reduce((a, v) => a + (v.duration_s ?? 0), 0);
  }
  const inTok = m["input_token_count"] ?? m["token_input_count"];
  const outTok = m["output_token_count"] ?? m["token_output_count"];
  if (inTok !== undefined) units.token_input_count = inTok;
  else units.token_input_count = Math.ceil(JSON.stringify(row.input).length / 4);
  if (outTok !== undefined) units.token_output_count = outTok;
  else if (text) units.token_output_count = Math.ceil(text.length / 4);
  const chars = ["text", "prompt"].map((k) => row.input[k]).find((v) => typeof v === "string") as
    string | undefined;
  if (chars) units.character_input_count = chars.length;
  if (m["predict_time"] !== undefined) units.predict_time_seconds = m["predict_time"];
  return units;
}

async function finalize(
  row: PredictionRow,
  opts: RunPredictionOptions,
  p: ReplicatePrediction,
): Promise<PredictionRow> {
  const sql = await db();
  const status = normalizeStatus(p.status);
  let assets: AssetRow[] = [];
  let text = "";
  if (status === "succeeded") {
    text = outputText(p.output);
    assets = await persistOutputs(row, opts, p.output);
  }
  let confirmed: number | null = null;
  let units: Partial<Record<Metric, number>> | null = null;
  if (status === "succeeded") {
    const pricing = await getPricing(row.model);
    const metered = await meteredUnits(row, p, assets, text);
    // Only price the metrics this model actually bills.
    const billed = new Set(
      (pricing.billing.current_tiers ?? []).flatMap((t) => t.prices.map((x) => x.metric)),
    );
    if (pricing.billing.time_based) billed.add("predict_time_seconds");
    units = Object.fromEntries(Object.entries(metered).filter(([k]) => billed.has(k)));
    confirmed = priceUnits(pricing, units, opts.costContext ?? {}).usd;
  }
  const [updated] = await sql<PredictionRow[]>`
    update predictions set status = ${status}, output = ${json(p.output ?? null)},
      output_asset_ids = ${assets.map((a) => a.id)}::uuid[],
      error = ${p.error ? String(typeof p.error === "string" ? p.error : JSON.stringify(p.error)).slice(0, 4000) : null},
      metrics = ${json(p.metrics ?? null)}, confirmed_cost = ${confirmed},
      cost_basis = ${confirmed !== null ? "metered units × published Replicate price" : null},
      units = ${json(units)}, completed_at = now(), updated_at = now()
    where id = ${row.id} returning *`;
  return updated!;
}

export async function loadResult(
  row: PredictionRow,
  opts: Pick<RunPredictionOptions, "outputMode">,
): Promise<PredictionResult> {
  const sql = await db();
  const assets = row.output_asset_ids.length
    ? await sql<AssetRow[]>`select * from assets where id = any(${row.output_asset_ids}::uuid[])`
    : [];
  const order = new Map(row.output_asset_ids.map((id, i) => [id, i]));
  assets.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return { row, text: outputText(row.output), assets, raw: row.output };
}

/** Provider errors that say the request itself was fine and should simply be sent again. */
export function isTransientProviderError(message: string | null | undefined): boolean {
  return /please retry|try again|\(code: PA\)|prediction interrupted|temporarily unavailable|connection reset|ClientPayloadError|payload is not completed/i.test(
    message ?? "",
  );
}

const MAX_TRANSIENT_RETRIES = 2;

/**
 * A prediction that failed with a transient provider error may be sent again, up to
 * MAX_TRANSIENT_RETRIES times. The failed row is kept under a suffixed purpose key, so its
 * cost stays on the books and the retry gets a fresh reservation.
 */
async function retireTransientFailure(row: PredictionRow): Promise<boolean> {
  if (!isTransientProviderError(row.error)) return false;
  const sql = await db();
  const [prior] = await sql<{ n: number }[]>`
    select count(*)::int n from predictions where purpose_key like ${row.purpose_key + "#retry%"}`;
  const n = prior?.n ?? 0;
  if (n >= MAX_TRANSIENT_RETRIES) return false;
  const moved = await sql`
    update predictions set purpose_key = ${`${row.purpose_key}#retry${n + 1}`}, updated_at = now()
    where id = ${row.id} and status = 'failed'`;
  return moved.count === 1;
}

const MAX_CANCELED_RETRIES = 3;

/**
 * A canceled prediction (its movie was canceled, or a shared universe asset was canceled
 * along with the movie that first asked for it) may be asked for again by a live movie.
 * The canceled row is kept under a suffixed purpose key, so any cost stays on the books,
 * and the new request gets a fresh reservation, which re-checks cancel and budget first.
 */
async function retireCanceled(row: PredictionRow): Promise<boolean> {
  const sql = await db();
  const [prior] = await sql<{ n: number }[]>`
    select count(*)::int n from predictions where purpose_key like ${row.purpose_key + "#canceled%"}`;
  const n = prior?.n ?? 0;
  if (n >= MAX_CANCELED_RETRIES) return false;
  const moved = await sql`
    update predictions set purpose_key = ${`${row.purpose_key}#canceled${n + 1}`}, updated_at = now()
    where id = ${row.id} and status = 'canceled'`;
  return moved.count === 1;
}

/**
 * Run (or resume) a provider prediction identified by purposeKey. Safe to call
 * repeatedly and after a crash: it never submits the same purpose twice.
 */
export async function runPrediction(opts: RunPredictionOptions): Promise<PredictionResult> {
  const inputHash = hashInput(opts.model, opts.input);
  let row = await getRow(opts.purposeKey);
  if (row?.status === "succeeded") {
    if (opts.outputMode === "files" && row.output_asset_ids.length === 0 && row.output) {
      // Crash between completion and download: download now (output URLs are valid for ~1h).
      const assets = await persistOutputs(row, opts, row.output);
      const sql = await db();
      [row] = await sql<
        PredictionRow[]
      >`update predictions set output_asset_ids = ${assets.map((a) => a.id)}::uuid[] where id = ${row.id} returning *`;
    }
    return loadResult(row!, opts);
  }
  if (row?.status === "failed" && (await retireTransientFailure(row))) row = undefined;
  if (row?.status === "canceled" && (await retireCanceled(row))) row = undefined;
  if (row && (row.status === "failed" || row.status === "canceled" || row.status === "lost")) {
    throw new PredictionFailedError(
      `Prediction ${opts.purposeKey} ${row.status}: ${row.error ?? ""}`,
      row,
    );
  }
  if (!row) row = await reserve(opts, inputHash);

  if (row.status === "reserved") {
    if (await isCanceled(opts.movieId)) {
      const sql = await db();
      await sql`update predictions set status = 'canceled', updated_at = now() where id = ${row.id}`;
      throw new CanceledError();
    }
    const adopted =
      row.submitted_at || Date.now() - new Date(row.created_at).getTime() > 5_000
        ? await reconcileReserved(row)
        : undefined;
    if (adopted) {
      row = await markSubmitted(row, adopted);
      await logEvent(
        opts.movieId ?? null,
        opts.purpose,
        `Recovered in-flight prediction ${adopted.id} after restart`,
        { level: "warn" },
      );
    } else {
      const sql = await db();
      // Persist the exact payload we are about to send (it may differ from a stale reservation).
      await sql`update predictions set input = ${json(opts.input)}, input_hash = ${inputHash}, submitted_at = now(), updated_at = now() where id = ${row.id}`;
      row = { ...row, input: opts.input };
      try {
        const p = await replicate().createPrediction(opts.model, opts.input, {
          webhook: webhookUrl(),
        });
        row = await markSubmitted(row, p);
      } catch (e) {
        if (e instanceof ReplicateError && !e.retryable) {
          await sql`update predictions set status = 'failed', error = ${e.message.slice(0, 4000)}, completed_at = now(), updated_at = now() where id = ${row.id}`;
          const failed = (await getRow(opts.purposeKey))!;
          throw new PredictionFailedError(e.message, failed);
        }
        // Ambiguous: the request may or may not have been accepted. Leave it reserved;
        // the next attempt reconciles against Replicate before resubmitting.
        throw e;
      }
    }
  }

  // Poll (webhooks update the row too; we read the DB first to avoid redundant API calls).
  if (!row) throw new Error("Prediction reservation missing");
  const rowId = row.id;
  const started = Date.now();
  const timeout = opts.timeoutMs ?? 45 * 60_000;
  let delay = 1500;
  for (;;) {
    const sql = await db();
    const freshRows: PredictionRow[] = await sql<
      PredictionRow[]
    >`select * from predictions where id = ${rowId}`;
    const cur: PredictionRow = freshRows[0]!;
    if (await isCanceled(opts.movieId)) {
      if (cur.replicate_id)
        await replicate()
          .cancelPrediction(cur.replicate_id)
          .catch(() => undefined);
      await sql`update predictions set status = 'canceled', updated_at = now() where id = ${rowId} and status not in ('succeeded','failed')`;
      throw new CanceledError();
    }
    const p = await replicate().getPrediction(cur.replicate_id!);
    if (
      p.status === "succeeded" ||
      p.status === "failed" ||
      p.status === "canceled" ||
      p.status === "aborted"
    ) {
      const done: PredictionRow = await finalize(cur, opts, p);
      if (done.status !== "succeeded") {
        throw new PredictionFailedError(
          `${opts.purpose} prediction ${p.id} ${done.status}: ${done.error ?? "no error message"}`,
          done,
        );
      }
      return loadResult(done, opts);
    }
    if (cur.status !== normalizeStatus(p.status)) {
      await sql`update predictions set status = ${normalizeStatus(p.status)}, updated_at = now() where id = ${rowId}`;
    }
    if (Date.now() - started > timeout) {
      await replicate()
        .cancelPrediction(cur.replicate_id!)
        .catch(() => undefined);
      throw new Error(
        `${opts.purpose} prediction ${cur.replicate_id} timed out after ${Math.round(timeout / 1000)}s`,
      );
    }
    if (opts.onWait && (await opts.onWait()) === false)
      throw new Error("Job lease lost while waiting on prediction");
    // Sleep, but wake early when a webhook touches the row.
    const seen = new Date(cur.updated_at).getTime();
    for (let waited = 0; waited < delay; waited += 1000) {
      await sleep(Math.min(1000, delay - waited));
      const [t] = await sql<
        { updated_at: Date }[]
      >`select updated_at from predictions where id = ${rowId}`;
      if (t && new Date(t.updated_at).getTime() > seen + 1) break;
    }
    delay = Math.min(10_000, Math.round(delay * 1.4));
  }
}

/**
 * Record a verified webhook. Terminal states are NOT written here: the worker that
 * owns the prediction finalizes it (downloads outputs, computes confirmed cost).
 * The webhook only bumps the row so the waiting worker re-checks immediately
 * instead of sleeping until its next poll.
 */
export async function applyWebhook(p: ReplicatePrediction): Promise<boolean> {
  const sql = await db();
  const res = await sql`
    update predictions set metrics = coalesce(${json(p.metrics ?? null)}, metrics),
      status = case when status = 'starting' and ${p.status} = 'processing' then 'processing' else status end,
      updated_at = now()
    where replicate_id = ${p.id} and status not in ('succeeded','failed','canceled','lost')`;
  return res.count > 0;
}

export { probe };

export interface DirectCallOptions {
  purposeKey: string;
  purpose: string;
  movieId?: string | null;
  shotId?: string | null;
  universeId?: string | null;
  /** Ledger provider name, e.g. "elevenlabs". */
  provider: string;
  model: string;
  /** What is sent (recorded for audit; must not contain secrets). */
  input: Record<string, unknown>;
  estimate: CostEstimate;
  costBasis: string;
  outputRole: string;
  outputExt: string;
  /** Performs the provider call and returns the output file bytes (plus asset metadata). */
  produce: () => Promise<Buffer | { bytes: Buffer; meta: Record<string, unknown> }>;
  /** Non-retryable provider errors fail the ledger row instead of leaving it open. */
  isPermanentError?: (e: unknown) => boolean;
}

/**
 * Ledger wrapper for synchronous providers that are not Replicate (ElevenLabs).
 * Same guarantees as runPrediction where the provider allows: budget, pause and
 * cancel checks before spending, one row per purpose, the result kept and reused.
 * A crash during the call itself can repeat that one call (the provider offers no
 * idempotency key); the cost of a repeated speech line is a few cents at most.
 */
export async function runDirectCall(opts: DirectCallOptions): Promise<PredictionResult> {
  const sql = await db();
  let row = await getRow(opts.purposeKey);
  if (row?.status === "succeeded") return loadResult(row, { outputMode: "files" });
  if (row?.status === "canceled" && (await retireCanceled(row))) row = undefined;
  if (row && (row.status === "failed" || row.status === "canceled" || row.status === "lost"))
    throw new PredictionFailedError(`${opts.purposeKey} ${row.status}: ${row.error ?? ""}`, row);
  if (!row)
    row = await reserve(
      {
        purposeKey: opts.purposeKey,
        purpose: opts.purpose,
        movieId: opts.movieId ?? null,
        shotId: opts.shotId ?? null,
        universeId: opts.universeId ?? null,
        model: opts.model,
        input: opts.input,
        estimate: opts.estimate,
        outputMode: "files",
      },
      hashInput(opts.model, opts.input),
    );
  if (await isCanceled(opts.movieId)) {
    await sql`update predictions set status = 'canceled', updated_at = now() where id = ${row.id}`;
    throw new CanceledError();
  }
  await sql`update predictions set provider = ${opts.provider}, status = 'processing',
    submitted_at = coalesce(submitted_at, now()), updated_at = now() where id = ${row.id}`;
  let bytes: Buffer;
  let extraMeta: Record<string, unknown> = {};
  try {
    const out = await opts.produce();
    if (Buffer.isBuffer(out)) bytes = out;
    else {
      bytes = out.bytes;
      extraMeta = out.meta;
    }
  } catch (e) {
    if (opts.isPermanentError?.(e)) {
      const msg = String((e as Error).message ?? e).slice(0, 4000);
      await sql`update predictions set status = 'failed', error = ${msg}, completed_at = now(), updated_at = now() where id = ${row.id}`;
      throw new PredictionFailedError(msg, (await getRow(opts.purposeKey))!);
    }
    throw e; // transient: the row stays open and the next attempt calls again
  }
  const dir = await workDir("direct", row.id);
  const file = path.join(dir, `${opts.purpose}${opts.outputExt}`);
  try {
    await fs.writeFile(file, bytes);
    const asset = await createAssetFromFile({
      filePath: file,
      filename: `${opts.purposeKey.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(-80)}${opts.outputExt}`,
      role: opts.outputRole,
      movieId: opts.movieId ?? null,
      universeId: opts.universeId ?? null,
      meta: { ...extraMeta, provider: opts.provider, model: opts.model },
    });
    const [done] = await sql<PredictionRow[]>`
      update predictions set status = 'succeeded', output_asset_ids = ${[asset.id]}::uuid[],
        confirmed_cost = ${opts.estimate.usd}, cost_basis = ${opts.costBasis},
        completed_at = now(), updated_at = now()
      where id = ${row.id} returning *`;
    return loadResult(done!, { outputMode: "files" });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
