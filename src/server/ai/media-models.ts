import type { AssetRow } from "../assets";
import { ElevenLabsError, ELEVEN_PREFIX, composeMusic } from "../elevenlabs/client";
import { PredictionFailedError, runDirectCall, runPrediction } from "../predictions";
import { SAFER_RETRY, isContentRejection } from "../pipeline/prompts";
import { elevenMusicEstimate, elevenSpeech, isElevenModel } from "./voices";
import { providerUrl } from "../provider-files";
import { estimate } from "../replicate/pricing";
import { describedLimit, getModelSchema, validateInput } from "../replicate/schema-registry";

interface CallBase {
  purposeKey: string;
  movieId?: string | null;
  universeId?: string | null;
  onWait?: () => Promise<boolean | void>;
}

// ---------------------------------------------------------------------------
// Images (character sheets, keyframes, locations, props)
// ---------------------------------------------------------------------------

export async function generateImage(
  opts: CallBase & {
    model: string;
    prompt: string;
    refs: AssetRow[];
    aspectRatio: string;
    role: string;
  },
): Promise<AssetRow> {
  const info = await getModelSchema(opts.model);
  const p = info.input.properties;
  const input: Record<string, unknown> = { prompt: opts.prompt };
  const refKey = ["image_input", "reference_images", "input_images", "image"].find((k) => k in p);
  if (refKey && opts.refs.length) {
    const max = describedLimit(p[refKey]?.description).maxItems ?? 4;
    const urls: string[] = [];
    for (const a of opts.refs.slice(0, max)) urls.push(await providerUrl(a));
    input[refKey] = p[refKey]?.type === "array" ? urls : urls[0];
  }
  const ars = (p["aspect_ratio"]?.enum as string[] | undefined) ?? [];
  if (ars.includes(opts.aspectRatio)) input["aspect_ratio"] = opts.aspectRatio;
  if ((p["size"]?.enum as string[] | undefined)?.includes("2K")) input["size"] = "2K";
  if ("sequential_image_generation" in p) input["sequential_image_generation"] = "disabled";
  if ("max_images" in p) input["max_images"] = 1;
  const checked = validateInput(info.input, input);
  if (checked.errors.length) throw new Error(`Invalid image input: ${checked.errors.join("; ")}`);
  const est = await estimate(opts.model, { image_output_count: 1, predict_time_seconds: 20 });
  const run = (purposeKey: string, input: Record<string, unknown>) =>
    runPrediction({
      purposeKey,
      purpose: "image",
      movieId: opts.movieId ?? null,
      universeId: opts.universeId ?? null,
      model: opts.model,
      input,
      estimate: est,
      outputMode: "files",
      outputRole: opts.role,
      outputExt: ".jpg",
      ...(opts.onWait ? { onWait: opts.onWait } : {}),
    });
  let res;
  try {
    res = await run(opts.purposeKey, checked.input);
  } catch (e) {
    // One toned-down retry when the provider's content filter rejects the image.
    if (!(e instanceof PredictionFailedError) || !isContentRejection(e.message)) throw e;
    res = await run(`${opts.purposeKey}:safer`, {
      ...checked.input,
      prompt: `${SAFER_RETRY} ${String(checked.input["prompt"] ?? "")}`,
    });
  }
  const img = res.assets.find((a) => a.kind === "image");
  if (!img) throw new Error(`Image model ${opts.model} returned no image`);
  return img;
}

// ---------------------------------------------------------------------------
// Speech
// ---------------------------------------------------------------------------

export const MINIMAX_VOICES = {
  female: [
    "English_Graceful_Lady",
    "English_ConfidentWoman",
    "English_PlayfulGirl",
    "English_Wiselady",
  ],
  male: [
    "English_Deep-VoicedGentleman",
    "English_magnetic_voiced_man",
    "English_ManWithDeepVoice",
    "English_Trustworth_Man",
  ],
};

export async function synthesizeSpeech(
  opts: CallBase & {
    model: string;
    text: string;
    voiceId?: string;
    voiceSample?: AssetRow;
    emotion?: string;
    role: string;
  },
): Promise<AssetRow> {
  if (isElevenModel(opts.model)) {
    if (!opts.voiceId) throw new Error("ElevenLabs speech needs a voice id");
    return elevenSpeech({
      model: opts.model,
      voiceId: opts.voiceId,
      text: opts.text,
      role: opts.role,
      purposeKey: opts.purposeKey,
      movieId: opts.movieId ?? null,
      universeId: opts.universeId ?? null,
    });
  }
  const info = await getModelSchema(opts.model);
  const p = info.input.properties;
  const input: Record<string, unknown> = {};
  const textKey = ["text", "prompt"].find((k) => k in p) ?? "text";
  input[textKey] = opts.text;
  if ("voice_id" in p && opts.voiceId) input["voice_id"] = opts.voiceId;
  if ("emotion" in p && opts.emotion) {
    const allowed = (p["emotion"]?.enum as string[] | undefined) ?? [];
    input["emotion"] = allowed.includes(opts.emotion) ? opts.emotion : "auto";
  }
  const sampleKey = ["audio_prompt", "reference_audio", "speaker_audio"].find((k) => k in p);
  if (sampleKey && opts.voiceSample) input[sampleKey] = await providerUrl(opts.voiceSample);
  if ("audio_format" in p) input["audio_format"] = "mp3";
  if ("sample_rate" in p && (p["sample_rate"]?.enum as number[] | undefined)?.includes(44100))
    input["sample_rate"] = 44100;
  const checked = validateInput(info.input, input);
  if (checked.errors.length) throw new Error(`Invalid speech input: ${checked.errors.join("; ")}`);
  const res = await runPrediction({
    purposeKey: opts.purposeKey,
    purpose: "speech",
    movieId: opts.movieId ?? null,
    universeId: opts.universeId ?? null,
    model: opts.model,
    input: checked.input,
    estimate: await estimate(opts.model, {
      token_input_count: opts.text.length,
      character_input_count: opts.text.length,
      predict_time_seconds: 10,
    }),
    outputMode: "files",
    outputRole: opts.role,
    outputExt: ".mp3",
    ...(opts.onWait ? { onWait: opts.onWait } : {}),
  });
  const a = res.assets.find((x) => x.kind === "audio");
  if (!a) throw new Error(`Speech model ${opts.model} returned no audio`);
  return a;
}

// ---------------------------------------------------------------------------
// Music & sound effects
// ---------------------------------------------------------------------------

export async function generateAudioClip(
  opts: CallBase & {
    model: string;
    prompt: string;
    seconds: number;
    role: string;
    negative?: string;
  },
): Promise<AssetRow> {
  if (isElevenModel(opts.model)) return elevenMusic(opts);
  const info = await getModelSchema(opts.model);
  const p = info.input.properties;
  const input: Record<string, unknown> = { prompt: opts.prompt };
  if ("duration" in p) {
    const max = p["duration"]?.maximum ?? 190;
    input["duration"] = Math.max(1, Math.min(max, Math.ceil(opts.seconds)));
  }
  if ("negative_prompt" in p && opts.negative) input["negative_prompt"] = opts.negative;
  if ("output_format" in p && (p["output_format"]?.enum as string[] | undefined)?.includes("mp3"))
    input["output_format"] = "mp3";
  if ("lyrics" in p) input["lyrics"] = "[instrumental]\n[intro]\n[outro]";
  const checked = validateInput(info.input, input);
  if (checked.errors.length) throw new Error(`Invalid audio input: ${checked.errors.join("; ")}`);
  const res = await runPrediction({
    purposeKey: opts.purposeKey,
    purpose: opts.role,
    movieId: opts.movieId ?? null,
    universeId: opts.universeId ?? null,
    model: opts.model,
    input: checked.input,
    estimate: await estimate(opts.model, {
      audio_output_count: 1,
      audio_output_duration_seconds: opts.seconds,
      predict_time_seconds: 30,
    }),
    outputMode: "files",
    outputRole: opts.role,
    ...(opts.onWait ? { onWait: opts.onWait } : {}),
  });
  const a = res.assets.find((x) => x.kind === "audio");
  if (!a) throw new Error(`Audio model ${opts.model} returned no audio`);
  return a;
}

/**
 * ElevenLabs music, e.g. "elevenlabs/music_v1". Always instrumental. The estimate is the
 * API list price per minute; a subscription bills credits instead, as the ledger says.
 */
async function elevenMusic(
  opts: CallBase & { model: string; prompt: string; seconds: number; role: string },
): Promise<AssetRow> {
  const lengthMs = Math.round(opts.seconds * 1000);
  const res = await runDirectCall({
    purposeKey: opts.purposeKey,
    purpose: opts.role,
    movieId: opts.movieId ?? null,
    universeId: opts.universeId ?? null,
    provider: "elevenlabs",
    model: opts.model,
    input: {
      prompt: opts.prompt,
      music_length_ms: lengthMs,
      model_id: opts.model.slice(ELEVEN_PREFIX.length),
    },
    estimate: elevenMusicEstimate(opts.seconds),
    costBasis: "minutes × ElevenLabs music list price (estimate; plans bill credits)",
    outputRole: opts.role,
    outputExt: ".mp3",
    produce: () => composeMusic({ prompt: opts.prompt, lengthMs }),
    isPermanentError: (e) =>
      e instanceof ElevenLabsError && e.status >= 400 && e.status < 500 && e.status !== 429,
  });
  const a = res.assets.find((x) => x.kind === "audio");
  if (!a) throw new Error("ElevenLabs returned no music");
  return a;
}

// ---------------------------------------------------------------------------
// Transcription
// ---------------------------------------------------------------------------

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export async function transcribe(
  opts: CallBase & { model: string; audio: AssetRow; language?: string },
): Promise<{ text: string; language: string; segments: TranscriptSegment[] }> {
  const info = await getModelSchema(opts.model);
  const p = info.input.properties;
  const input: Record<string, unknown> = { audio: await providerUrl(opts.audio) };
  if ("language" in p && opts.language) input["language"] = opts.language;
  if ("timestamp" in p) input["timestamp"] = "chunk";
  const checked = validateInput(info.input, input);
  const res = await runPrediction({
    purposeKey: opts.purposeKey,
    purpose: "transcription",
    movieId: opts.movieId ?? null,
    universeId: opts.universeId ?? null,
    model: opts.model,
    input: checked.input,
    estimate: await estimate(opts.model, {
      predict_time_seconds: Math.max(10, (opts.audio.duration_s ?? 60) / 4),
    }),
    outputMode: "text",
    ...(opts.onWait ? { onWait: opts.onWait } : {}),
  });
  const raw = res.raw as Record<string, unknown> | null;
  const segs: TranscriptSegment[] = [];
  const list = (raw?.["segments"] ?? raw?.["chunks"]) as unknown[] | undefined;
  for (const s of list ?? []) {
    const o = s as Record<string, unknown>;
    const ts = o["timestamp"] as [number, number] | undefined;
    const start = Number(o["start"] ?? ts?.[0] ?? 0);
    const end = Number(o["end"] ?? ts?.[1] ?? start);
    const text = String(o["text"] ?? "").trim();
    if (text) segs.push({ start, end, text });
  }
  return {
    text:
      typeof raw?.["transcription"] === "string"
        ? (raw["transcription"] as string)
        : String(raw?.["text"] ?? res.text),
    language: String(raw?.["detected_language"] ?? opts.language ?? "unknown"),
    segments: segs,
  };
}
