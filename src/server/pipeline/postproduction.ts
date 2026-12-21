import fs from "node:fs/promises";
import path from "node:path";

import { TranslationSchema, type ProductionBible } from "@/domain/schemas";
import type { StudioSettings } from "@/domain/settings";

import { generateJson } from "../ai/llm";
import { generateAudioClip, transcribe } from "../ai/media-models";
import { effectiveMusicModel, wantsScore } from "../ai/voices";
import { assetPath, createAssetFromFile, getAsset, type AssetRow } from "../assets";
import { db } from "../db/client";
import { logEvent } from "../events";
import { escapeFilterPath, ffmpeg, probe } from "../media/ffmpeg";
import { CanceledError, BudgetExceededError } from "../predictions";
import { getMovie, listShots, updateMovie, type MovieEdit, type MovieRow } from "../repo";
import { workDir } from "../storage";
import { TRANSLATOR_SYSTEM } from "./prompts";
import {
  alignCues,
  cuesFromTimeline,
  iso639_2,
  layoutTimeline,
  toAss,
  toSrt,
  toVtt,
  type Cue,
  type TimelineClip,
} from "./subtitles";

const GRADES: Record<string, string> = {
  none: "",
  warm_golden:
    "colorbalance=rs=0.04:gs=0.01:bs=-0.05:rm=0.03:gm=0.0:bm=-0.03,eq=saturation=1.08:contrast=1.03",
  soft_film: "curves=all='0/0.035 0.5/0.5 1/0.965',eq=saturation=0.94",
  teal_orange: "colorbalance=rs=0.06:bs=-0.06:rh=-0.04:bh=0.05,eq=saturation=1.1:contrast=1.05",
};

const X264_PRESET = () => process.env["PIXA_X264_PRESET"] ?? "medium";

// ---------------------------------------------------------------------------
// Audio stage: one consistent score for the whole film + post SFX.
// ---------------------------------------------------------------------------

export async function produceAudio(
  movie: MovieRow,
  bible: ProductionBible | null,
  settings: StudioSettings,
  onWait?: () => Promise<boolean | void>,
): Promise<MovieEdit["audio"]> {
  const sb = movie.storyboard!;
  const total = sb.shots.reduce((a, s) => a + s.edit_duration, 0);
  const audio: NonNullable<MovieEdit["audio"]> = {
    ...(movie.edit.audio ?? {}),
    sfx: movie.edit.audio?.sfx ?? [],
  };
  try {
    if (wantsScore(movie.params, settings) && !audio.scoreAssetId) {
      const cues = sb.music.cues.map((c) => `${Math.round(c.at)}s: ${c.description}`).join("; ");
      const score = await generateAudioClip({
        model: effectiveMusicModel(settings),
        prompt: `Original instrumental film score, no vocals. ${sb.music.style || bible?.style.music_style || "playful romantic-comedy orchestral score with pizzicato strings, light woodwinds and a warm waltz feel"}. Structure: ${cues || "light opening, rising comedic tension, warm resolution"}. ${Math.round(total)} seconds.`,
        negative: "vocals, singing, lyrics, speech",
        seconds: total,
        role: "music",
        purposeKey: `movie:${movie.id}:score:sb${movie.storyboard_version}`,
        movieId: movie.id,
        universeId: movie.universe_id,
        ...(onWait ? { onWait } : {}),
      });
      audio.scoreAssetId = score.id;
    }
    if (settings.production.addPostSfx) {
      for (const [i, fx] of sb.post_sfx.slice(0, 8).entries()) {
        if (
          audio.sfx!.some((s) => Math.abs(s.at - fx.at) < 0.01 && s.description === fx.description)
        )
          continue;
        const a = await generateAudioClip({
          model: settings.models.sfx,
          prompt: `Short comedic cartoon sound effect: ${fx.description}. Isolated, no music, no speech.`,
          seconds: Math.min(4, Math.max(1, fx.duration)),
          role: "sfx",
          purposeKey: `movie:${movie.id}:sfx${i}:sb${movie.storyboard_version}`,
          movieId: movie.id,
          universeId: movie.universe_id,
          ...(onWait ? { onWait } : {}),
        });
        audio.sfx!.push({
          at: fx.at,
          assetId: a.id,
          description: fx.description,
          duration: fx.duration,
        });
      }
    }
  } catch (e) {
    if (e instanceof CanceledError) throw e;
    if (e instanceof BudgetExceededError) {
      await logEvent(movie.id, "audio", `Skipping remaining music/SFX: ${e.message}`, {
        level: "warn",
      });
    } else {
      await logEvent(
        movie.id,
        "audio",
        `Music/SFX generation failed, continuing without it: ${String(e)}`,
        { level: "warn" },
      );
    }
  }
  return audio;
}

// ---------------------------------------------------------------------------
// Edit + export
// ---------------------------------------------------------------------------

async function timelineFor(
  movie: MovieRow,
): Promise<{ clips: TimelineClip[]; total: number; missing: string[] }> {
  const shots = await listShots(movie.id);
  const sql = await db();
  const order = movie.edit.timeline?.length
    ? movie.edit.timeline
    : shots.map((s) => ({ shotId: s.id, enabled: true }));
  const items: Omit<TimelineClip, "start" | "xfade">[] = [];
  const missing: string[] = [];
  for (const entry of order) {
    if (!entry.enabled) continue;
    const s = shots.find((x) => x.id === entry.shotId);
    if (!s) continue;
    if (!s.best_take_id) {
      missing.push(s.shot_key);
      continue;
    }
    const [take] = await sql<
      { clip_asset_id: string }[]
    >`select clip_asset_id from takes where id = ${s.best_take_id}`;
    const clip = take ? await getAsset(take.clip_asset_id) : undefined;
    if (!clip) {
      missing.push(s.shot_key);
      continue;
    }
    const avail = (clip.duration_s ?? s.spec.generation_duration) - s.spec.edit_in;
    items.push({
      shotId: s.id,
      shotKey: s.shot_key,
      spec: s.spec,
      clipPath: await assetPath(clip),
      duration: Math.max(0.5, Math.min(s.spec.edit_duration, avail - 0.02)),
      transitionIn: items.length === 0 ? "cut" : s.spec.transition_in,
    });
  }
  return { ...layoutTimeline(items), missing };
}

async function normalizeClip(
  c: TimelineClip,
  out: string,
  w: number,
  h: number,
  fps: number,
): Promise<void> {
  const p = await probe(c.clipPath);
  const args = ["-ss", c.spec.edit_in.toFixed(3), "-t", c.duration.toFixed(3), "-i", c.clipPath];
  if (!p.hasAudio)
    args.push("-f", "lavfi", "-t", c.duration.toFixed(3), "-i", "anullsrc=r=48000:cl=stereo");
  const aIn = p.hasAudio ? "[0:a]" : "[1:a]";
  const filter = [
    `[0:v]scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h},fps=${fps},setsar=1,format=yuv420p,settb=AVTB[v]`,
    `${aIn}aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,${p.hasAudio ? "loudnorm=I=-18:TP=-2:LRA=11," : ""}apad,atrim=0:${c.duration.toFixed(3)},asetpts=N/SR/TB[a]`,
  ].join(";");
  await ffmpeg([
    ...args,
    "-filter_complex",
    filter,
    "-map",
    "[v]",
    "-map",
    "[a]",
    "-t",
    c.duration.toFixed(3),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "14",
    "-c:a",
    "aac",
    "-b:a",
    "256k",
    "-ar",
    "48000",
    out,
  ]);
}

function transitionName(t: string): string {
  return t === "whip_pan" ? "slideleft" : "fade";
}

async function translateCues(
  movie: MovieRow,
  cues: Cue[],
  from: string,
  to: string,
  settings: StudioSettings,
  onWait?: () => Promise<boolean | void>,
): Promise<void> {
  if (!cues.length) return;
  const res = await generateJson({
    task: "translate_subtitles",
    model: settings.models.planner,
    system: TRANSLATOR_SYSTEM,
    prompt: `Translate these subtitle lines from ${from} to ${to}.`,
    context: { from, to, lines: cues.map((c) => ({ index: c.index, text: c.texts[from] ?? "" })) },
    schema: TranslationSchema,
    purposeKey: `movie:${movie.id}:subs:${to}:${hashCues(cues, from)}`,
    movieId: movie.id,
    universeId: movie.universe_id,
    temperature: 0.3,
    maxOutputTokens: 8000,
    ...(onWait ? { onWait } : {}),
  });
  for (const l of res.lines) {
    const c = cues.find((x) => x.index === l.index);
    if (c) c.texts[to] = l.text;
  }
}

function hashCues(cues: Cue[], lang: string): string {
  let h = 0;
  for (const ch of cues.map((c) => c.texts[lang]).join("|")) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return (h >>> 0).toString(36);
}

export interface ExportResult {
  assetId: string;
  report: Record<string, unknown>;
}

/**
 * Assemble and export the movie. Re-runnable at any time (editor changes, single
 * shot regeneration) without regenerating anything that already exists.
 */
export async function editAndExport(
  movieId: string,
  settings: StudioSettings,
  onStage: (stage: string, p: number) => Promise<void>,
  onWait?: () => Promise<boolean | void>,
): Promise<ExportResult> {
  let movie = (await getMovie(movieId))!;
  const fps = movie.params.fps ?? settings.production.fps;
  const W = settings.production.exportWidth;
  const H = settings.production.exportHeight;
  const { clips, total, missing } = await timelineFor(movie);
  if (!clips.length) throw new Error("No rendered shots available to edit");
  if (missing.length)
    await logEvent(
      movie.id,
      "editing",
      `Shots without a usable take are left out of the edit: ${missing.join(", ")}`,
      { level: "warn" },
    );
  const dir = await workDir("edit", movie.id, String(Date.now()));
  try {
    await onStage("editing", 0.05);
    // 1. Normalise every clip (resolution, frame rate, audio format, dialogue loudness, trims).
    const norm: string[] = [];
    for (const [i, c] of clips.entries()) {
      const out = path.join(dir, `n${String(i).padStart(3, "0")}.mp4`);
      await normalizeClip(c, out, W, H, fps);
      norm.push(out);
      await onStage("editing", 0.05 + 0.45 * ((i + 1) / clips.length));
    }

    // 2. Picture + dialogue master with cuts / cross-fades.
    const grade = GRADES[movie.edit.colorGrade ?? settings.production.colorGrade] ?? "";
    const inputs = norm.flatMap((n) => ["-i", n]);
    const parts: string[] = [];
    let v = "[0:v]";
    let a = "[0:a]";
    let acc = clips[0]!.duration;
    for (let i = 1; i < clips.length; i++) {
      const c = clips[i]!;
      if (c.xfade > 0) {
        // xfade needs both inputs on the same timebase; concat outputs 1/1000000.
        parts.push(`${v}settb=AVTB[vt${i}]`, `[${i}:v]settb=AVTB[vi${i}]`);
        v = `[vt${i}]`;
        parts.push(
          `${v}[vi${i}]xfade=transition=${transitionName(c.transitionIn)}:duration=${c.xfade.toFixed(3)}:offset=${(acc - c.xfade).toFixed(3)}[v${i}]`,
        );
        parts.push(`${a}[${i}:a]acrossfade=d=${c.xfade.toFixed(3)}[a${i}]`);
        acc += c.duration - c.xfade;
      } else {
        parts.push(`${v}${a}[${i}:v][${i}:a]concat=n=2:v=1:a=1[v${i}][a${i}]`);
        acc += c.duration;
      }
      v = `[v${i}]`;
      a = `[a${i}]`;
    }
    const lastOut = clips.at(-1)!.spec.transition_out === "fade_out" ? 1.0 : 0.5;
    const firstIn = clips[0]!.spec.transition_in === "fade_in" ? 0.8 : 0;
    const vf = [
      grade,
      firstIn ? `fade=t=in:st=0:d=${firstIn}` : "",
      `fade=t=out:st=${Math.max(0, acc - lastOut).toFixed(3)}:d=${lastOut}`,
    ]
      .filter(Boolean)
      .join(",");
    parts.push(`${v}${vf ? vf : "null"}[vout]`);
    const dialogueGain = movie.edit.audio?.dialogueGainDb ?? 0;
    parts.push(`${a}volume=${dialogueGain}dB[aout]`);
    const master = path.join(dir, "master.mp4");
    await ffmpeg([
      ...inputs,
      "-filter_complex",
      parts.join(";"),
      "-map",
      "[vout]",
      "-map",
      "[aout]",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "12",
      "-c:a",
      "aac",
      "-b:a",
      "256k",
      master,
    ]);
    await onStage("editing", 0.65);

    // 3. Subtitles from the exact screenplay dialogue, aligned to the heard speech.
    const langs = [...new Set(movie.params.subtitleLanguages ?? [])];
    const dialogueLang = movie.params.languages[0] ?? "en";
    let cues: Cue[];
    let aligned = movie.edit.subtitles?.aligned ?? false;
    if (movie.edit.subtitles?.edited && movie.edit.subtitles.cues.length) {
      cues = movie.edit.subtitles.cues;
    } else {
      cues = cuesFromTimeline(clips, dialogueLang);
      try {
        const stem = path.join(dir, "dialogue.mp3");
        await ffmpeg([
          "-i",
          master,
          "-vn",
          "-ac",
          "1",
          "-ar",
          "16000",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "64k",
          stem,
        ]);
        const stemAsset = await createAssetFromFile({
          filePath: stem,
          filename: `dialogue-stem-${movie.id.slice(0, 8)}.mp3`,
          role: "analysis",
          movieId: movie.id,
          universeId: movie.universe_id,
          dedupe: true,
        });
        const tr = await transcribe({
          model: settings.models.transcription,
          audio: stemAsset,
          purposeKey: `movie:${movie.id}:stem:${stemAsset.sha256.slice(0, 16)}`,
          movieId: movie.id,
          universeId: movie.universe_id,
          ...(onWait ? { onWait } : {}),
        });
        const r = alignCues(cues, tr.segments, dialogueLang);
        cues = r.cues;
        aligned = r.aligned > 0;
        await logEvent(
          movie.id,
          "editing",
          `Subtitle alignment: ${r.aligned}/${cues.length} cues matched to transcribed speech`,
        );
      } catch (e) {
        if (e instanceof CanceledError) throw e;
        await logEvent(
          movie.id,
          "editing",
          `Subtitle alignment skipped (${String(e).slice(0, 200)}); using storyboard timings`,
          { level: "warn" },
        );
      }
    }
    for (const l of langs) {
      if (l === dialogueLang || cues.every((c) => c.texts[l])) continue;
      try {
        await translateCues(movie, cues, dialogueLang, l, settings, onWait);
      } catch (e) {
        if (e instanceof CanceledError) throw e;
        await logEvent(
          movie.id,
          "editing",
          `Subtitle translation to ${l} failed: ${String(e).slice(0, 200)}`,
          { level: "warn" },
        );
      }
    }
    const subLangs = langs.filter((l) => cues.some((c) => c.texts[l]));
    const subtitleAssets: Record<string, { srt: string; vtt: string }> = {};
    const srtPaths: { lang: string; file: string }[] = [];
    for (const l of subLangs) {
      const srt = path.join(dir, `subs.${l}.srt`);
      const vtt = path.join(dir, `subs.${l}.vtt`);
      await fs.writeFile(srt, toSrt(cues, l));
      await fs.writeFile(vtt, toVtt(cues, l));
      srtPaths.push({ lang: l, file: srt });
      const sa = await createAssetFromFile({
        filePath: srt,
        filename: `${slug(movie.title)}.${l}.srt`,
        role: "subtitle",
        movieId: movie.id,
        universeId: movie.universe_id,
        meta: { language: l },
      });
      const va = await createAssetFromFile({
        filePath: vtt,
        filename: `${slug(movie.title)}.${l}.vtt`,
        role: "subtitle",
        movieId: movie.id,
        universeId: movie.universe_id,
        meta: { language: l },
      });
      subtitleAssets[l] = { srt: sa.id, vtt: va.id };
    }
    await onStage("exporting", 0.1);

    // 4. Final mix + export.
    const audioCfg = movie.edit.audio ?? {};
    const finalInputs: string[] = ["-i", master];
    const af: string[] = [];
    let idx = 1;
    let mixIn = "[0:a]";
    const mixParts: string[] = [];
    const score =
      audioCfg.musicEnabled === false || !audioCfg.scoreAssetId
        ? undefined
        : await getAsset(audioCfg.scoreAssetId);
    if (score) {
      finalInputs.push("-stream_loop", "-1", "-i", await assetPath(score));
      const mv = audioCfg.musicVolumeDb ?? -16;
      af.push(`[0:a]asplit=2[dlg][sc]`);
      af.push(
        `[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${acc.toFixed(3)},asetpts=N/SR/TB,afade=t=in:d=1.5,afade=t=out:st=${Math.max(0, acc - 2.5).toFixed(3)}:d=2.5,volume=${mv}dB[mus]`,
      );
      af.push(`[mus][sc]sidechaincompress=threshold=0.02:ratio=6:attack=15:release=350[duck]`);
      mixParts.push("[dlg]", "[duck]");
      idx++;
      mixIn = "";
    } else {
      mixParts.push(mixIn);
    }
    if (audioCfg.sfxEnabled !== false) {
      for (const s of audioCfg.sfx ?? []) {
        const asset = await getAsset(s.assetId);
        if (!asset || s.at >= acc) continue;
        finalInputs.push("-i", await assetPath(asset));
        af.push(
          `[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${Math.min(s.duration + 0.5, 4).toFixed(2)},volume=-6dB,adelay=${Math.round(s.at * 1000)}:all=1[fx${idx}]`,
        );
        mixParts.push(`[fx${idx}]`);
        idx++;
      }
    }
    af.push(
      `${mixParts.join("")}amix=inputs=${mixParts.length}:normalize=0:duration=first,loudnorm=I=${settings.production.targetLufs}:TP=-1.5:LRA=11,aresample=48000[afinal]`,
    );

    const burn =
      movie.edit.burnInSubtitles ??
      movie.params.burnInSubtitles ??
      settings.production.burnInSubtitles;
    let vmap = "0:v";
    const vfParts: string[] = [];
    if (burn && subLangs.length) {
      const assFile = path.join(dir, "subs.ass");
      await fs.writeFile(assFile, toAss(cues, subLangs.slice(0, 2), W, H));
      vfParts.push(`[0:v]ass='${escapeFilterPath(assFile)}'[vsub]`);
      vmap = "[vsub]";
    }
    const subInputStart = idx;
    const embedded = settings.production.embedSubtitleTracks ? srtPaths : [];
    for (const s of embedded) finalInputs.push("-i", s.file);
    const out = path.join(dir, `${slug(movie.title)}.mp4`);
    const mapArgs = ["-map", vmap, "-map", "[afinal]"];
    embedded.forEach((_, i) => mapArgs.push("-map", `${subInputStart + i}:s`));
    const meta: string[] = [];
    embedded.forEach((s, i) =>
      meta.push(
        `-metadata:s:s:${i}`,
        `language=${iso639_2(s.lang)}`,
        `-metadata:s:s:${i}`,
        `title=${s.lang.toUpperCase()}`,
        // Selectable caption tracks, never shown automatically.
        `-disposition:s:${i}`,
        "0",
      ),
    );
    await ffmpeg([
      ...finalInputs,
      "-filter_complex",
      [...vfParts, ...af].join(";"),
      ...mapArgs,
      "-t",
      acc.toFixed(3),
      "-c:v",
      "libx264",
      "-profile:v",
      "high",
      "-preset",
      X264_PRESET(),
      "-crf",
      "18",
      "-pix_fmt",
      "yuv420p",
      "-r",
      String(fps),
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-ar",
      "48000",
      ...(embedded.length ? ["-c:s", "mov_text"] : []),
      ...meta,
      "-metadata",
      `title=${movie.title}`,
      "-movflags",
      "+faststart",
      out,
    ]);
    await onStage("exporting", 0.8);

    const pr = await probe(out);
    const report = {
      width: pr.width,
      height: pr.height,
      fps: pr.fps,
      videoCodec: pr.videoCodec,
      audioCodec: pr.audioCodec,
      duration: pr.duration,
      expectedDuration: Number(acc.toFixed(3)),
      shots: clips.length,
      missingShots: missing,
      subtitleLanguages: subLangs,
      subtitlesBurnedIn: burn && subLangs.length > 0,
      subtitlesAligned: aligned,
      music: !!score,
      sfx: (audioCfg.sfx ?? []).length,
      ok:
        pr.width === W &&
        pr.height === H &&
        pr.videoCodec === "h264" &&
        pr.audioCodec === "aac" &&
        Math.abs(pr.duration - acc) < 0.6,
    };
    const asset = await createAssetFromFile({
      filePath: out,
      filename: `${slug(movie.title)}-v${movie.export_version + 1}.mp4`,
      role: "export",
      movieId: movie.id,
      universeId: movie.universe_id,
      meta: { report, subtitles: subtitleAssets, export_version: movie.export_version + 1 },
    });
    movie = (await getMovie(movieId))!;
    await updateMovie(movieId, {
      final_asset_id: asset.id,
      export_version: movie.export_version + 1,
      edit: {
        ...movie.edit,
        subtitles: { cues, aligned, edited: movie.edit.subtitles?.edited ?? false },
        exportReport: report,
        needsExport: false,
      },
    });
    await logEvent(
      movie.id,
      "exporting",
      `Exported ${W}×${H} H.264/AAC ${fps}fps, ${pr.duration.toFixed(1)}s${report.ok ? "" : " — export verification flagged a mismatch"}`,
      { level: report.ok ? "info" : "warn", data: report },
    );
    return { assetId: asset.id, report };
  } finally {
    if (process.env["PIXA_KEEP_WORK"] !== "1") await fs.rm(dir, { recursive: true, force: true });
  }
}

function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "movie"
  );
}

export type { AssetRow };
