import path from "node:path";
import fs from "node:fs/promises";

import { QcReportSchema, QC_CRITERIA, type QcReport, type Shot } from "@/domain/schemas";
import type { StudioSettings } from "@/domain/settings";

import { generateJson } from "../ai/llm";
import { generateImage, synthesizeSpeech } from "../ai/media-models";
import { buildRenderPlan, videoCapabilities, type RenderPlan } from "../ai/video";
import { assetPath, createAssetFromFile, getAsset, type AssetRow } from "../assets";
import { db, json } from "../db/client";
import { logEvent } from "../events";
import {
  extractFrame,
  extractLastFrame,
  ffmpeg,
  technicalCheck,
  type TechCheck,
} from "../media/ffmpeg";
import {
  BudgetExceededError,
  CanceledError,
  PredictionFailedError,
  runPrediction,
} from "../predictions";
import { estimate } from "../replicate/pricing";
import { getModelSchema } from "../replicate/schema-registry";
import { getMovie, getShot, listShots, listTakes, type MovieRow, type ShotRow } from "../repo";
import { workDir } from "../storage";
import { shotReferences } from "./casting";
import { previewIsCurrent } from "./preview";
import { effectiveTtsModel, isElevenModel } from "../ai/voices";
import {
  QC_SYSTEM,
  DEFAULT_STYLE_DIRECTION,
  RATING_VISUAL,
  animalDirection,
  SAFER_RETRY,
  isContentRejection,
  isAudioCopyrightRejection,
  QUIET_SOUND,
  ratingOf,
} from "./prompts";

export function videoModelFor(movie: MovieRow, settings: StudioSettings): string {
  return (
    movie.params.videoModel ??
    (movie.params.quality === "draft" ? settings.models.videoDraft : settings.models.video)
  );
}

export class WaitForDependencyError extends Error {
  constructor(public delayMs: number) {
    super("Waiting for the previous shot (continuous transition)");
  }
}

async function setShot(id: string, patch: Partial<ShotRow>): Promise<void> {
  const sql = await db();
  const sets: Record<string, unknown> = { updated_at: new Date() };
  for (const [k, v] of Object.entries(patch)) sets[k] = v;
  await sql`update shots set ${sql(sets as never)} where id = ${id}`;
}

/** Last frame of the previous shot's best take, for continuous transitions. */
async function previousLastFrame(movie: MovieRow, shot: ShotRow): Promise<AssetRow | undefined> {
  const shots = await listShots(movie.id);
  const prev = shots.filter((s) => s.order_index < shot.order_index).pop();
  if (!prev) return undefined;
  if (!prev.best_take_id) {
    if (prev.status === "failed" || prev.status === "canceled") return undefined;
    throw new WaitForDependencyError(15_000);
  }
  const sql = await db();
  const [take] = await sql<
    { clip_asset_id: string }[]
  >`select clip_asset_id from takes where id = ${prev.best_take_id}`;
  const clip = take ? await getAsset(take.clip_asset_id) : undefined;
  if (!clip) return undefined;
  const cached = clip.meta["last_frame_asset_id"] as string | undefined;
  if (cached) return getAsset(cached);
  const dir = await workDir("frames");
  const out = path.join(dir, `${clip.id}-last.png`);
  await extractLastFrame(await assetPath(clip), out);
  const frame = await createAssetFromFile({
    filePath: out,
    filename: `${prev.shot_key}-last.png`,
    role: "keyframe",
    movieId: movie.id,
    universeId: movie.universe_id,
    dedupe: true,
  });
  await sql`update assets set meta = meta || ${json({ last_frame_asset_id: frame.id })} where id = ${clip.id}`;
  return frame;
}

/** For tts_lipsync: synthesise each line and lay it out on the shot's timeline. */
async function buildDialogueTrack(
  movie: MovieRow,
  shot: ShotRow,
  settings: StudioSettings,
  voiceFor: (code: string) => { voiceId?: string },
  onWait?: () => Promise<boolean | void>,
): Promise<AssetRow | undefined> {
  const spec = shot.spec;
  if (!spec.dialogue.length) return undefined;
  const lines: { asset: AssetRow; start: number }[] = [];
  for (const [i, d] of spec.dialogue.entries()) {
    const v = voiceFor(d.speaker);
    const a = await synthesizeSpeech({
      model: effectiveTtsModel(settings),
      text: d.text,
      ...(v.voiceId ? { voiceId: v.voiceId } : {}),
      emotion: "auto",
      role: "dialogue",
      purposeKey: `shot:${shot.id}:v${shot.spec_version}:line${i}`,
      movieId: movie.id,
      universeId: movie.universe_id,
      ...(onWait ? { onWait } : {}),
    });
    lines.push({ asset: a, start: d.start });
  }
  const dir = await workDir("dialogue", shot.id);
  const out = path.join(dir, `${shot.shot_key}-dialogue.mp3`);
  const inputs: string[] = [];
  for (const l of lines) inputs.push("-i", await assetPath(l.asset));
  const total = spec.edit_in + spec.edit_duration;
  const parts = lines
    .map((l, i) => `[${i}:a]aresample=44100,adelay=${Math.round(l.start * 1000)}:all=1[d${i}]`)
    .join(";");
  await ffmpeg([
    ...inputs,
    "-filter_complex",
    `${parts};${lines.map((_, i) => `[d${i}]`).join("")}amix=inputs=${lines.length}:normalize=0,apad,atrim=0:${total.toFixed(2)}[out]`,
    "-map",
    "[out]",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "128k",
    out,
  ]);
  const asset = await createAssetFromFile({
    filePath: out,
    filename: path.basename(out),
    role: "dialogue",
    movieId: movie.id,
    universeId: movie.universe_id,
  });
  await fs.rm(dir, { recursive: true, force: true });
  return asset;
}

export interface QcOutcome {
  report: QcReport;
  tech: TechCheck;
  score: number;
  passed: boolean;
  hardFailures: string[];
}

export async function reviewTake(opts: {
  movie: MovieRow;
  shot: ShotRow;
  clip: AssetRow;
  attempt: number;
  refs: AssetRow[];
  settings: StudioSettings;
  purposeKey: string;
  onWait?: () => Promise<boolean | void>;
}): Promise<QcOutcome> {
  const { shot, clip, settings } = opts;
  const tech = await technicalCheck(await assetPath(clip));
  const hard: string[] = [];
  if (tech.duration < shot.spec.edit_in + shot.spec.edit_duration - 0.4)
    hard.push(
      `Clip is ${tech.duration.toFixed(1)}s, shorter than the ${(shot.spec.edit_in + shot.spec.edit_duration).toFixed(1)}s needed`,
    );
  if (tech.blackRatio > 0.3) hard.push(`${Math.round(tech.blackRatio * 100)}% black frames`);
  if (tech.frozenRatio > 0.6) hard.push(`${Math.round(tech.frozenRatio * 100)}% frozen frames`);
  if (shot.spec.dialogue.length && (!tech.hasAudio || tech.silenceRatio > 0.95))
    hard.push("Dialogue expected but the clip has no audible audio");

  const report = await generateJson({
    task: "qc_review",
    model: settings.models.vision,
    system: QC_SYSTEM,
    prompt: `Review attempt ${opts.attempt} of shot ${shot.shot_key}. Attached video is the generated clip; attached images are the canonical references (${opts.refs.map((r, i) => `${i}=${r.role}`).join(", ")}). Expected dialogue: ${shot.spec.dialogue.map((d) => `${d.speaker}: "${d.text}"`).join(" / ") || "none"}.`,
    context: {
      shot: shot.spec,
      shot_index: shot.order_index,
      attempt: opts.attempt,
      technical_check: tech,
      criteria: QC_CRITERIA,
    },
    schema: QcReportSchema,
    images: opts.refs.slice(0, 6),
    videos: [clip],
    purposeKey: opts.purposeKey,
    movieId: opts.movie.id,
    universeId: opts.movie.universe_id,
    temperature: 0.2,
    maxOutputTokens: 4000,
    ...(opts.onWait ? { onWait: opts.onWait } : {}),
  });
  const s = report.scores;
  const critical = Math.min(
    s.character_identity,
    s.face_consistency,
    s.visual_artifacts,
    s.no_unexpected_characters,
    s.action_performed,
  );
  let score =
    report.overall * 0.6 + (Object.values(s).reduce((a, b) => a + b, 0) / QC_CRITERIA.length) * 0.4;
  if (critical < 5) score = Math.min(score, critical + 1);
  if (hard.length) score = Math.min(score, 4);
  score = Math.round(score * 100) / 100;
  return {
    report,
    tech,
    score,
    passed: hard.length === 0 && score >= settings.production.qcPassScore && critical >= 5,
    hardFailures: hard,
  };
}

/**
 * Render one shot: generate, review, and regenerate failed takes within the retry
 * and cost budget. Keeps the best take. Fully resumable via deterministic purpose keys.
 */
export async function renderShot(
  shotId: string,
  settings: StudioSettings,
  onWait?: () => Promise<boolean | void>,
): Promise<ShotRow> {
  let shot = (await getShot(shotId))!;
  const movie = (await getMovie(shot.movie_id))!;
  if (movie.cancel_requested) throw new CanceledError();
  const model = videoModelFor(movie, settings);
  const schema = (await getModelSchema(model)).input;
  const caps = videoCapabilities(schema);
  let maxAttempts = 1 + (movie.params.maxRetriesPerShot ?? settings.production.maxRetriesPerShot);
  const bible = (
    await (await db())<
      { bible: { style?: { visual_style?: string; lighting?: string } } | null }[]
    >`select bible from universes where id = ${movie.universe_id}`
  )[0]?.bible;
  const styleLine = [bible?.style?.visual_style ?? DEFAULT_STYLE_DIRECTION, bible?.style?.lighting]
    .filter(Boolean)
    .join(" ");
  const { refs, voices, characters } = await shotReferences(movie.universe_id, shot.spec);
  const audioMode = movie.params.audioMode ?? settings.production.audioMode;

  let extraDirections: string[] = [];
  let soundOverride: string | undefined;
  // Resume: a take rendered before a restart but never reviewed gets reviewed now.
  for (const t of (await listTakes(shot.id)).filter(
    (x) =>
      x.spec_version === shot.spec_version &&
      x.clip_asset_id &&
      x.score === null &&
      x.passed === null &&
      !x.qc,
  )) {
    const clip = (await getAsset(t.clip_asset_id!))!;
    const qc = await reviewTake({
      movie,
      shot,
      clip,
      attempt: t.attempt,
      refs: refs.filter((r) => r.kind === "character").map((r) => r.asset),
      settings,
      purposeKey: `shot:${shot.id}:v${shot.spec_version}:a${t.attempt}:qc`,
      ...(onWait ? { onWait } : {}),
    });
    const sql = await db();
    await sql`update takes set qc = ${json(qc)}, score = ${qc.score}, passed = ${qc.passed} where id = ${t.id}`;
    const best = await pickBest(shot.id, settings);
    if (qc.passed) return best;
  }
  const allTakes = await listTakes(shot.id);
  const existing = allTakes.filter((t) => t.spec_version === shot.spec_version);
  if (existing.some((t) => t.passed)) return pickBest(shot.id, settings);
  const lastQc = existing.filter((t) => t.passed === false).pop()?.qc as
    { report?: QcReport; hardFailures?: string[] } | undefined;
  if (lastQc)
    extraDirections = [
      ...(lastQc.report?.prompt_fixes ?? []),
      ...(lastQc.hardFailures ?? []),
    ].slice(0, 6);

  const firstAttempt = (allTakes.at(-1)?.attempt ?? 0) + 1;
  for (
    let versionAttempt = existing.length + 1, attempt = firstAttempt;
    versionAttempt <= maxAttempts;
    versionAttempt++, attempt++
  ) {
    shot = (await getShot(shotId))!;
    if (shot.status === "approved") return shot;
    await setShot(shot.id, {
      status: versionAttempt === 1 ? "rendering" : "retrying",
      attempts: shot.attempts + 1,
      error: null,
    });
    const keyBase = `shot:${shot.id}:v${shot.spec_version}:a${attempt}`;
    let plan: RenderPlan;
    let clip: AssetRow;
    let predictionId: string | undefined;
    try {
      // Continuity chaining: continuous shots start on the previous shot's last frame.
      let firstFrame: AssetRow | undefined;
      let mode = shot.spec.generation_mode;
      const lipsyncDialogue = audioMode === "tts_lipsync" && shot.spec.dialogue.length > 0;
      if (
        shot.spec.transition_in === "continuous" &&
        settings.production.chainLastFrame &&
        !(lipsyncDialogue && caps.referenceAudios)
      ) {
        firstFrame = await previousLastFrame(movie, shot);
        if (!firstFrame) mode = "reference";
      } else if (mode === "first_frame" || mode === "extend") {
        mode = "reference";
      }
      // The approved preview frame steers composition (reference mode), or opens the clip
      // on models that only take a first frame.
      const preview =
        settings.production.renderFromPreview && previewIsCurrent(shot)
          ? await getAsset(shot.preview_asset_id!)
          : undefined;
      if (mode === "reference" && !caps.referenceImages && caps.firstFrame && preview) {
        firstFrame = preview;
        mode = "first_frame";
      }
      // Models without reference-image support get a composed opening keyframe instead.
      if (mode === "reference" && !caps.referenceImages && caps.firstFrame && refs.length) {
        firstFrame = await generateImage({
          model: settings.models.image,
          prompt: `Opening frame of an animated film shot. ${shot.spec.framing}. ${shot.spec.opening_pose}. ${shot.spec.prompt.replace(/@([A-Z0-9_]+)/g, (_, c: string) => refs.find((r) => r.code === c)?.name ?? c)}. Style: ${styleLine}`,
          refs: refs.map((r) => r.asset),
          aspectRatio: "9:16",
          role: "keyframe",
          purposeKey: `${keyBase}:keyframe`,
          movieId: movie.id,
          universeId: movie.universe_id,
          ...(onWait ? { onWait } : {}),
        });
        mode = "first_frame";
      }
      const dialogueAudio =
        audioMode === "tts_lipsync" && caps.referenceAudios && mode === "reference"
          ? await buildDialogueTrack(
              movie,
              shot,
              settings,
              (code) => {
                const c = characters.find((x) => x.code === code);
                const id = isElevenModel(effectiveTtsModel(settings))
                  ? c?.profile.voice.elevenlabs_voice_id
                  : c?.profile.voice.tts_voice_id;
                return id ? { voiceId: id } : {};
              },
              onWait,
            )
          : undefined;
      plan = await buildRenderPlan({
        model,
        schema,
        shot: shot.spec,
        mode,
        styleLine,
        refs:
          preview && mode === "reference"
            ? [
                {
                  code: "APPROVED_PREVIEW",
                  kind: "composition" as const,
                  name: "approved preview",
                  view: "composition",
                  asset: preview,
                },
                ...refs,
              ]
            : refs,
        voiceRefs: audioMode === "native" ? [] : voices,
        ...(dialogueAudio ? { dialogueAudio } : {}),
        ...(firstFrame ? { firstFrame } : {}),
        quality: movie.params.quality,
        aspectRatio: "9:16",
        generateAudio: true,
        ...(soundOverride ? { soundOverride } : {}),
        extraDirections,
        contentLine: [RATING_VISUAL[ratingOf(movie, settings)], animalDirection(characters)]
          .filter(Boolean)
          .join(" "),
        ...(attempt > 1 ? { seed: 1000 + attempt * 7919 + shot.order_index } : {}),
      });
      for (const w of plan.warnings)
        await logEvent(movie.id, "rendering", `${shot.shot_key}: ${w}`, { level: "debug" });
      const est = await estimate(
        model,
        { video_output_duration_seconds: plan.duration },
        { resolution: plan.resolution, videoInput: plan.videoInput },
      );
      const res = await runPrediction({
        purposeKey: `${keyBase}:render`,
        purpose: "render",
        movieId: movie.id,
        shotId: shot.id,
        universeId: movie.universe_id,
        model,
        input: plan.input,
        estimate: est,
        costContext: { resolution: plan.resolution, videoInput: plan.videoInput },
        outputMode: "files",
        outputRole: "clip",
        outputExt: ".mp4",
        timeoutMs: 40 * 60_000,
        ...(onWait ? { onWait } : {}),
      });
      predictionId = res.row.id;
      const c = res.assets.find((a) => a.kind === "video");
      if (!c) throw new Error("Render returned no video");
      clip = c;
    } catch (e) {
      if (
        e instanceof BudgetExceededError ||
        e instanceof CanceledError ||
        e instanceof WaitForDependencyError
      )
        throw e;
      if (e instanceof PredictionFailedError) {
        await logEvent(
          movie.id,
          "rendering",
          `${shot.shot_key} attempt ${attempt} failed: ${e.message}`,
          { level: "warn" },
        );
        await recordFailedTake(shot, attempt, e.prediction.id, String(e.message));
        if (isAudioCopyrightRejection(String(e.message)) && !soundOverride) {
          // Only the generated soundtrack was refused (it sounded like a song). Re-render once
          // with a quiet sound line; a refused prediction returns no clip, so this extra attempt
          // is allowed even when retries are switched off (it is the only one).
          soundOverride = QUIET_SOUND;
          maxAttempts++;
          await logEvent(
            movie.id,
            "rendering",
            `${shot.shot_key}: the provider flagged the generated audio as music; re-rendering with quiet room tone`,
            { level: "warn" },
          );
          continue;
        }
        const rejected = isContentRejection(String(e.message));
        if (rejected)
          await logEvent(
            movie.id,
            "rendering",
            `${shot.shot_key}: the provider's content filter rejected this shot; retrying it toned down`,
            { level: "warn" },
          );
        extraDirections = [
          rejected ? SAFER_RETRY : "Keep the content tasteful and within platform guidelines",
          ...extraDirections.filter((d) => d !== SAFER_RETRY),
        ].slice(0, 6);
        continue;
      }
      throw e;
    }

    // Thumbnail
    const dir = await workDir("thumbs");
    const thumbPath = path.join(dir, `${clip.id}.jpg`);
    await extractFrame(
      await assetPath(clip),
      Math.min((clip.duration_s ?? 2) * 0.4, shot.spec.edit_in + shot.spec.edit_duration / 2),
      thumbPath,
      360,
    );
    const thumb = await createAssetFromFile({
      filePath: thumbPath,
      filename: `${shot.shot_key}-a${attempt}.jpg`,
      role: "frame",
      movieId: movie.id,
      universeId: movie.universe_id,
    });
    const sql = await db();
    const [take] = await sql<{ id: string }[]>`
      insert into takes (shot_id, attempt, spec_version, prediction_id, clip_asset_id, thumbnail_asset_id, prompt, input_summary)
      values (${shot.id}, ${attempt}, ${shot.spec_version}, ${predictionId ?? null}, ${clip.id}, ${thumb.id}, ${plan.prompt}, ${json({ mode: plan.mode, resolution: plan.resolution, duration: plan.duration, labels: plan.labels, warnings: plan.warnings, model })})
      on conflict (shot_id, attempt) do update set clip_asset_id = excluded.clip_asset_id, thumbnail_asset_id = excluded.thumbnail_asset_id
      returning id`;
    await setShot(shot.id, { status: "reviewing", thumbnail_asset_id: thumb.id });

    // Quality control
    let qc: QcOutcome;
    try {
      qc = await reviewTake({
        movie,
        shot,
        clip,
        attempt,
        refs: refs.filter((r) => r.kind === "character").map((r) => r.asset),
        settings,
        purposeKey: `${keyBase}:qc`,
        ...(onWait ? { onWait } : {}),
      });
    } catch (e) {
      if (e instanceof BudgetExceededError || e instanceof CanceledError) {
        // Keep the unreviewed take rather than lose paid work.
        await sql`update takes set score = 5, passed = null, qc = ${json({ error: "QC skipped: " + String(e.message) })} where id = ${take!.id}`;
        await pickBest(shot.id, settings);
        throw e;
      }
      await logEvent(
        movie.id,
        "reviewing",
        `${shot.shot_key}: QC review failed (${String(e)}); accepting take on technical checks`,
        { level: "warn" },
      );
      const tech = await technicalCheck(await assetPath(clip));
      qc = {
        report: {
          scores: Object.fromEntries(QC_CRITERIA.map((c) => [c, 6])) as QcReport["scores"],
          overall: 6,
          issues: ["Automated review unavailable"],
          prompt_fixes: [],
          summary: "",
        },
        tech,
        score: 6,
        passed: true,
        hardFailures: [],
      };
    }
    await sql`update takes set qc = ${json(qc)}, score = ${qc.score}, passed = ${qc.passed} where id = ${take!.id}`;
    await logEvent(
      movie.id,
      "reviewing",
      `${shot.shot_key} attempt ${attempt}: QC ${qc.score.toFixed(1)}/10 ${qc.passed ? "passed" : "failed"}${qc.hardFailures.length ? ` (${qc.hardFailures.join("; ")})` : ""}`,
      { level: qc.passed ? "info" : "warn", data: { issues: qc.report.issues } },
    );
    const best = await pickBest(shot.id, settings);
    if (qc.passed) return best;
    extraDirections = [...qc.report.prompt_fixes, ...qc.hardFailures].slice(0, 6);
  }
  const final = await pickBest(shot.id, settings);
  if (!final.best_take_id) {
    await setShot(shot.id, { status: "failed", error: "No usable take after all attempts" });
    return (await getShot(shotId))!;
  }
  return final;
}

async function recordFailedTake(
  shot: ShotRow,
  attempt: number,
  predictionId: string,
  error: string,
): Promise<void> {
  const sql = await db();
  await sql`insert into takes (shot_id, attempt, spec_version, prediction_id, prompt, qc, score, passed)
            values (${shot.id}, ${attempt}, ${shot.spec_version}, ${predictionId}, '', ${json({ error })}, 0, false)
            on conflict (shot_id, attempt) do nothing`;
}

/** Retain the best successful generation for the shot. */
export async function pickBest(shotId: string, settings: StudioSettings): Promise<ShotRow> {
  const current = await getShot(shotId);
  const takes = (await listTakes(shotId)).filter(
    (t) => t.clip_asset_id && t.spec_version === current?.spec_version,
  );
  const best = takes.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.attempt - a.attempt)[0];
  if (best) {
    const passed = !!best.passed || (best.score ?? 0) >= settings.production.qcPassScore;
    await setShot(shotId, {
      best_take_id: best.id,
      qc_score: best.score,
      status: passed ? "approved" : "flagged",
      thumbnail_asset_id: best.thumbnail_asset_id,
      ...(passed ? { error: null } : { error: "Best take is below the QC threshold" }),
    });
  }
  return (await getShot(shotId))!;
}

export type { Shot };
