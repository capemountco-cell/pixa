import { getConfig } from "../config";

/**
 * Minimal server-side ElevenLabs client (text-to-speech and voice design).
 * The API key comes from ELEVENLABS_API_KEY and never leaves the server.
 * In mock mode it talks to the ElevenLabs stand-in inside the fake Replicate server.
 */

export const ELEVEN_PREFIX = "elevenlabs/";

export class ElevenLabsError extends Error {
  constructor(
    message: string,
    public status: number,
    public body: string,
  ) {
    super(message);
  }
  /** The account has no free voice slot for another saved voice. */
  get voiceLimit(): boolean {
    return /voice_limit|voice limit|maximum (amount|number) of (custom )?voices|slots?/i.test(
      this.body,
    );
  }
}

function base(): string {
  const c = getConfig();
  if (c.providerMode === "mock") return `${c.replicateApiBase}/elevenlabs`;
  return process.env["ELEVENLABS_API_BASE"] || "https://api.elevenlabs.io";
}

function key(): string | undefined {
  return process.env["ELEVENLABS_API_KEY"] || undefined;
}

/** ElevenLabs can be used: always in mock mode, otherwise when a key is configured. */
export function elevenLabsEnabled(): boolean {
  return getConfig().providerMode === "mock" || !!key();
}

async function call(method: string, p: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { "xi-api-key": key() ?? "mock" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res: Response | undefined;
  let lastErr: unknown;
  // Retry only transport errors and 429/5xx; a 4xx is the caller's to handle.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      res = await fetch(`${base()}${p}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (res.status !== 429 && res.status < 500) break;
      lastErr = new ElevenLabsError(
        `ElevenLabs ${method} ${p}: ${res.status}`,
        res.status,
        await res.text(),
      );
    } catch (e) {
      lastErr = e;
      res = undefined;
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
  if (!res || res.status === 429 || res.status >= 500) throw lastErr;
  if (!res.ok) {
    const text = await res.text();
    throw new ElevenLabsError(
      `ElevenLabs ${method} ${p} failed: ${res.status} ${text.slice(0, 400)}`,
      res.status,
      text,
    );
  }
  return res;
}

export interface TtsRequest {
  voiceId: string;
  text: string;
  modelId: string;
  voiceSettings?: {
    stability?: number;
    similarity_boost?: number;
    style?: number;
    use_speaker_boost?: boolean;
    speed?: number;
  };
  previousText?: string;
  nextText?: string;
  seed?: number;
}

/** Text to speech; returns MP3 bytes (44.1 kHz, 128 kbps). */
export async function textToSpeech(req: TtsRequest): Promise<Buffer> {
  const res = await call(
    "POST",
    `/v1/text-to-speech/${encodeURIComponent(req.voiceId)}?output_format=mp3_44100_128`,
    {
      text: req.text,
      model_id: req.modelId,
      ...(req.voiceSettings ? { voice_settings: req.voiceSettings } : {}),
      ...(req.previousText ? { previous_text: req.previousText } : {}),
      ...(req.nextText ? { next_text: req.nextText } : {}),
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
    },
  );
  return Buffer.from(await res.arrayBuffer());
}

/** Music lengths the ElevenLabs music API accepts. */
export const MUSIC_MIN_MS = 10_000;
export const MUSIC_MAX_MS = 300_000;

/**
 * Compose an instrumental music track; returns MP3 bytes. The music service answers
 * "system busy" (429) at times, so this waits longer between tries than other calls.
 */
export async function composeMusic(req: { prompt: string; lengthMs: number }): Promise<Buffer> {
  const lengthMs = Math.round(Math.min(MUSIC_MAX_MS, Math.max(MUSIC_MIN_MS, req.lengthMs)));
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await call("POST", "/v1/music?output_format=mp3_44100_128", {
        prompt: req.prompt.slice(0, 4000),
        music_length_ms: lengthMs,
        model_id: "music_v1",
        force_instrumental: true,
      });
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (!(e instanceof ElevenLabsError) || e.status !== 429 || attempt >= 5) throw e;
      await new Promise((r) => setTimeout(r, 30_000));
    }
  }
}

export interface VoicePreview {
  generated_voice_id: string;
  audio_base_64: string;
  media_type?: string;
  duration_secs?: number;
}

/** Design candidate voices from a description. `text` must be 100–1000 characters. */
export async function designVoice(
  description: string,
  text: string,
): Promise<{ previews: VoicePreview[]; text: string }> {
  const res = await call("POST", `/v1/text-to-voice/design`, {
    voice_description: description.slice(0, 1000),
    text,
    model_id: "eleven_multilingual_ttv_v2",
  });
  return (await res.json()) as { previews: VoicePreview[]; text: string };
}

/** Save a designed voice to the account (uses a voice slot). */
export async function saveDesignedVoice(
  name: string,
  description: string,
  generatedVoiceId: string,
  labels: Record<string, string> = {},
): Promise<string> {
  const res = await call("POST", `/v1/text-to-voice`, {
    voice_name: name,
    voice_description: description.slice(0, 1000),
    generated_voice_id: generatedVoiceId,
    labels,
  });
  return ((await res.json()) as { voice_id: string }).voice_id;
}

export interface LibraryVoice {
  voice_id: string;
  name: string;
  category?: string;
  labels?: Record<string, string>;
}

/** Voices available to the account (premade and saved), optionally filtered. */
export async function listVoices(
  filter: { gender?: string; age?: string } = {},
): Promise<LibraryVoice[]> {
  const q = new URLSearchParams({ page_size: "100" });
  if (filter.gender) q.set("gender", filter.gender);
  if (filter.age) q.set("age", filter.age);
  const res = await call("GET", `/v2/voices?${q.toString()}`);
  return ((await res.json()) as { voices: LibraryVoice[] }).voices ?? [];
}
