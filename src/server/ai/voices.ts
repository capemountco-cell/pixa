import type { StudioSettings } from "@/domain/settings";

import type { AssetRow } from "../assets";
import { db, json } from "../db/client";
import {
  ELEVEN_PREFIX,
  ElevenLabsError,
  designVoice,
  elevenLabsEnabled,
  listVoices,
  saveDesignedVoice,
  textToSpeech,
} from "../elevenlabs/client";
import { logEvent } from "../events";
import { PredictionFailedError, runDirectCall } from "../predictions";
import type { CostEstimate } from "../replicate/pricing";
import type { CharacterRow } from "../repo";

/** Replicate speech model used when ElevenLabs is selected but not configured. */
export const FALLBACK_TTS = "minimax/speech-2.6-hd";

export function isElevenModel(model: string): boolean {
  return model.startsWith(ELEVEN_PREFIX);
}

/** The speech model that will actually run (ElevenLabs only when a key is configured). */
const FALLBACK_MUSIC = "stability-ai/stable-audio-2.5";

/** The score model to use: an ElevenLabs model only when ElevenLabs is configured. */
export function effectiveMusicModel(settings: StudioSettings): string {
  const m = settings.models.music;
  return isElevenModel(m) && !elevenLabsEnabled() ? FALLBACK_MUSIC : m;
}

/** Whether this movie gets a music score: its own choice, else Settings. */
export function wantsScore(
  params: { music?: boolean | undefined },
  settings: StudioSettings,
): boolean {
  return params.music ?? settings.production.addScore;
}

export function effectiveTtsModel(settings: StudioSettings): string {
  const m = settings.models.tts;
  return isElevenModel(m) && !elevenLabsEnabled() ? FALLBACK_TTS : m;
}

/**
 * ElevenLabs API list price in USD per 1,000 characters (elevenlabs.io/pricing/api,
 * checked 2026-12-20). On a subscription the plan's credits are used instead, so these
 * are estimates; the ledger labels them as such.
 */
export function elevenUsdPer1kChars(modelId: string): number {
  return /flash|turbo|conversational/.test(modelId) ? 0.04 : 0.08;
}

export function elevenEstimate(modelId: string, chars: number): CostEstimate {
  const usd = Math.round((chars / 1000) * elevenUsdPer1kChars(modelId) * 10000) / 10000;
  return {
    usd,
    unknown: false,
    source: "snapshot",
    retrievedAt: "2026-12-20",
    lines: [
      { metric: "characters", units: chars, unitPrice: elevenUsdPer1kChars(modelId) / 1000, usd },
    ],
  };
}

/**
 * ElevenLabs music API list price, USD per minute (estimate; a subscription bills
 * credits instead). Billed lengths run from 10 seconds to 5 minutes.
 */
export const ELEVEN_MUSIC_USD_PER_MINUTE = 0.8;

export function elevenMusicEstimate(seconds: number): CostEstimate {
  const minutes = Math.max(10, Math.min(300, seconds)) / 60;
  const usd = Math.round(minutes * ELEVEN_MUSIC_USD_PER_MINUTE * 10000) / 10000;
  return {
    usd,
    unknown: false,
    source: "snapshot",
    retrievedAt: "2026-12-20",
    lines: [{ metric: "minutes", units: minutes, unitPrice: ELEVEN_MUSIC_USD_PER_MINUTE, usd }],
  };
}

const COST_BASIS = "characters × ElevenLabs API list price (estimate; plans bill credits)";

export async function elevenSpeech(opts: {
  model: string;
  voiceId: string;
  text: string;
  role: string;
  purposeKey: string;
  movieId?: string | null;
  shotId?: string | null;
  universeId?: string | null;
  previousText?: string;
  nextText?: string;
}): Promise<AssetRow> {
  const modelId = opts.model.slice(ELEVEN_PREFIX.length);
  const res = await runDirectCall({
    purposeKey: opts.purposeKey,
    purpose: "speech",
    movieId: opts.movieId ?? null,
    shotId: opts.shotId ?? null,
    universeId: opts.universeId ?? null,
    provider: "elevenlabs",
    model: opts.model,
    input: { voice_id: opts.voiceId, text: opts.text, model_id: modelId },
    estimate: elevenEstimate(modelId, opts.text.length),
    costBasis: COST_BASIS,
    outputRole: opts.role,
    outputExt: ".mp3",
    produce: () =>
      textToSpeech({
        voiceId: opts.voiceId,
        text: opts.text,
        modelId,
        voiceSettings: {
          stability: 0.45,
          similarity_boost: 0.8,
          style: 0.3,
          use_speaker_boost: true,
        },
        ...(opts.previousText ? { previousText: opts.previousText } : {}),
        ...(opts.nextText ? { nextText: opts.nextText } : {}),
      }),
    isPermanentError: (e) => e instanceof ElevenLabsError && e.status >= 400 && e.status < 500,
  });
  const a = res.assets.find((x) => x.kind === "audio");
  if (!a) throw new Error("ElevenLabs returned no audio");
  return a;
}

function voiceDescription(c: CharacterRow): string {
  const v = c.profile.voice;
  return [
    `${v.age} ${v.gender} voice`.replace(/unspecified\s*/i, ""),
    v.accent && v.accent !== "neutral" ? `${v.accent} accent` : "",
    `${v.pitch} pitch, ${v.pace} pace`,
    v.description,
    `Character: ${c.profile.personality}`,
    "Clear studio-quality recording for an animated film.",
  ]
    .filter(Boolean)
    .join(". ")
    .slice(0, 1000);
}

function designText(c: CharacterRow): string {
  const male = /\bmale\b|\bman\b|gentleman/i.test(c.profile.voice.gender);
  return `${male ? "Well, my friend" : "Oh, darling"}, you have no idea what kind of evening this is going to be. Trust me, I always get exactly what I want, and tonight is no exception at all.`;
}

function genderLabel(c: CharacterRow): string | undefined {
  const g = `${c.profile.voice.gender} ${c.profile.voice.description}`.toLowerCase();
  if (/female|woman|feminine|\bshe\b/.test(g)) return "female";
  if (/\bmale\b|\bman\b|masculine|\bhe\b/.test(g)) return "male";
  return undefined;
}

/**
 * Give a character a lasting ElevenLabs voice. Designs one from the character's voice
 * profile and saves it to the account; when the account has no free voice slot, picks
 * a matching library voice instead. Returns the voice id and its sample asset, if any.
 */
export async function ensureElevenVoice(
  c: CharacterRow,
  ctx: { movieId: string; universeId: string; taken: Set<string> },
): Promise<{ voiceId: string; sample?: AssetRow }> {
  const existing = c.profile.voice.elevenlabs_voice_id;
  if (existing) {
    ctx.taken.add(existing);
    return { voiceId: existing };
  }
  const description = voiceDescription(c);
  let voiceId: string | undefined;
  let sample: AssetRow | undefined;
  try {
    const res = await runDirectCall({
      purposeKey: `char:${c.id}:elevenlabs-voice-design:v1`,
      purpose: "voice_design",
      movieId: ctx.movieId,
      universeId: ctx.universeId,
      provider: "elevenlabs",
      model: "elevenlabs/eleven_multilingual_ttv_v2",
      input: { voice_description: description, text: designText(c) },
      estimate: elevenEstimate("eleven_multilingual_v2", designText(c).length * 3),
      costBasis: COST_BASIS,
      outputRole: "voice",
      outputExt: ".mp3",
      produce: async () => {
        const d = await designVoice(description, designText(c));
        const p = d.previews[0];
        if (!p) throw new ElevenLabsError("Voice design returned no previews", 422, "");
        return {
          bytes: Buffer.from(p.audio_base_64, "base64"),
          meta: { generated_voice_id: p.generated_voice_id },
        };
      },
      isPermanentError: (e) => e instanceof ElevenLabsError && e.status >= 400 && e.status < 500,
    });
    sample = res.assets[0];
    const generated = sample?.meta["generated_voice_id"] as string | undefined;
    if (!generated) throw new Error("Designed voice id missing");
    voiceId = await saveDesignedVoice(`Pixa · ${c.name}`, description, generated, {
      pixa_character: c.code,
    });
    await logEvent(ctx.movieId, "characters", `Designed an ElevenLabs voice for ${c.name}`);
  } catch (e) {
    // Only provider problems fall back to a library voice; budget, pause and cancel
    // must stop production as usual.
    if (!(e instanceof ElevenLabsError) && !(e instanceof PredictionFailedError)) throw e;
    const reason =
      e instanceof ElevenLabsError && e.voiceLimit
        ? "no free voice slot on the ElevenLabs account"
        : String((e as Error).message ?? e).slice(0, 200);
    const pool = await listVoices(genderLabel(c) ? { gender: genderLabel(c)! } : {});
    const pick =
      pool.find((v) => v.category === "premade" && !ctx.taken.has(v.voice_id)) ??
      pool.find((v) => !ctx.taken.has(v.voice_id)) ??
      pool[0];
    if (!pick) throw new Error(`No ElevenLabs voice available for ${c.name}: ${reason}`);
    voiceId = pick.voice_id;
    sample = undefined; // the designed preview does not match the library voice
    await logEvent(
      ctx.movieId,
      "characters",
      `Using ElevenLabs library voice "${pick.name}" for ${c.name} (${reason})`,
      { level: "warn" },
    );
  }
  ctx.taken.add(voiceId);
  const sql = await db();
  await sql`update characters set profile = jsonb_set(profile, '{voice,elevenlabs_voice_id}', ${json(voiceId)}), updated_at = now() where id = ${c.id}`;
  return sample ? { voiceId, sample } : { voiceId };
}
