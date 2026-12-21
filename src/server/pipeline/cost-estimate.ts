import type { MovieParams, StudioSettings } from "@/domain/settings";

import { getModelSchema } from "../replicate/schema-registry";
import { estimate, round, type CostEstimate } from "../replicate/pricing";
import { pickResolution, videoCapabilities } from "../ai/video";
import {
  effectiveMusicModel,
  effectiveTtsModel,
  elevenEstimate,
  elevenMusicEstimate,
  isElevenModel,
  wantsScore,
} from "../ai/voices";

export interface MovieCostEstimate {
  total: number;
  /** Spend up to and including the preview frames (what you pay before approving). */
  toPreview: number;
  /** Spend after approval: video, QC, sound and export. */
  toFinish: number;
  lines: { label: string; usd: number; detail: string; phase: "preview" | "finish" }[];
  assumptions: string[];
  pricingSources: {
    model: string;
    source: CostEstimate["source"];
    retrievedAt: string;
    unknown: boolean;
  }[];
  videoSeconds: number;
  shots: number;
  resolution: string;
}

/**
 * Pre-generation cost estimate from current published Replicate prices. It is an
 * estimate: confirmed costs are computed per prediction from metered units.
 */
export async function estimateMovieCost(
  params: MovieParams,
  settings: StudioSettings,
): Promise<MovieCostEstimate> {
  const videoModel =
    params.videoModel ??
    (params.quality === "draft" ? settings.models.videoDraft : settings.models.video);
  const caps = videoCapabilities((await getModelSchema(videoModel)).input);
  const resolution = pickResolution(caps, params.quality);
  const retries = params.maxRetriesPerShot ?? settings.production.maxRetriesPerShot;
  const retryRate = Math.min(retries, settings.production.expectedRetryRate);
  const shots = Math.max(1, Math.round(params.durationSeconds / 7));
  const genSeconds = params.durationSeconds * 1.12; // trim handles
  const renderedSeconds = genSeconds * (1 + retryRate);
  const chars = Math.max(2, params.characterIds.length || 3);
  const lines: MovieCostEstimate["lines"] = [];
  const sources: MovieCostEstimate["pricingSources"] = [];
  let phase: "preview" | "finish" = "preview";
  const add = (label: string, e: CostEstimate, detail: string, model: string) => {
    lines.push({ label, usd: e.usd, detail, phase });
    if (!sources.some((s) => s.model === model))
      sources.push({ model, source: e.source, retrievedAt: e.retrievedAt, unknown: e.unknown });
  };

  phase = "finish";
  add(
    "Video rendering",
    await estimate(
      videoModel,
      { video_output_duration_seconds: renderedSeconds },
      { resolution, videoInput: false },
    ),
    `${videoModel} · ${resolution} · ~${Math.round(renderedSeconds)}s incl. ${Math.round(retryRate * 100)}% expected retries`,
    videoModel,
  );
  phase = "preview";
  const images = chars * 5 + 3;
  add(
    "Reference images",
    await estimate(settings.models.image, {
      image_output_count: images,
      predict_time_seconds: images * 20,
    }),
    `${settings.models.image} · up to ${images} images (only missing references are generated)`,
    settings.models.image,
  );
  if (params.previewBeforeRender ?? settings.production.previewBeforeRender)
    add(
      "Preview frames",
      await estimate(settings.models.image, {
        image_output_count: shots,
        predict_time_seconds: shots * 20,
      }),
      `${settings.models.image} · one frame per shot, reviewed before any video is rendered`,
      settings.models.image,
    );
  const qcCalls = shots * (1 + retryRate);
  const planIn = 60_000 + 40_000 + 30_000 + qcCalls * (8 * 300 + 6 * 1100 + 2500);
  const planOut = 8_000 + 10_000 + 16_000 + qcCalls * 900;
  add(
    "Planning, analysis & QC",
    await estimate(settings.models.planner, {
      token_input_count: planIn,
      token_output_count: planOut,
      predict_time_seconds: 60 * (4 + qcCalls),
    }),
    `${settings.models.planner} · ~${Math.round(planIn / 1000)}k in / ${Math.round(planOut / 1000)}k out tokens`,
    settings.models.planner,
  );
  phase = "finish";
  const audioMode = params.audioMode ?? settings.production.audioMode;
  if (audioMode !== "native") {
    const tts = effectiveTtsModel(settings);
    // ~2.5 spoken words/s ≈ 14 characters/s of dialogue, about 60% of runtime spoken.
    const lineChars = audioMode === "tts_lipsync" ? Math.round(params.durationSeconds * 8.5) : 0;
    const sampleChars = chars * 330; // voice design + one sample per character (first use only)
    const chars2 = lineChars + sampleChars;
    add(
      "Voices",
      isElevenModel(tts)
        ? elevenEstimate(tts.slice("elevenlabs/".length), chars2)
        : await estimate(tts, {
            token_input_count: chars2,
            character_input_count: chars2,
            predict_time_seconds: 30,
          }),
      `${isElevenModel(tts) ? `ElevenLabs ${tts.slice("elevenlabs/".length)}` : tts} · ${audioMode === "tts_lipsync" ? "every dialogue line, lip-synced" : "one voice reference per character"}${isElevenModel(tts) ? " · list price; your plan uses credits" : ""}`,
      tts,
    );
  }
  if (wantsScore(params, settings)) {
    const music = effectiveMusicModel(settings);
    add(
      "Score",
      isElevenModel(music)
        ? elevenMusicEstimate(params.durationSeconds)
        : await estimate(music, {
            audio_output_count: 1,
            audio_output_duration_seconds: params.durationSeconds,
            predict_time_seconds: 40,
          }),
      `${music} · one ${params.durationSeconds}s cue${isElevenModel(music) ? " · list price; your plan uses credits" : ""}`,
      music,
    );
  }
  if (settings.production.addPostSfx)
    add(
      "Sound effects",
      await estimate(settings.models.sfx, {
        audio_output_count: 5,
        audio_output_duration_seconds: 10,
        predict_time_seconds: 20,
      }),
      `${settings.models.sfx} · ~5 effects`,
      settings.models.sfx,
    );
  add(
    "Transcription",
    await estimate(settings.models.transcription, { predict_time_seconds: 60 }),
    `${settings.models.transcription} · reference audio + subtitle alignment`,
    settings.models.transcription,
  );
  return {
    total: round(lines.reduce((a, l) => a + l.usd, 0)),
    toPreview: round(lines.filter((l) => l.phase === "preview").reduce((a, l) => a + l.usd, 0)),
    toFinish: round(lines.filter((l) => l.phase === "finish").reduce((a, l) => a + l.usd, 0)),
    lines,
    assumptions: [
      `${shots} shots averaging ~7s`,
      `${Math.round(retryRate * 100)}% of video re-rendered after QC (max ${retries} retries per shot)`,
      "Existing approved references are reused at no cost",
    ],
    pricingSources: sources,
    videoSeconds: round(renderedSeconds),
    shots,
    resolution,
  };
}
