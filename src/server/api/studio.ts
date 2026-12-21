import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";

import { DialogueCueSchema, ShotSchema, type Shot } from "@/domain/schemas";
import { MovieParamsSchema, STAGES, StudioSettingsSchema } from "@/domain/settings";

import { assetPath, createAssetFromFile, getAsset, getAssets, type AssetRow } from "../assets";
import { getConfig } from "../config";
import { db, json as pgJson } from "../db/client";
import { logEvent } from "../events";
import { enqueue } from "../queue";
import { estimateMovieCost } from "../pipeline/cost-estimate";
import { clearPetSheet, petSheets } from "../pipeline/pets";
import { assertUsableAssets, canSeeAsset } from "../ownership";
import {
  cancelMovie,
  createMovie,
  JOB_ADVANCE,
  JOB_EXPORT,
  JOB_RENDER,
  resumeMovie,
} from "../pipeline/orchestrator";
import {
  getMovie,
  getOrCreateDefaultUniverse,
  getShot,
  listCharacters,
  listSetElements,
  listShots,
  updateMovie,
  type MovieEdit,
  type MovieRow,
  type ShotRow,
  type TakeRow,
} from "../repo";
import { getSettings, saveSettings } from "../settings";
import { refreshPricing, getPricing } from "../replicate/pricing";
import { getModelSchema } from "../replicate/schema-registry";
import { HttpError, notFound } from "./http";
import { effectiveTtsModel } from "../ai/voices";

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

/* ───────────────────────────── uploads & media ───────────────────────────── */

export async function uploadFiles(request: Request, owner: string): Promise<AssetRow[]> {
  const len = Number(request.headers.get("content-length") ?? 0);
  if (len > MAX_UPLOAD_BYTES) throw new HttpError(413, "Upload too large (2 GB max)");
  const form = await request.formData();
  const role = String(form.get("role") ?? "reference");
  if (!/^[a-z_]{2,32}$/.test(role)) throw new HttpError(400, "Invalid role");
  const universe = await getOrCreateDefaultUniverse();
  const out: AssetRow[] = [];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pixa-upload-"));
  try {
    for (const entry of form.getAll("files")) {
      if (typeof entry === "string") continue;
      const file = entry as File;
      const safe =
        path
          .basename(file.name || "upload.bin")
          .replace(/[^\w.\- ]+/g, "_")
          .slice(0, 120) || "upload.bin";
      const p = path.join(dir, `${out.length}-${safe}`);
      await fs.writeFile(p, Buffer.from(await file.arrayBuffer()));
      out.push(
        await createAssetFromFile({
          filePath: p,
          filename: safe,
          role,
          universeId: universe.id,
          ownerId: owner,
          dedupe: true,
          ...(file.type && file.type !== "application/octet-stream"
            ? { mime: guessMime(safe, file.type) }
            : {}),
        }),
      );
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
  if (!out.length) throw new HttpError(400, "No files in upload (field name: files)");
  return out;
}

function guessMime(name: string, provided: string): string {
  // Browsers often send application/octet-stream or text/plain for .md / .json.
  if (/\.(md|markdown)$/i.test(name)) return "text/markdown";
  if (/\.json$/i.test(name)) return "application/json";
  return provided;
}

/** Stream a stored asset, honouring HTTP Range requests for video scrubbing. */
export async function serveMedia(id: string, request: Request, owner: string): Promise<Response> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const asset = await getAsset(id);
  if (!asset || !(await canSeeAsset(asset, owner))) notFound();
  const file = await assetPath(asset);
  const stat = await fs.stat(file).catch(() => undefined);
  if (!stat) notFound("File missing from storage");
  const size = stat.size;
  const url = new URL(request.url);
  const headers: Record<string, string> = {
    "content-type": asset.mime,
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=31536000, immutable",
  };
  if (url.searchParams.get("download")) {
    headers["content-disposition"] = `attachment; filename="${asset.filename.replace(/"/g, "")}"`;
  }
  const range = request.headers.get("range");
  const m = range ? /bytes=(\d*)-(\d*)/.exec(range) : null;
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    if (start >= size || start > end)
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    end = Math.min(end, size - 1);
    start = Math.max(0, start);
    const stream = Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream;
    return new Response(stream, {
      status: 206,
      headers: {
        ...headers,
        "content-range": `bytes ${start}-${end}/${size}`,
        "content-length": String(end - start + 1),
      },
    });
  }
  const stream = Readable.toWeb(createReadStream(file)) as ReadableStream;
  return new Response(stream, {
    status: 200,
    headers: { ...headers, "content-length": String(size) },
  });
}

export function publicAsset(a: AssetRow | undefined | null) {
  if (!a) return null;
  return {
    id: a.id,
    kind: a.kind,
    role: a.role,
    filename: a.filename,
    mime: a.mime,
    bytes: Number(a.bytes),
    width: a.width,
    height: a.height,
    duration: a.duration_s,
    url: `/api/media/${a.id}`,
    approved: a.approved,
    createdAt: a.created_at,
  };
}

export async function listAssets(
  opts: { kind?: string; role?: string; limit?: number },
  owner: string,
) {
  const sql = await db();
  const limit = Math.min(500, opts.limit ?? 200);
  // This device's uploads and what its movies made.
  const rows = await sql<AssetRow[]>`
    select * from assets
    where (owner_id = ${owner}
        or (owner_id is null and movie_id in (select id from movies where owner_id = ${owner})))
      and (${opts.kind ?? null}::text is null or kind = ${opts.kind ?? null})
      and (${opts.role ?? null}::text is null or role = any(${(opts.role ?? "").split(",")}::text[]))
    order by created_at desc limit ${limit}`;
  return rows.map(publicAsset);
}

/* ─────────────────────────────── movies ─────────────────────────────── */

export async function estimate(input: unknown) {
  const params = MovieParamsSchema.parse(input);
  const settings = await getSettings();
  if (params.budgetUsd === undefined) params.budgetUsd = settings.production.defaultBudgetUsd;
  const est = await estimateMovieCost(params, settings);
  return { ...est, budgetUsd: params.budgetUsd, withinBudget: est.total <= params.budgetUsd };
}

export async function startMovie(input: unknown, owner: string) {
  const params = MovieParamsSchema.parse(input);
  await assertUsableAssets(
    [
      ...params.referenceAssetIds,
      ...(params.cast ?? []).flatMap((p) => p.photoAssetIds),
      ...(params.storyboardAssetId ? [params.storyboardAssetId] : []),
    ],
    owner,
  );
  const movie = await createMovie(input, { ownerId: owner });
  return { id: movie.id };
}

async function costsFor(movieIds: string[]) {
  if (!movieIds.length)
    return new Map<
      string,
      { estimated: number; confirmed: number; committed: number; inFlight: number }
    >();
  const sql = await db();
  const rows = await sql<
    { movie_id: string; estimated: number; confirmed: number; in_flight: number }[]
  >`
    select movie_id,
      coalesce(sum(estimated_cost), 0)::float8 as estimated,
      coalesce(sum(confirmed_cost) filter (where status = 'succeeded' or confirmed_cost is not null), 0)::float8 as confirmed,
      coalesce(sum(estimated_cost) filter (where status in ('reserved','starting','processing')), 0)::float8 as in_flight
    from predictions where movie_id = any(${movieIds}::uuid[]) group by movie_id`;
  return new Map(
    rows.map((r) => [
      r.movie_id,
      {
        estimated: r.estimated,
        confirmed: r.confirmed,
        committed: r.confirmed + r.in_flight,
        inFlight: r.in_flight,
      },
    ]),
  );
}

function movieSummary(
  m: MovieRow,
  cost?: { confirmed: number; inFlight: number },
  thumb?: string | null,
) {
  return {
    id: m.id,
    title: m.title,
    mode: m.mode,
    isPetMovie: !!m.params.cast?.length,
    status: m.status,
    stage: m.stage,
    stageProgress: m.stage_progress,
    durationTarget: m.params.durationSeconds,
    quality: m.params.quality,
    genre: m.params.genre,
    budgetUsd: m.params.budgetUsd ?? null,
    estimatedCost: m.estimated_cost,
    confirmedCost: cost?.confirmed ?? 0,
    inFlightCost: cost?.inFlight ?? 0,
    pauseReason: m.pause_reason,
    error: m.error,
    finalUrl: m.final_asset_id ? `/api/media/${m.final_asset_id}` : null,
    thumbnailUrl: thumb ? `/api/media/${thumb}` : null,
    createdAt: m.created_at,
    updatedAt: m.updated_at,
    completedAt: m.completed_at,
  };
}

export async function listMovies(owner: string) {
  const sql = await db();
  const movies = await sql<
    MovieRow[]
  >`select * from movies where owner_id = ${owner} order by created_at desc limit 200`;
  const costs = await costsFor(movies.map((m) => m.id));
  const thumbs = await sql<{ movie_id: string; thumbnail_asset_id: string }[]>`
    select distinct on (movie_id) movie_id, thumbnail_asset_id from shots
    where thumbnail_asset_id is not null and movie_id = any(${movies.map((m) => m.id)}::uuid[])
    order by movie_id, order_index`;
  const tm = new Map(thumbs.map((t) => [t.movie_id, t.thumbnail_asset_id]));
  return movies.map((m) => movieSummary(m, costs.get(m.id), tm.get(m.id)));
}

export async function movieDetail(id: string) {
  const movie = await getMovie(id);
  if (!movie) notFound("Movie not found");
  const sql = await db();
  const shots = await listShots(id);
  const takes = shots.length
    ? await sql<
        TakeRow[]
      >`select * from takes where shot_id = any(${shots.map((s) => s.id)}::uuid[]) order by shot_id, attempt`
    : [];
  const events = await sql<
    { id: number; stage: string | null; level: string; message: string; created_at: string }[]
  >`
    select id, stage, level, message, created_at from events where movie_id = ${id} order by id desc limit 200`;
  const preds = await sql<
    {
      id: string;
      purpose: string;
      purpose_key: string;
      model: string;
      status: string;
      estimated_cost: number;
      confirmed_cost: number | null;
      cost_basis: string | null;
      shot_id: string | null;
      error: string | null;
      created_at: string;
      completed_at: string | null;
    }[]
  >`
    select id, purpose, purpose_key, model, status, estimated_cost, confirmed_cost, cost_basis, shot_id, error, created_at, completed_at
    from predictions where movie_id = ${id} order by created_at`;
  const cost = (await costsFor([id])).get(id);
  const finalAsset = movie.final_asset_id ? await getAsset(movie.final_asset_id) : undefined;
  const subs = (finalAsset?.meta["subtitles"] ?? {}) as Record<
    string,
    { srt?: string; vtt?: string }
  >;
  const subtitleTracks = Object.entries(subs).map(([language, t]) => ({
    language,
    srtUrl: t.srt ? `/api/media/${t.srt}` : null,
    vttUrl: t.vtt ? `/api/media/${t.vtt}` : null,
  }));
  const shotFirst = new Map(shots.map((s) => [s.id, s]));
  const timeline = (
    movie.edit.timeline ?? shots.map((s) => ({ shotId: s.id, enabled: true }))
  ).filter((t) => shotFirst.has(t.shotId));
  return {
    movie: {
      ...movieSummary(movie, cost, shots.find((s) => s.thumbnail_asset_id)?.thumbnail_asset_id),
      params: movie.params,
      screenplay: movie.screenplay,
      storyboardMeta: movie.storyboard
        ? {
            title: movie.storyboard.title,
            targetDuration: movie.storyboard.target_duration,
            music: movie.storyboard.music,
            version: movie.storyboard_version,
          }
        : null,
      edit: {
        timeline,
        audio: movie.edit.audio ?? {},
        subtitles: movie.edit.subtitles ?? null,
        colorGrade: movie.edit.colorGrade ?? null,
        burnInSubtitles:
          movie.edit.burnInSubtitles ??
          movie.params.burnInSubtitles ??
          (await getSettings()).production.burnInSubtitles,
        exportReport: movie.edit.exportReport ?? null,
        needsExport: movie.edit.needsExport ?? false,
      },
      exportVersion: movie.export_version,
      subtitleTracks,
      cancelRequested: movie.cancel_requested,
      previewApprovedAt: movie.preview_approved_at,
      contentRating: movie.params.contentRating ?? (await getSettings()).production.contentRating,
      finishEstimateUsd:
        movie.status === "awaiting_approval"
          ? (await estimateMovieCost(movie.params, await getSettings())).toFinish
          : null,
    },
    stages: STAGES,
    shots: shots.map((s) => ({
      id: s.id,
      key: s.shot_key,
      order: s.order_index,
      status: s.status,
      attempts: s.attempts,
      specVersion: s.spec_version,
      qcScore: s.qc_score,
      error: s.error,
      bestTakeId: s.best_take_id,
      thumbnailUrl: s.thumbnail_asset_id ? `/api/media/${s.thumbnail_asset_id}` : null,
      previewUrl: s.preview_asset_id ? `/api/media/${s.preview_asset_id}` : null,
      previewCurrent: !!s.preview_asset_id && s.preview_spec_version === s.spec_version,
      previewNote: s.preview_note,
      spec: s.spec,
      takes: takes
        .filter((t) => t.shot_id === s.id)
        .map((t) => ({
          id: t.id,
          attempt: t.attempt,
          specVersion: t.spec_version,
          clipUrl: t.clip_asset_id ? `/api/media/${t.clip_asset_id}` : null,
          thumbnailUrl: t.thumbnail_asset_id ? `/api/media/${t.thumbnail_asset_id}` : null,
          score: t.score,
          passed: t.passed,
          qc: t.qc,
          prompt: t.prompt,
          inputSummary: t.input_summary,
          createdAt: t.created_at,
        })),
      cost: preds
        .filter((p) => p.shot_id === s.id)
        .reduce(
          (a, p) =>
            a +
            (p.confirmed_cost ??
              (["reserved", "starting", "processing"].includes(p.status) ? p.estimated_cost : 0)),
          0,
        ),
    })),
    events,
    predictions: preds,
    costs: cost ?? { estimated: 0, confirmed: 0, committed: 0, inFlight: 0 },
  };
}

/* ────────────────────────────── editor ops ────────────────────────────── */

const ShotEditSchema = z.object({
  action: z.string().min(5).optional(),
  prompt: z.string().min(40).optional(),
  // Not ShotSchema.shape.dialogue: its .default([]) would turn an omitted field into []
  // and wipe the shot's lines on every edit that does not mention dialogue.
  dialogue: z.array(DialogueCueSchema).optional(),
  camera_movement: z.string().min(2).optional(),
  framing: z.string().min(2).optional(),
  emotion: z.string().min(2).optional(),
  lighting: z.string().min(2).optional(),
  /** Who appears in the shot (character codes from the library). */
  characters: z
    .array(z.string().regex(/^CHAR_[A-Z0-9_]+$/))
    .min(1)
    .optional(),
  note: z.string().max(1000).optional(),
  regenerate: z.boolean().default(true),
});

async function ensureEditable(movie: MovieRow) {
  if (movie.status === "canceled") throw new HttpError(409, "This production was canceled");
  if (!movie.storyboard) throw new HttpError(409, "The storyboard has not been created yet");
}

async function scheduleReexport(movie: MovieRow, delayMs = 0) {
  await updateMovie(movie.id, { edit: { ...(await getMovie(movie.id))!.edit, needsExport: true } });
  await enqueue(JOB_EXPORT, { movieId: movie.id, dedupeKey: `export:${movie.id}`, delayMs });
}

/** Edit a shot's dialogue / prompt and (by default) regenerate only that shot. */
export async function editShot(movieId: string, shotId: string, input: unknown) {
  const patch = ShotEditSchema.parse(input);
  const movie = await getMovie(movieId);
  if (!movie) notFound("Movie not found");
  await ensureEditable(movie);
  const shot = await getShot(shotId);
  if (!shot || shot.movie_id !== movieId) notFound("Shot not found");
  const { note, regenerate, ...fields } = patch;
  const spec: Shot = ShotSchema.parse({
    ...shot.spec,
    ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)),
    continuity: note
      ? [
          ...shot.spec.continuity.filter((c) => !c.startsWith("Editor note:")),
          `Editor note: ${note}`,
        ]
      : shot.spec.continuity,
  });
  // Dialogue must stay inside the clip's edit window.
  for (const d of spec.dialogue) {
    if (d.start < 0 || d.end > spec.edit_duration + 0.05 || d.end <= d.start)
      throw new HttpError(
        400,
        `Dialogue "${d.text.slice(0, 30)}" must fit inside 0–${spec.edit_duration}s`,
      );
    if (!spec.characters.includes(d.speaker))
      throw new HttpError(400, `${d.speaker} is not in this shot`);
  }
  if (patch.characters) {
    const known = new Set((await listCharacters(movie.universe_id)).map((c) => c.code));
    const unknown = patch.characters.filter((c) => !known.has(c));
    if (unknown.length) throw new HttpError(400, `Unknown characters: ${unknown.join(", ")}`);
  }
  const sql = await db();
  if (inPreview(movie)) {
    // Before approval only the preview frame is redrawn; nothing is rendered.
    await sql.begin(async (tx) => {
      await tx`update shots set spec = ${pgJson(spec)}, spec_version = spec_version + 1,
        preview_note = ${note ?? shot.preview_note}, updated_at = now() where id = ${shotId}`;
      const sb = {
        ...movie.storyboard!,
        shots: movie.storyboard!.shots.map((s) => (s.shot_id === spec.shot_id ? spec : s)),
      };
      await tx`update movies set storyboard = ${pgJson(sb)}, updated_at = now() where id = ${movieId}`;
    });
    await logEvent(movieId, "previewing", `Shot ${shot.shot_key} edited — redrawing its preview`);
    await restartPreview(movieId);
    return { ok: true };
  }
  await sql.begin(async (tx) => {
    await tx`update shots set spec = ${pgJson(spec)},
      spec_version = spec_version + ${regenerate ? 1 : 0},
      status = ${regenerate ? "pending" : shot.status}, error = null, updated_at = now()
      where id = ${shotId}`;
    const sb = {
      ...movie.storyboard!,
      shots: movie.storyboard!.shots.map((s) => (s.shot_id === spec.shot_id ? spec : s)),
    };
    await tx`update movies set storyboard = ${pgJson(sb)}, status = case when status in ('completed','failed') then 'running' else status end, updated_at = now() where id = ${movieId}`;
  });
  // Subtitles follow dialogue unless the user hand-edited them.
  const fresh = (await getMovie(movieId))!;
  if (fresh.edit.subtitles && !fresh.edit.subtitles.edited)
    await updateMovie(movieId, { edit: { ...fresh.edit, subtitles: undefined as never } });
  await logEvent(
    movieId,
    "editing",
    `Shot ${shot.shot_key} edited${regenerate ? " — regenerating this shot only" : ""}`,
  );
  if (regenerate) {
    await enqueue(JOB_RENDER, {
      movieId,
      payload: { shotId, then: "export" },
      dedupeKey: `render:${shotId}`,
    });
    await scheduleReexport(fresh, 5_000);
  }
  return { ok: true };
}

/** True while the movie waits on (or is drawing) its preview and has not been approved. */
function inPreview(movie: MovieRow): boolean {
  return (
    !movie.preview_approved_at &&
    (movie.status === "awaiting_approval" || movie.stage === "previewing")
  );
}

async function restartPreview(movieId: string) {
  const sql = await db();
  await sql`update movies set status = 'running', stage = 'previewing', updated_at = now()
    where id = ${movieId} and status in ('awaiting_approval','running')`;
  await enqueue(JOB_ADVANCE, { movieId, dedupeKey: `advance:${movieId}` });
}

/** Redraw one shot's preview frame, optionally with a director's note. */
export async function redoPreview(movieId: string, shotId: string, input: { note?: string }) {
  const movie = await getMovie(movieId);
  if (!movie) notFound("Movie not found");
  if (!inPreview(movie)) throw new HttpError(409, "This movie is past the preview stage");
  const shot = await getShot(shotId);
  if (!shot || shot.movie_id !== movieId) notFound("Shot not found");
  const note = input.note?.trim() ? input.note.trim().slice(0, 1000) : shot.preview_note;
  const sql = await db();
  await sql`update shots set preview_rev = preview_rev + 1, preview_note = ${note},
    preview_asset_id = null, updated_at = now() where id = ${shotId}`;
  await logEvent(
    movieId,
    "previewing",
    `Redrawing preview for ${shot.shot_key}${note ? ` — note: ${note}` : ""}`,
  );
  await restartPreview(movieId);
  return { ok: true };
}

/** Approve the preview: rendering (the expensive part) starts now. */
export async function approvePreview(movieId: string) {
  const movie = await getMovie(movieId);
  if (!movie) notFound("Movie not found");
  if (movie.status !== "awaiting_approval")
    throw new HttpError(409, "There is no preview waiting for approval");
  if (awaitingCast(movie)) throw new HttpError(409, "Approve your pets' character sheets first");
  const sql = await db();
  await sql`update movies set preview_approved_at = now(), status = 'running', stage = 'rendering',
    stage_progress = 0, updated_at = now() where id = ${movieId} and status = 'awaiting_approval'`;
  await logEvent(movieId, "rendering", "Preview approved — rendering the movie");
  await enqueue(JOB_ADVANCE, { movieId, dedupeKey: `advance:${movieId}` });
  return { ok: true };
}

/* ─────────────────────────────── pet movies ─────────────────────────────── */

function awaitingCast(movie: MovieRow): boolean {
  return !!movie.params.cast?.length && movie.params.castApproved === false;
}

/** Each pet in a pet movie with their photos and generated character sheet. */
export async function castDetail(movieId: string) {
  const movie = await getMovie(movieId);
  if (!movie) notFound("Movie not found");
  const cast = movie.params.cast ?? [];
  const sheets = await petSheets(movie.universe_id, cast);
  return {
    awaitingApproval: movie.status === "awaiting_approval" && awaitingCast(movie),
    approved: movie.params.castApproved !== false,
    concept: movie.params.concept ?? null,
    pets: sheets.map((s) => ({
      name: s.pet.name,
      sex: s.pet.sex,
      looks: s.pet.looks,
      personality: s.pet.personality,
      characterId: s.characterId,
      code: s.code,
      photoUrls: s.pet.photoAssetIds.map((id) => `/api/media/${id}`),
      sheet: s.views.map((v) => ({ view: v.view, url: `/api/media/${v.assetId}` })),
      correction: s.note,
    })),
  };
}

/** The owner approves every pet's look: the storyboard frames are drawn next. */
export async function approveCast(movieId: string) {
  const movie = await getMovie(movieId);
  if (!movie) notFound("Movie not found");
  if (!(movie.status === "awaiting_approval" && awaitingCast(movie)))
    throw new HttpError(409, "No character sheets are waiting for approval");
  await updateMovie(movieId, {
    params: { ...movie.params, castApproved: true },
    status: "running",
  });
  const sql = await db();
  await sql`update characters set approved = true where universe_id = ${movie.universe_id}`;
  await logEvent(movieId, "previewing", "Pets approved — drawing the storyboard frames");
  await enqueue(JOB_ADVANCE, { movieId, dedupeKey: `advance:${movieId}` });
  return { ok: true };
}

const RedrawPetSchema = z.object({ note: z.string().max(1000).default("") });

/** Draw one pet's character sheet again, with what the owner says is wrong. */
export async function redrawPet(movieId: string, characterId: string, input: unknown) {
  const { note } = RedrawPetSchema.parse(input);
  const movie = await getMovie(movieId);
  if (!movie) notFound("Movie not found");
  if (!(movie.status === "awaiting_approval" && awaitingCast(movie)))
    throw new HttpError(409, "Pets can be redrawn only while their sheets wait for approval");
  const sheets = await petSheets(movie.universe_id, movie.params.cast ?? []);
  const pet = sheets.find((s) => s.characterId === characterId);
  if (!pet) notFound("That pet is not in this movie");
  await clearPetSheet(characterId, note);
  await updateMovie(movieId, { status: "running", stage: "characters", stage_progress: 0 });
  await logEvent(
    movieId,
    "characters",
    `Redrawing ${pet.pet.name}${note.trim() ? ` — note: ${note.trim()}` : ""}`,
  );
  await enqueue(JOB_ADVANCE, { movieId, dedupeKey: `advance:${movieId}` });
  return { ok: true };
}

export async function regenerateShot(movieId: string, shotId: string, input: { note?: string }) {
  return editShot(movieId, shotId, { note: input.note, regenerate: true });
}

/** Choose a specific take as the shot's best take (editor override). */
export async function selectTake(movieId: string, shotId: string, takeId: string) {
  const sql = await db();
  const [t] = await sql<
    {
      id: string;
      clip_asset_id: string | null;
      thumbnail_asset_id: string | null;
      score: number | null;
    }[]
  >`
    select t.id, t.clip_asset_id, t.thumbnail_asset_id, t.score from takes t join shots s on s.id = t.shot_id
    where t.id = ${takeId} and s.id = ${shotId} and s.movie_id = ${movieId}`;
  if (!t?.clip_asset_id) notFound("Take not found");
  await sql`update shots set best_take_id = ${t.id}, thumbnail_asset_id = coalesce(${t.thumbnail_asset_id}, thumbnail_asset_id), qc_score = ${t.score}, status = 'approved' where id = ${shotId}`;
  const movie = (await getMovie(movieId))!;
  await logEvent(movieId, "editing", "Take selected manually");
  await scheduleReexport(movie);
  return { ok: true };
}

const TimelineSchema = z
  .array(z.object({ shotId: z.string().uuid(), enabled: z.boolean() }))
  .min(1);

export async function updateTimeline(movieId: string, input: unknown) {
  const timeline = TimelineSchema.parse((input as { timeline?: unknown })?.timeline);
  const movie = await getMovie(movieId);
  if (!movie) notFound("Movie not found");
  await ensureEditable(movie);
  const shots = await listShots(movieId);
  const ids = new Set(shots.map((s) => s.id));
  if (
    timeline.some((t) => !ids.has(t.shotId)) ||
    new Set(timeline.map((t) => t.shotId)).size !== timeline.length
  )
    throw new HttpError(400, "Timeline must reference each shot of this movie at most once");
  if (!timeline.some((t) => t.enabled))
    throw new HttpError(400, "At least one shot must stay enabled");
  const edit: MovieEdit = { ...movie.edit, timeline };
  if (edit.subtitles && !edit.subtitles.edited) delete edit.subtitles; // regenerate from the new order
  await updateMovie(movieId, { edit });
  await logEvent(movieId, "editing", "Timeline updated");
  return { ok: true };
}

const CueSchema = z.object({
  index: z.number().int(),
  start: z.number().min(0),
  end: z.number().positive(),
  speaker: z.string(),
  texts: z.record(z.string(), z.string()),
});

export async function updateSubtitles(movieId: string, input: unknown) {
  const body = z.object({ cues: z.array(CueSchema), reset: z.boolean().optional() }).parse(input);
  const movie = await getMovie(movieId);
  if (!movie) notFound("Movie not found");
  const edit: MovieEdit = { ...movie.edit };
  if (body.reset) delete edit.subtitles;
  else {
    for (const c of body.cues)
      if (c.end <= c.start) throw new HttpError(400, `Cue ${c.index} ends before it starts`);
    const sorted = [...body.cues].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++)
      if (sorted[i]!.start < sorted[i - 1]!.end - 0.01)
        throw new HttpError(400, `Cues ${sorted[i - 1]!.index} and ${sorted[i]!.index} overlap`);
    edit.subtitles = {
      cues: sorted,
      aligned: movie.edit.subtitles?.aligned ?? false,
      edited: true,
    };
  }
  await updateMovie(movieId, { edit });
  return { ok: true };
}

const AudioSchema = z.object({
  musicVolumeDb: z.number().min(-40).max(6).optional(),
  dialogueGainDb: z.number().min(-12).max(12).optional(),
  musicEnabled: z.boolean().optional(),
  sfxEnabled: z.boolean().optional(),
  colorGrade: z.string().optional(),
  burnInSubtitles: z.boolean().optional(),
});

export async function updateAudio(movieId: string, input: unknown) {
  const body = AudioSchema.parse(input);
  const movie = await getMovie(movieId);
  if (!movie) notFound("Movie not found");
  const { colorGrade, burnInSubtitles, ...audio } = body;
  const cleaned = Object.fromEntries(
    Object.entries(audio).filter(([, v]) => v !== undefined),
  ) as NonNullable<MovieEdit["audio"]>;
  const edit: MovieEdit = { ...movie.edit, audio: { ...(movie.edit.audio ?? {}), ...cleaned } };
  if (colorGrade !== undefined) edit.colorGrade = colorGrade;
  if (burnInSubtitles !== undefined) edit.burnInSubtitles = burnInSubtitles;
  await updateMovie(movieId, { edit });
  return { ok: true };
}

export async function reexport(movieId: string) {
  const movie = await getMovie(movieId);
  if (!movie) notFound("Movie not found");
  await ensureEditable(movie);
  const shots = await listShots(movieId);
  if (!shots.some((s) => s.best_take_id))
    throw new HttpError(409, "No rendered shots to export yet");
  if (
    movie.status === "running" &&
    !["completed", "editing", "exporting"].includes(movie.stage) &&
    !movie.edit.needsExport
  ) {
    throw new HttpError(
      409,
      "The production is still running; it exports automatically when rendering finishes",
    );
  }
  await updateMovie(movieId, { status: "running" });
  await logEvent(movieId, "exporting", "Re-export requested");
  await scheduleReexport(movie);
  return { ok: true };
}

export async function movieAction(movieId: string, input: Record<string, unknown>) {
  const action = String(input["action"] ?? "");
  switch (action) {
    case "cancel":
      await cancelMovie(movieId);
      return { ok: true };
    case "resume": {
      const budget =
        input["budgetUsd"] === undefined
          ? undefined
          : z.number().positive().parse(input["budgetUsd"]);
      await resumeMovie(movieId, budget ? { budgetUsd: budget } : {});
      const m = await getMovie(movieId);
      if (m && (m.stage === "completed" || m.edit.needsExport))
        await enqueue(JOB_EXPORT, { movieId, dedupeKey: `export:${movieId}` });
      return { ok: true };
    }
    case "approve_preview":
      return approvePreview(movieId);
    case "export":
      return reexport(movieId);
    case "timeline":
      return updateTimeline(movieId, input);
    case "subtitles":
      return updateSubtitles(movieId, input);
    case "audio":
      return updateAudio(movieId, input);
    case "delete": {
      const m = await getMovie(movieId);
      if (!m) notFound("Movie not found");
      if (m.status === "running" || m.status === "queued")
        throw new HttpError(409, "Cancel the production before deleting it");
      const sql = await db();
      await sql`delete from jobs where movie_id = ${movieId}`;
      await sql`delete from movies where id = ${movieId}`;
      return { ok: true };
    }
    default:
      throw new HttpError(400, `Unknown action "${action}"`);
  }
}

export async function shotAction(movieId: string, shotId: string, input: Record<string, unknown>) {
  const action = String(input["action"] ?? "edit");
  if (action === "edit") return editShot(movieId, shotId, input["patch"] ?? {});
  if (action === "regenerate")
    return regenerateShot(movieId, shotId, {
      ...(typeof input["note"] === "string" ? { note: input["note"] } : {}),
    });
  if (action === "select_take") return selectTake(movieId, shotId, String(input["takeId"] ?? ""));
  if (action === "redo_preview")
    return redoPreview(movieId, shotId, {
      ...(typeof input["note"] === "string" ? { note: input["note"] } : {}),
    });
  throw new HttpError(400, `Unknown shot action "${action}"`);
}

/* ───────────────────────── characters / locations ───────────────────────── */

async function withRefUrls<T extends { refs: Record<string, string> }>(rows: T[]) {
  const ids = [...new Set(rows.flatMap((r) => Object.values(r.refs)))];
  const assets = new Map((await getAssets(ids)).map((a) => [a.id, a]));
  return rows.map((r) => ({
    ...r,
    refUrls: Object.fromEntries(
      Object.entries(r.refs).map(([k, v]) => [k, assets.has(v) ? `/api/media/${v}` : null]),
    ),
  }));
}

export async function listLibrary(kind: "characters" | "set_elements") {
  const universe = await getOrCreateDefaultUniverse();
  if (kind === "characters") return withRefUrls(await listCharacters(universe.id));
  return withRefUrls(await listSetElements(universe.id));
}

const LibraryPatchSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  approved: z.boolean().optional(),
  profile: z.record(z.string(), z.unknown()).optional(),
  setRef: z
    .object({ view: z.string().regex(/^[a-z_0-9]{2,40}$/), assetId: z.string().uuid() })
    .optional(),
  removeRef: z.string().optional(),
});

export async function patchLibrary(
  kind: "characters" | "set_elements",
  id: string,
  input: unknown,
) {
  const body = LibraryPatchSchema.parse(input);
  const sql = await db();
  const table = kind === "characters" ? sql`characters` : sql`set_elements`;
  const [row] = await sql<
    { id: string; profile: Record<string, unknown>; refs: Record<string, string> }[]
  >`select id, profile, refs from ${table} where id = ${id}`;
  if (!row) notFound();
  const profile = {
    ...row.profile,
    ...(body.profile ?? {}),
    ...(body.name ? { name: body.name } : {}),
  };
  const refs = { ...row.refs };
  if (body.setRef) {
    const asset = await getAsset(body.setRef.assetId);
    if (!asset || asset.kind !== "image")
      throw new HttpError(400, "Reference must be an uploaded image");
    refs[body.setRef.view] = asset.id;
    await sql`update assets set approved = true where id = ${asset.id}`;
  }
  if (body.removeRef) delete refs[body.removeRef];
  await sql`update ${table} set profile = ${pgJson(profile)}, refs = ${pgJson(refs)},
    name = ${String(profile["name"] ?? "")}, approved = coalesce(${body.approved ?? null}, approved), updated_at = now() where id = ${id}`;
  return { ok: true };
}

const NewCharacterSchema = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(4000).default(""),
  referenceAssetIds: z.array(z.string().uuid()).default([]),
});

export async function createCharacter(input: unknown) {
  const body = NewCharacterSchema.parse(input);
  const universe = await getOrCreateDefaultUniverse();
  const code = `CHAR_${
    body.name
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 40) || "NEW"
  }`;
  const sql = await db();
  const profile = {
    code,
    name: body.name,
    role: "supporting",
    age_range: "adult",
    personality: "",
    facial_identity: body.description,
    body_proportions: "",
    hair: "",
    signature_details: [],
    voice: { description: "", language: "en", tts_voice_id: null },
    wardrobe: [{ id: "default", name: "Default", description: body.description }],
    source_image_indices: [],
  };
  const refs = Object.fromEntries(
    body.referenceAssetIds.map((id, i) => [i === 0 ? "front" : `source_${i}`, id]),
  );
  const [row] = await sql<{ id: string }[]>`
    insert into characters (universe_id, code, name, profile, refs) values (${universe.id}, ${code}, ${body.name}, ${pgJson(profile)}, ${pgJson(refs)})
    on conflict (universe_id, code) do nothing returning id`;
  if (!row) throw new HttpError(409, `A character with code ${code} already exists`);
  return { id: row.id, code };
}

export async function universeBible() {
  const universe = await getOrCreateDefaultUniverse();
  return {
    id: universe.id,
    name: universe.name,
    bible: universe.bible,
    analysisStatus: (universe as unknown as { analysis_status?: string }).analysis_status ?? null,
  };
}

/* ───────────────────────────── queue / usage ───────────────────────────── */

export async function queueOverview(owner: string) {
  const sql = await db();
  const jobs = await sql<
    {
      id: string;
      type: string;
      movie_id: string | null;
      title: string | null;
      status: string;
      attempts: number;
      max_attempts: number;
      run_at: string;
      locked_by: string | null;
      locked_until: string | null;
      last_error: string | null;
      payload: Record<string, unknown>;
      updated_at: string;
    }[]
  >`
    select j.id, j.type, j.movie_id, m.title, j.status, j.attempts, j.max_attempts, j.run_at, j.locked_by, j.locked_until, j.last_error, j.payload, j.updated_at
    from jobs j join movies m on m.id = j.movie_id and m.owner_id = ${owner}
    where j.status in ('queued','running') or j.updated_at > now() - interval '1 hour'
    order by (j.status = 'running') desc, (j.status = 'queued') desc, j.updated_at desc limit 200`;
  const predictions = await sql<
    {
      id: string;
      purpose: string;
      model: string;
      status: string;
      estimated_cost: number;
      movie_id: string | null;
      title: string | null;
      replicate_id: string | null;
      created_at: string;
    }[]
  >`
    select p.id, p.purpose, p.model, p.status, p.estimated_cost, p.movie_id, m.title, p.replicate_id, p.created_at
    from predictions p join movies m on m.id = p.movie_id and m.owner_id = ${owner}
    where p.status in ('reserved','starting','processing') order by p.created_at`;
  const workers = await sql<
    { key: string; value: { workerId: string; at: string; running: Record<string, number> } }[]
  >`
    select key, value from settings where key like 'worker:%' and (value->>'at')::timestamptz > now() - interval '2 minutes'`;
  return { jobs, predictions, workers: workers.map((w) => w.value) };
}

export async function usage(owner: string) {
  const sql = await db();
  const byModel = await sql<
    {
      model: string;
      purpose: string;
      n: number;
      succeeded: number;
      failed: number;
      estimated: number;
      confirmed: number;
    }[]
  >`
    select model, purpose, count(*)::int n,
      count(*) filter (where status = 'succeeded')::int succeeded,
      count(*) filter (where status in ('failed','canceled','lost'))::int failed,
      coalesce(sum(estimated_cost),0)::float8 estimated,
      coalesce(sum(confirmed_cost),0)::float8 confirmed
    from predictions where movie_id in (select id from movies where owner_id = ${owner})
    group by model, purpose order by confirmed desc`;
  const [totals] = await sql<
    { n: number; estimated: number; confirmed: number; video_seconds: number }[]
  >`
    select count(*)::int n, coalesce(sum(estimated_cost),0)::float8 estimated, coalesce(sum(confirmed_cost),0)::float8 confirmed,
      coalesce(sum((units->>'video_output_duration_seconds')::float8) filter (where status = 'succeeded'), 0)::float8 video_seconds
    from predictions where movie_id in (select id from movies where owner_id = ${owner})`;
  const movies = await sql<
    {
      id: string;
      title: string;
      status: string;
      created_at: string;
      estimated_cost: number;
      confirmed: number;
      final_duration: number | null;
      video_seconds: number;
    }[]
  >`
    select m.id, m.title, m.status, m.created_at, m.estimated_cost,
      coalesce((select sum(confirmed_cost) from predictions p where p.movie_id = m.id), 0)::float8 confirmed,
      (select duration_s from assets a where a.id = m.final_asset_id) final_duration,
      coalesce((select sum((units->>'video_output_duration_seconds')::float8) from predictions p where p.movie_id = m.id and p.status = 'succeeded'), 0)::float8 video_seconds
    from movies m where m.owner_id = ${owner} order by m.created_at desc limit 200`;
  const daily = await sql<{ day: string; confirmed: number; estimated: number }[]>`
    select to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as day, coalesce(sum(confirmed_cost),0)::float8 confirmed, coalesce(sum(estimated_cost),0)::float8 estimated
    from predictions where created_at > now() - interval '60 days'
      and movie_id in (select id from movies where owner_id = ${owner})
    group by 1 order by 1`;
  return { byModel, totals, movies, daily };
}

/* ─────────────────────────────── settings ─────────────────────────────── */

export async function status() {
  const cfg = getConfig();
  const sql = await db();
  const workers = await sql<{ value: { workerId: string; at: string } }[]>`
    select value from settings where key like 'worker:%' and (value->>'at')::timestamptz > now() - interval '60 seconds'`;
  return {
    providerMode: cfg.providerMode,
    replicateTokenConfigured: !!cfg.replicateApiToken, // boolean only — the token never leaves the server
    elevenlabsConfigured: !!process.env["ELEVENLABS_API_KEY"], // boolean only
    voiceModel: effectiveTtsModel(await getSettings()),
    webhooksEnabled: !!cfg.publicBaseUrl,
    publicBaseUrl: cfg.publicBaseUrl ?? null,
    workersOnline: workers.length,
    dataDir: cfg.providerMode === "mock" ? cfg.dataDir : undefined,
  };
}

export async function readSettings() {
  return { settings: await getSettings(), status: await status() };
}

export async function writeSettings(input: unknown) {
  const s = await saveSettings(input);
  StudioSettingsSchema.parse(s);
  return { settings: s };
}

export async function refreshModels() {
  const settings = await getSettings();
  const models = [
    ...new Set(
      Object.values(settings.models).filter(
        (m): m is string => typeof m === "string" && m.includes("/"),
      ),
    ),
  ];
  const results: { model: string; schema: string; pricing: string; error?: string }[] = [];
  for (const model of models) {
    const r: { model: string; schema: string; pricing: string; error?: string } = {
      model,
      schema: "-",
      pricing: "-",
    };
    try {
      const s = await getModelSchema(model, { forceRefresh: true });
      r.schema = `${s.source} (${s.fetchedAt})`;
    } catch (e) {
      r.error = e instanceof Error ? e.message : String(e);
    }
    try {
      const p =
        getConfig().providerMode === "replicate"
          ? await refreshPricing(model)
          : await getPricing(model);
      r.pricing = `${p.source} (${p.retrievedAt})`;
    } catch (e) {
      r.error = [r.error, e instanceof Error ? e.message : String(e)].filter(Boolean).join("; ");
    }
    results.push(r);
  }
  return { results };
}

export async function modelInfo(model: string) {
  const schema = await getModelSchema(model);
  const pricing = await getPricing(model);
  return {
    model,
    schemaSource: schema.source,
    retrievedAt: schema.fetchedAt,
    input: schema.input,
    pricing,
  };
}

export type { ShotRow };
