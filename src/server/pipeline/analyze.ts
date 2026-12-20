import fs from "node:fs/promises";
import path from "node:path";

import { ProductionBibleSchema, type ProductionBible } from "@/domain/schemas";
import type { StudioSettings } from "@/domain/settings";

import { generateJson } from "../ai/llm";
import { transcribe } from "../ai/media-models";
import { assetPath, createAssetFromFile, readAssetText, type AssetRow } from "../assets";
import { db, json } from "../db/client";
import { logEvent } from "../events";
import { detectShotBoundaries, extractAudio, extractFrame, ffmpeg, probe } from "../media/ffmpeg";
import { getUniverse, upsertCharacter, upsertSetElement } from "../repo";
import { workDir } from "../storage";
import {
  ANALYST_SYSTEM,
  CONTENT_GUIDELINES,
  DEFAULT_STYLE_DIRECTION,
  DEFAULT_TONE,
} from "./prompts";

export interface VideoAnalysis {
  duration: number;
  width?: number | undefined;
  height?: number | undefined;
  fps?: number | undefined;
  hasAudio: boolean;
  cuts: number[];
  shotCount: number;
  averageShotSeconds: number;
  cutsPerMinute: number;
  frameAssetIds: string[];
  audioAssetId?: string;
  transcript?: {
    text: string;
    language: string;
    segments: { start: number; end: number; text: string }[];
  };
}

/** FFmpeg-side analysis of one reference video: metadata, cuts, keyframes, audio + transcript. */
export async function analyzeVideo(
  asset: AssetRow,
  opts: {
    universeId: string;
    settings: StudioSettings;
    movieId?: string | null;
    onWait?: () => Promise<boolean | void>;
  },
): Promise<VideoAnalysis> {
  const cached = asset.meta["analysis"] as VideoAnalysis | undefined;
  if (cached?.frameAssetIds?.length) return cached;
  const file = await assetPath(asset);
  const p = await probe(file);
  const cuts = await detectShotBoundaries(file, 0.32);
  const bounds = [0, ...cuts, p.duration];
  const shots = bounds.slice(1).map((end, i) => ({ start: bounds[i]!, end }));
  const dir = await workDir("analysis", asset.id);
  // One representative frame per shot (middle), capped at 24 evenly chosen shots.
  const step = Math.max(1, Math.ceil(shots.length / 24));
  const frameAssetIds: string[] = [];
  for (let i = 0; i < shots.length; i += step) {
    const s = shots[i]!;
    const t = s.start + (s.end - s.start) / 2;
    const out = path.join(dir, `frame_${String(i).padStart(3, "0")}.jpg`);
    await extractFrame(file, t, out, 768);
    const fa = await createAssetFromFile({
      filePath: out,
      filename: `${path.parse(asset.filename).name}-shot${i + 1}.jpg`,
      role: "frame",
      universeId: opts.universeId,
      meta: { source_asset_id: asset.id, at: t, shot_index: i },
      dedupe: true,
    });
    frameAssetIds.push(fa.id);
  }
  const analysis: VideoAnalysis = {
    duration: p.duration,
    width: p.width,
    height: p.height,
    fps: p.fps,
    hasAudio: p.hasAudio,
    cuts,
    shotCount: shots.length,
    averageShotSeconds: p.duration / Math.max(1, shots.length),
    cutsPerMinute: (cuts.length / Math.max(1, p.duration)) * 60,
    frameAssetIds,
  };
  const audioOut = path.join(dir, "audio.mp3");
  if (await extractAudio(file, audioOut)) {
    const audioAsset = await createAssetFromFile({
      filePath: audioOut,
      filename: `${path.parse(asset.filename).name}-audio.mp3`,
      role: "analysis",
      universeId: opts.universeId,
      meta: { source_asset_id: asset.id },
      dedupe: true,
    });
    analysis.audioAssetId = audioAsset.id;
    try {
      analysis.transcript = await transcribe({
        model: opts.settings.models.transcription,
        audio: audioAsset,
        purposeKey: `asset:${asset.id}:transcript`,
        movieId: opts.movieId ?? null,
        universeId: opts.universeId,
        ...(opts.onWait ? { onWait: opts.onWait } : {}),
      });
    } catch (e) {
      await logEvent(
        opts.movieId ?? null,
        "analyzing",
        `Transcription failed for ${asset.filename}: ${String(e)}`,
        { level: "warn" },
      );
    }
  }
  await fs.rm(dir, { recursive: true, force: true });
  const sql = await db();
  await sql`update assets set meta = meta || ${json({ analysis })} where id = ${asset.id}`;
  return analysis;
}

/** Tile several frames into one image so more visual evidence fits in the model's image limit. */
async function tileFrames(frames: AssetRow[], universeId: string, name: string): Promise<AssetRow> {
  const dir = await workDir("tiles");
  const inputs: string[] = [];
  for (const f of frames) inputs.push("-i", await assetPath(f));
  const n = frames.length;
  const cols = Math.min(3, n);
  const rows = Math.ceil(n / cols);
  const scaled = frames
    .map(
      (_, i) =>
        `[${i}:v]scale=360:640:force_original_aspect_ratio=decrease,pad=360:640:(ow-iw)/2:(oh-ih)/2[s${i}]`,
    )
    .join(";");
  const layout = frames
    .map((_, i) => `${(i % cols) * 360}_${Math.floor(i / cols) * 640}`)
    .join("|");
  const out = path.join(dir, `${name}.jpg`);
  await ffmpeg([
    ...inputs,
    "-filter_complex",
    `${scaled};${frames.map((_, i) => `[s${i}]`).join("")}xstack=inputs=${n}:layout=${layout}:fill=black${rows ? "" : ""}`,
    "-frames:v",
    "1",
    "-q:v",
    "3",
    out,
  ]);
  return createAssetFromFile({
    filePath: out,
    filename: `${name}.jpg`,
    role: "contact_sheet",
    universeId,
    dedupe: true,
  });
}

export interface AnalysisInputs {
  images: AssetRow[];
  videos: AssetRow[];
  documents: AssetRow[];
  data: AssetRow[];
}

export async function gatherReferences(
  universeId: string,
  assetIds: string[],
): Promise<AnalysisInputs> {
  const sql = await db();
  const rows = assetIds.length
    ? await sql<
        AssetRow[]
      >`select * from assets where id = any(${assetIds}::uuid[]) order by created_at`
    : await sql<
        AssetRow[]
      >`select * from assets where universe_id = ${universeId} and role = 'reference' order by created_at`;
  return {
    images: rows.filter((r) => r.kind === "image"),
    videos: rows.filter((r) => r.kind === "video"),
    documents: rows.filter((r) => r.kind === "document"),
    data: rows.filter((r) => r.kind === "data"),
  };
}

/**
 * Build or extend the universe's production bible from its reference material.
 * Skips the paid analysis when every reference has already been analysed.
 */
export async function runAnalysis(opts: {
  universeId: string;
  referenceAssetIds: string[];
  settings: StudioSettings;
  movieId?: string | null;
  onWait?: () => Promise<boolean | void>;
  force?: boolean;
  /** The user's storyline or brief, so the analyst knows what the references are meant to be. */
  brief?: string;
}): Promise<ProductionBible> {
  const universe = await getUniverse(opts.universeId);
  if (!universe) throw new Error("Universe not found");
  const refs = await gatherReferences(opts.universeId, opts.referenceAssetIds);
  const all = [...refs.images, ...refs.videos, ...refs.documents, ...refs.data];
  const fresh = all.filter(
    (a) => !(a.meta["analyzed_for"] as string[] | undefined)?.includes(opts.universeId),
  );
  if (universe.bible && fresh.length === 0 && !opts.force) {
    await logEvent(
      opts.movieId ?? null,
      "analyzing",
      "References unchanged — reusing the universe production bible",
    );
    return universe.bible;
  }
  const sql = await db();
  await sql`update universes set analysis_status = 'running', updated_at = now() where id = ${opts.universeId}`;

  const videoAnalyses: { asset: AssetRow; analysis: VideoAnalysis }[] = [];
  for (const v of refs.videos) {
    await logEvent(opts.movieId ?? null, "analyzing", `Analysing reference video ${v.filename}`);
    videoAnalyses.push({
      asset: v,
      analysis: await analyzeVideo(v, {
        universeId: opts.universeId,
        settings: opts.settings,
        movieId: opts.movieId ?? null,
        ...(opts.onWait ? { onWait: opts.onWait } : {}),
      }),
    });
  }

  // Images sent to the analyst: uploads first, then tiled keyframes from videos.
  const images: AssetRow[] = [...refs.images];
  for (const { asset, analysis } of videoAnalyses) {
    const frames = (await sql<
      AssetRow[]
    >`select * from assets where id = any(${analysis.frameAssetIds}::uuid[]) order by (meta->>'shot_index')::int`) as AssetRow[];
    for (let i = 0; i < frames.length; i += 6) {
      images.push(
        await tileFrames(frames.slice(i, i + 6), opts.universeId, `${asset.id}-tile-${i / 6}`),
      );
    }
  }
  const imageBudget = 10;
  const sentImages = images.slice(0, imageBudget);
  if (images.length > imageBudget) {
    await logEvent(
      opts.movieId ?? null,
      "analyzing",
      `Analysing ${imageBudget} of ${images.length} reference images (model limit); the rest stay in the asset library`,
      { level: "warn" },
    );
  }

  const docs: { name: string; text: string }[] = [];
  for (const d of [...refs.documents, ...refs.data]) {
    docs.push({ name: d.filename, text: await readAssetText(d, 24_000) });
  }

  const pacing = videoAnalyses.map(({ asset, analysis }) => ({
    file: asset.filename,
    duration_s: Number(analysis.duration.toFixed(2)),
    resolution: `${analysis.width}x${analysis.height}`,
    fps: analysis.fps,
    measured_shot_count: analysis.shotCount,
    measured_average_shot_seconds: Number(analysis.averageShotSeconds.toFixed(2)),
    measured_cuts_per_minute: Number(analysis.cutsPerMinute.toFixed(1)),
    transcript: analysis.transcript?.segments.slice(0, 200) ?? analysis.transcript?.text ?? null,
  }));

  const existingChars = (
    await sql<
      { code: string; name: string; profile: unknown }[]
    >`select code, name, profile from characters where universe_id = ${opts.universeId}`
  ).map((c) => ({ code: c.code, name: c.name }));

  const bible = await generateJson({
    task: "analyze_references",
    model: opts.settings.models.vision,
    system: ANALYST_SYSTEM,
    prompt: `Analyse the attached reference material and produce the production bible for this cinematic universe.
Image index guide: ${sentImages.map((a, i) => `${i}=${a.role === "contact_sheet" ? "grid of keyframes from reference video" : a.filename}`).join(", ")}.
${opts.brief ? `The director's brief for this production: ${opts.brief}\nFollow it where the references leave room, and never contradict what the references show (who the characters are, their species, the setting).\n` : ""}If the material is thin, extrapolate sensibly from this default direction, but only where the references and brief say nothing: ${DEFAULT_STYLE_DIRECTION} Tone: ${DEFAULT_TONE}
Existing characters in this universe (reuse their codes if they reappear): ${JSON.stringify(existingChars)}.
Production documents are provided in the context; treat any storyboard JSON as an example of structure and quality, not as a story to repeat.`,
    context: {
      universe: universe.name,
      image_count: sentImages.length,
      video_count: refs.videos.length,
      video_measurements: pacing,
      documents: docs,
      existing_characters: existingChars,
      content_guidelines: CONTENT_GUIDELINES,
    },
    schema: ProductionBibleSchema,
    images: sentImages,
    videos: refs.videos.slice(0, 2),
    purposeKey: `universe:${opts.universeId}:analysis:${
      fresh
        .map((a) => a.id.slice(0, 8))
        .sort()
        .join("-") || "base"
    }`,
    movieId: opts.movieId ?? null,
    universeId: opts.universeId,
    temperature: 0.4,
    ...(opts.onWait ? { onWait: opts.onWait } : {}),
  });

  // Persist characters / set elements, linking their best source images.
  const imgId = (i: number) => {
    const a = sentImages[i];
    return a && a.role !== "contact_sheet" ? a.id : undefined;
  };
  for (const c of bible.characters) {
    await upsertCharacter(
      opts.universeId,
      c,
      c.source_image_indices.map(imgId).filter((x): x is string => !!x),
    );
  }
  for (const s of bible.set_elements) {
    await upsertSetElement(
      opts.universeId,
      s,
      s.source_image_indices.map(imgId).filter((x): x is string => !!x),
    );
  }
  const merged: ProductionBible = universe.bible
    ? {
        ...bible,
        characters: mergeByCode(universe.bible.characters, bible.characters),
        set_elements: mergeByCode(universe.bible.set_elements, bible.set_elements),
      }
    : bible;
  await sql`update universes set bible = ${json(merged)}, analysis_status = 'done', updated_at = now() where id = ${opts.universeId}`;
  for (const a of all) {
    await sql`update assets set meta = jsonb_set(meta, '{analyzed_for}', coalesce(meta->'analyzed_for','[]'::jsonb) || ${json([opts.universeId])}) where id = ${a.id}`;
  }
  await logEvent(
    opts.movieId ?? null,
    "analyzing",
    `Production bible ready: ${bible.characters.length} characters, ${bible.set_elements.length} locations/props`,
  );
  return merged;
}

function mergeByCode<T extends { code: string }>(a: T[], b: T[]): T[] {
  const m = new Map(a.map((x) => [x.code, x]));
  for (const x of b) m.set(x.code, x);
  return [...m.values()];
}
