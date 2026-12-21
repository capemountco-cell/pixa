import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import fs from "node:fs/promises";
import { existsSync, createReadStream } from "node:fs";
import path from "node:path";

import { FIXTURES, fixtureFor } from "../replicate/fixtures";
import { signWebhook } from "../replicate/webhooks";
import { ffmpeg, probe, run } from "../media/ffmpeg";
import { fakeLlm } from "./fake-llm";

/**
 * A local stand-in for api.replicate.com implementing the endpoints the studio
 * uses, with the real model schemas captured from Replicate. Outputs are made
 * with FFmpeg (video, images, audio) and a procedural planner (JSON). Used for
 * development and automated tests without spending credits.
 */

interface MockPrediction {
  id: string;
  model: string;
  version: string;
  input: Record<string, unknown>;
  status: "starting" | "processing" | "succeeded" | "failed" | "canceled";
  output: unknown;
  error: string | null;
  metrics?: Record<string, number>;
  webhook?: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  ready_at: number;
}

export interface FakeReplicateOptions {
  port: number;
  dataDir: string;
  webhookSecret?: string;
  /** Multiply simulated latencies (0 = instant). */
  latencyScale?: number;
  /** Fail the first render of every Nth distinct prompt (0 = never). */
  failFirstRenderEvery?: number;
  /** Fail this many of the first language-model predictions with a transient "please retry" error. */
  interruptFirstLlmCalls?: number;
}

export interface FakeReplicate {
  url: string;
  secret: string;
  close: () => Promise<void>;
  stats: () => {
    created: number;
    byModel: Record<string, number>;
    /** ElevenLabs stand-in calls by endpoint (tts, design, save, voices). */
    elevenlabs: Record<string, number>;
  };
}

/** Community (non-official) models: Replicate only accepts them via the version endpoint. */
const NON_OFFICIAL = /^openai\/whisper$/;

const LATENCY: [RegExp, number][] = [
  [/seedance/, 2500],
  [/seedream|flux|image/, 500],
  [/whisper/, 300],
  [/speech|chatterbox|tts/, 300],
  [/audio|music|lyria/, 600],
  [/gemini|gpt|claude|llama/, 200],
];

function familyOf(
  model: string,
): "video" | "image" | "llm" | "tts" | "music" | "whisper" | "unknown" {
  if (/seedance/.test(model)) return "video";
  if (/seedream/.test(model)) return "image";
  if (/whisper/.test(model)) return "whisper";
  if (/speech|chatterbox/.test(model)) return "tts";
  if (/stable-audio|lyria|music/.test(model)) return "music";
  if (/gemini|gpt/.test(model)) return "llm";
  return "unknown";
}

function hash(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

const FONT = [
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
  "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf",
].find((f) => existsSync(f));

function esc(text: string): string {
  return text
    .replace(/\\/g, "")
    .replace(/:/g, "\\:")
    .replace(/'/g, "’")
    .replace(/%/g, "\\%")
    .replace(/,/g, "\\,");
}

function dims(input: Record<string, unknown>, defaults: [number, number]): [number, number] {
  const res = String(input["resolution"] ?? "");
  const base =
    res === "480p"
      ? 480
      : res === "1080p" || res === "4k"
        ? 1080
        : res === "720p"
          ? 720
          : defaults[0];
  const ar = String(input["aspect_ratio"] ?? "9:16");
  const [a, b] =
    ar === "adaptive" || !ar.includes(":")
      ? [9, 16]
      : (ar.split(":").map(Number) as [number, number]);
  if (a <= b) return [base - (base % 2), Math.round((base * b) / a / 2) * 2];
  return [Math.round((base * a) / b / 2) * 2, base - (base % 2)];
}

export async function startFakeReplicate(opts: FakeReplicateOptions): Promise<FakeReplicate> {
  const root = path.join(opts.dataDir, "mock-replicate");
  const filesDir = path.join(root, "files");
  const outDir = path.join(root, "out");
  await fs.mkdir(filesDir, { recursive: true });
  await fs.mkdir(outDir, { recursive: true });
  const statePath = path.join(root, "state.json");
  // Persist the signing secret so a restarted mock keeps validating with the web app's cached copy.
  const secretPath = path.join(root, "webhook-secret.txt");
  const secret =
    opts.webhookSecret ??
    (await fs.readFile(secretPath, "utf8").catch(() => undefined))?.trim() ??
    `whsec_${randomBytes(24).toString("base64")}`;
  await fs.writeFile(secretPath, secret);
  const scale = opts.latencyScale ?? Number(process.env["MOCK_LATENCY_SCALE"] ?? 1);
  const failEvery =
    opts.failFirstRenderEvery ?? Number(process.env["MOCK_FAIL_FIRST_RENDER_EVERY"] ?? 0);
  let interruptLlm = opts.interruptFirstLlmCalls ?? 0;
  const preds = new Map<string, MockPrediction>();
  const versionToModel = new Map<string, string>(
    FIXTURES.map((f) => [`mock-${hash(f.model).slice(0, 16)}`, f.model] as [string, string]),
  );
  const files = new Map<string, { path: string; mime: string }>();
  const seenRenderPrompts = new Map<string, number>();
  let created = 0;
  const byModel: Record<string, number> = {};
  try {
    const saved = JSON.parse(await fs.readFile(statePath, "utf8")) as {
      preds: MockPrediction[];
      files: [string, { path: string; mime: string }][];
    };
    for (const p of saved.preds) preds.set(p.id, p);
    for (const [k, v] of saved.files) files.set(k, v);
  } catch {
    /* fresh state */
  }
  let saving = Promise.resolve();
  const persist = () => {
    saving = saving.then(() =>
      fs
        .writeFile(
          statePath,
          JSON.stringify({ preds: [...preds.values()], files: [...files.entries()] }),
        )
        .catch(() => undefined),
    );
    return saving;
  };
  let base = `http://127.0.0.1:${opts.port}`;
  const generating = new Map<string, Promise<void>>();
  const timers = new Set<NodeJS.Timeout>();

  async function localFileFor(url: string): Promise<string | undefined> {
    const m = url.match(/\/v1\/files\/([^/]+)\/download/);
    if (m) return files.get(m[1]!)?.path;
    const o = url.match(/\/out\/([^/?]+)/);
    if (o) return path.join(outDir, o[1]!);
    return undefined;
  }

  async function produce(p: MockPrediction): Promise<void> {
    const fam = familyOf(p.model);
    const id = p.id;
    const seed = hash(JSON.stringify(p.input));
    if (fam === "llm") {
      if (interruptLlm > 0) {
        interruptLlm--;
        throw new Error("Prediction interrupted; please retry (code: PA)");
      }
      const system = String(p.input["system_instruction"] ?? p.input["system_prompt"] ?? "");
      const prompt = String(p.input["prompt"] ?? "");
      const task = (system + "\n" + prompt).match(/TASK: ([a-z_]+)/)?.[1] ?? "unknown";
      const ctxMatch = prompt.match(/<context>\n([\s\S]*?)\n<\/context>/);
      const ctx = ctxMatch ? (JSON.parse(ctxMatch[1]!) as Record<string, unknown>) : {};
      const json = JSON.stringify(fakeLlm(task, prompt, ctx, seed));
      // Stream-style output: array of string chunks, like Gemini on Replicate.
      p.output = json.match(/[\s\S]{1,400}/g) ?? [json];
      p.metrics = {
        input_token_count: Math.ceil(prompt.length / 4),
        output_token_count: Math.ceil(json.length / 4),
        predict_time: 0.2,
      };
      return;
    }
    if (fam === "video") {
      const prompt = String(p.input["prompt"] ?? "");
      if (failEvery > 0) {
        const key = hash(prompt.replace(/CORRECTIONS FROM REVIEW:[\s\S]*?\n\n/, "")).slice(0, 12);
        const n = seenRenderPrompts.get(key) ?? 0;
        seenRenderPrompts.set(key, n + 1);
        // Deterministic: the first render of every Nth distinct prompt fails.
        if (n === 0 && seenRenderPrompts.size % failEvery === 0)
          throw new Error("E005: mock content filter rejected the request");
      }
      const duration = Math.max(1, Number(p.input["duration"] ?? 5));
      const [w0, h] = dims(p.input, [720, 1280]);
      let w = w0;
      const shot = prompt.match(/SHOT ([A-Z0-9_]+)/)?.[1] ?? "SHOT";
      const action = (prompt.match(/ACTION: ([^\n]+)/)?.[1] ?? "").slice(0, 60);
      const out = path.join(outDir, `${id}.mp4`);
      const args: string[] = [];
      const firstFrame =
        typeof p.input["image"] === "string"
          ? await localFileFor(p.input["image"] as string)
          : undefined;
      const refs = (p.input["reference_images"] as string[] | undefined) ?? [];
      const refFile = refs.length ? await localFileFor(refs[0]!) : undefined;
      let vsrc: string;
      if (firstFrame) {
        const pr = await probe(firstFrame);
        if (String(p.input["aspect_ratio"]) === "adaptive" && pr.width && pr.height) {
          w = Math.round((h * pr.width) / pr.height / 2) * 2;
        }
        args.push("-loop", "1", "-t", String(duration), "-i", firstFrame);
        vsrc = `[0:v]scale=${w * 1.2}:${h * 1.2}:force_original_aspect_ratio=increase,crop=${w * 1.2}:${h * 1.2},zoompan=z='min(zoom+0.0015,1.15)':d=1:s=${w}x${h}:fps=24,format=yuv420p[bg]`;
      } else if (refFile) {
        args.push("-loop", "1", "-t", String(duration), "-i", refFile);
        vsrc = `[0:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=6,eq=brightness=-0.08,zoompan=z='min(zoom+0.001,1.1)':d=1:s=${w}x${h}:fps=24,format=yuv420p[bg]`;
      } else {
        const hue = parseInt(seed.slice(0, 2), 16) * 1.4;
        args.push(
          "-f",
          "lavfi",
          "-t",
          String(duration),
          "-i",
          `gradients=s=${w}x${h}:r=24:speed=0.02:c0=0x${seed.slice(0, 6)}:c1=0x${seed.slice(6, 12)}:seed=${parseInt(seed.slice(0, 6), 16)}`,
        );
        vsrc = `[0:v]hue=h=${hue.toFixed(0)},format=yuv420p[bg]`;
      }
      const draw = FONT
        ? `,drawtext=fontfile=${FONT}:text='${esc(shot)}':x=(w-tw)/2:y=h*0.12:fontsize=${Math.round(h / 22)}:fontcolor=white:borderw=3,drawtext=fontfile=${FONT}:text='${esc(action)}':x=(w-tw)/2:y=h*0.2:fontsize=${Math.round(h / 60)}:fontcolor=white@0.85:borderw=2,drawbox=x='(w-80)/2+sin(t*2)*w/3':y=h*0.78:w=80:h=80:color=gold@0.7:t=fill`
        : "";
      const filters = [`${vsrc}`, `[bg]null${draw}[v]`];
      const wantAudio = p.input["generate_audio"] !== false;
      if (wantAudio) {
        const cues = [...prompt.matchAll(/(\d+(?:\.\d+)?)s–(\d+(?:\.\d+)?)s/g)].map(
          (m) => [Number(m[1]), Number(m[2])] as const,
        );
        const voice = cues.length
          ? cues
              .map(([s, e]) => `between(t,${s},${e})*0.35*sin(2*PI*(180+40*sin(2*PI*3*t))*t)`)
              .join("+")
          : "0";
        args.push(
          "-f",
          "lavfi",
          "-t",
          String(duration),
          "-i",
          `aevalsrc='${voice}+0.01*sin(2*PI*60*t)':s=48000:c=stereo`,
        );
        filters.push(`[1:a]anull[a]`);
      }
      await ffmpeg([
        ...args,
        "-filter_complex",
        filters.join(";"),
        "-map",
        "[v]",
        ...(wantAudio ? ["-map", "[a]", "-c:a", "aac", "-b:a", "128k"] : []),
        "-t",
        String(duration),
        "-r",
        "24",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "30",
        "-pix_fmt",
        "yuv420p",
        out,
      ]);
      p.output = `${base}/out/${id}.mp4`;
      p.metrics = { predict_time: 2.5, video_output_duration_seconds: duration };
      return;
    }
    if (fam === "image") {
      const ar = String(p.input["aspect_ratio"] ?? "1:1");
      const [w, h] =
        ar === "9:16"
          ? [720, 1280]
          : ar === "3:4"
            ? [768, 1024]
            : ar === "16:9"
              ? [1280, 720]
              : [1024, 1024];
      const prompt = String(p.input["prompt"] ?? "");
      const label = prompt.split(/[.:]/)[0]!.slice(0, 48);
      const refs = (p.input["image_input"] as string[] | undefined) ?? [];
      const refFile = refs.length ? await localFileFor(refs[0]!) : undefined;
      const out = path.join(outDir, `${id}.jpg`);
      const draw = FONT
        ? `,drawtext=fontfile=${FONT}:text='${esc(label)}':x=(w-tw)/2:y=h*0.88:fontsize=${Math.round(h / 34)}:fontcolor=white:borderw=3`
        : "";
      if (refFile) {
        await ffmpeg([
          "-i",
          refFile,
          "-vf",
          `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},eq=saturation=1.1${draw}`,
          "-frames:v",
          "1",
          "-q:v",
          "3",
          out,
        ]);
      } else {
        await ffmpeg([
          "-f",
          "lavfi",
          "-i",
          `gradients=s=${w}x${h}:c0=0x${seed.slice(0, 6)}:c1=0x${seed.slice(6, 12)}:seed=1`,
          "-vf",
          `format=yuv420p${draw}`,
          "-frames:v",
          "1",
          "-q:v",
          "3",
          out,
        ]);
      }
      p.output = [`${base}/out/${id}.jpg`];
      p.metrics = { predict_time: 0.5, image_output_count: 1 };
      return;
    }
    if (fam === "tts") {
      const text = String(p.input["text"] ?? p.input["prompt"] ?? "");
      const words = text.split(/\s+/).filter(Boolean).length;
      const dur = Math.max(0.8, words / 2.6);
      const f = 150 + (parseInt(hash(String(p.input["voice_id"] ?? "v")).slice(0, 2), 16) % 120);
      const out = path.join(outDir, `${id}.mp3`);
      await ffmpeg([
        "-f",
        "lavfi",
        "-t",
        dur.toFixed(2),
        "-i",
        `aevalsrc='0.4*sin(2*PI*(${f}+30*sin(2*PI*4*t))*t)*(0.6+0.4*sin(2*PI*2.5*t))':s=44100`,
        "-metadata",
        `comment=${text.slice(0, 200)}`,
        "-c:a",
        "libmp3lame",
        "-b:a",
        "96k",
        out,
      ]);
      p.output = `${base}/out/${id}.mp3`;
      p.metrics = { predict_time: 0.3 };
      return;
    }
    if (fam === "music") {
      const dur = Math.max(1, Number(p.input["duration"] ?? 30));
      const out = path.join(outDir, `${id}.mp3`);
      const short = dur <= 4;
      const expr = short
        ? `0.5*sin(2*PI*(900-700*t/${dur})*t)*exp(-2*t)`
        : `0.12*sin(2*PI*261.6*t)*(0.6+0.4*sin(2*PI*0.5*t))+0.09*sin(2*PI*329.6*t)+0.07*sin(2*PI*392*t)*(0.5+0.5*sin(2*PI*3*t))`;
      await ffmpeg([
        "-f",
        "lavfi",
        "-t",
        String(dur),
        "-i",
        `aevalsrc='${expr}':s=44100:c=stereo`,
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        out,
      ]);
      p.output = `${base}/out/${id}.mp3`;
      p.metrics = { predict_time: 0.6 };
      return;
    }
    if (fam === "whisper") {
      const audioUrl = String(p.input["audio"] ?? "");
      const local = await localFileFor(audioUrl);
      const segments: { id: number; start: number; end: number; text: string }[] = [];
      if (local) {
        const pr = await probe(local);
        const { stderr } = await run("ffmpeg", [
          "-hide_banner",
          "-nostdin",
          "-i",
          local,
          "-af",
          "silencedetect=n=-30dB:d=0.25",
          "-f",
          "null",
          "-",
        ]);
        const starts = [...stderr.matchAll(/silence_start: ([0-9.]+)/g)].map((m) => Number(m[1]));
        const ends = [...stderr.matchAll(/silence_end: ([0-9.]+)/g)].map((m) => Number(m[1]));
        let cursor = 0;
        const speech: [number, number][] = [];
        for (let i = 0; i < starts.length; i++) {
          if (starts[i]! - cursor > 0.3) speech.push([cursor, starts[i]!]);
          cursor = ends[i] ?? pr.duration;
        }
        if (pr.duration - cursor > 0.3) speech.push([cursor, pr.duration]);
        speech.forEach(([s, e], i) =>
          segments.push({
            id: i,
            start: Number(s.toFixed(2)),
            end: Number(e.toFixed(2)),
            text: "[speech]",
          }),
        );
      }
      p.output = {
        detected_language: "english",
        transcription: segments.map((s) => s.text).join(" "),
        segments,
        translation: null,
        txt_file: null,
        srt_file: null,
      };
      p.metrics = { predict_time: 0.3 };
      return;
    }
    throw new Error(`Mock provider has no generator for ${p.model}`);
  }

  async function complete(p: MockPrediction): Promise<void> {
    if (p.status === "succeeded" || p.status === "failed" || p.status === "canceled") return;
    let job = generating.get(p.id);
    if (!job) {
      job = (async () => {
        try {
          p.status = "processing";
          p.started_at = new Date().toISOString();
          await produce(p);
          if ((p.status as string) !== "canceled") p.status = "succeeded";
        } catch (e) {
          if ((p.status as string) !== "canceled") {
            p.status = "failed";
            p.error = e instanceof Error ? e.message : String(e);
          }
        }
        p.completed_at = new Date().toISOString();
        await persist();
        if (p.webhook) await sendWebhook(p).catch(() => undefined);
      })();
      generating.set(p.id, job);
    }
    await job;
  }

  async function sendWebhook(p: MockPrediction): Promise<void> {
    const body = JSON.stringify(view(p));
    const wid = `msg_${randomUUID()}`;
    const ts = String(Math.floor(Date.now() / 1000));
    await fetch(p.webhook!, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": wid,
        "webhook-timestamp": ts,
        "webhook-signature": signWebhook(secret, wid, ts, body),
      },
      body,
    });
  }

  function view(p: MockPrediction) {
    const { ready_at: _r, webhook: _w, ...rest } = p;
    return {
      ...rest,
      logs: "",
      urls: {
        get: `${base}/v1/predictions/${p.id}`,
        cancel: `${base}/v1/predictions/${p.id}/cancel`,
      },
    };
  }

  function arm(p: MockPrediction) {
    const t = setTimeout(
      () => {
        timers.delete(t);
        void complete(p);
      },
      Math.max(0, p.ready_at - Date.now()),
    );
    timers.add(t);
  }
  for (const p of preds.values()) if (p.status === "starting" || p.status === "processing") arm(p);

  async function readBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  // ── ElevenLabs stand-in (same server, under /elevenlabs) ──
  const eleven: Record<string, number> = {};
  const savedVoices: {
    voice_id: string;
    name: string;
    category: string;
    labels: Record<string, string>;
  }[] = [];
  const voiceLimit = Number(process.env["MOCK_ELEVENLABS_VOICE_LIMIT"] ?? 10);
  const LIBRARY = [
    { voice_id: "mock-lib-f1", name: "Aria", category: "premade", labels: { gender: "female" } },
    { voice_id: "mock-lib-f2", name: "Bella", category: "premade", labels: { gender: "female" } },
    { voice_id: "mock-lib-m1", name: "Adam", category: "premade", labels: { gender: "male" } },
    { voice_id: "mock-lib-m2", name: "Bruno", category: "premade", labels: { gender: "male" } },
  ];
  async function speechMp3(text: string, voice: string, file: string): Promise<void> {
    const words = text.split(/\s+/).filter(Boolean).length;
    const dur = Math.max(0.8, words / 2.6);
    const f = 150 + (parseInt(hash(voice).slice(0, 2), 16) % 120);
    await ffmpeg([
      "-f",
      "lavfi",
      "-t",
      dur.toFixed(2),
      "-i",
      `aevalsrc='0.4*sin(2*PI*(${f}+30*sin(2*PI*4*t))*t)*(0.6+0.4*sin(2*PI*2.5*t))':s=44100`,
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      file,
    ]);
  }
  async function handleElevenLabs(
    req: IncomingMessage,
    res: ServerResponse,
    parts: string[],
    url: URL,
  ): Promise<void> {
    if (!req.headers["xi-api-key"]) return send(res, 401, { detail: "missing xi-api-key" });
    const [, ver, a, b] = parts; // elevenlabs, v1|v2, ...
    const body = req.method === "POST" ? JSON.parse((await readBody(req)).toString() || "{}") : {};
    const tmp = path.join(outDir, `el-${randomBytes(6).toString("hex")}.mp3`);
    if (req.method === "POST" && ver === "v1" && a === "text-to-speech" && b) {
      eleven["tts"] = (eleven["tts"] ?? 0) + 1;
      const known =
        LIBRARY.some((v) => v.voice_id === b) || savedVoices.some((v) => v.voice_id === b);
      if (!known) return send(res, 404, { detail: { status: "voice_not_found" } });
      if (!String(body.text ?? "").trim()) return send(res, 400, { detail: "text required" });
      await speechMp3(String(body.text), b, tmp);
      res.writeHead(200, { "content-type": "audio/mpeg" });
      createReadStream(tmp).pipe(res);
      return;
    }
    if (req.method === "POST" && ver === "v1" && a === "text-to-voice" && b === "design") {
      eleven["design"] = (eleven["design"] ?? 0) + 1;
      const text = String(body.text ?? "");
      if (text.length < 100 || text.length > 1000)
        return send(res, 422, { detail: "text must be 100-1000 characters" });
      if (!body.voice_description) return send(res, 422, { detail: "voice_description required" });
      const id = `gen-${hash(String(body.voice_description)).slice(0, 12)}`;
      await speechMp3(text, id, tmp);
      const audio = (await fs.readFile(tmp)).toString("base64");
      return send(res, 200, {
        text,
        previews: [0, 1, 2].map((i) => ({
          generated_voice_id: `${id}-${i}`,
          audio_base_64: audio,
          media_type: "audio/mpeg",
          duration_secs: 5,
        })),
      });
    }
    if (req.method === "POST" && ver === "v1" && a === "text-to-voice" && !b) {
      eleven["save"] = (eleven["save"] ?? 0) + 1;
      if (savedVoices.length >= voiceLimit)
        return send(res, 400, {
          detail: {
            status: "voice_limit_reached",
            message: "You have reached your maximum amount of custom voices",
          },
        });
      const v = {
        voice_id: `mock-voice-${hash(String(body.generated_voice_id)).slice(0, 10)}`,
        name: String(body.voice_name),
        category: "generated",
        labels: (body.labels ?? {}) as Record<string, string>,
      };
      savedVoices.push(v);
      return send(res, 200, v);
    }
    if (req.method === "POST" && ver === "v1" && a === "music" && !b) {
      eleven["music"] = (eleven["music"] ?? 0) + 1;
      const ms = Number(body.music_length_ms);
      if (!String(body.prompt ?? "").trim()) return send(res, 422, { detail: "prompt required" });
      if (!(ms >= 10_000 && ms <= 300_000))
        return send(res, 422, { detail: "music_length_ms must be 10000-300000" });
      await ffmpeg([
        "-f",
        "lavfi",
        "-t",
        (ms / 1000).toFixed(2),
        "-i",
        "aevalsrc='0.2*sin(2*PI*220*t)+0.15*sin(2*PI*330*t)':s=44100",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        tmp,
      ]);
      res.writeHead(200, { "content-type": "audio/mpeg" });
      createReadStream(tmp).pipe(res);
      return;
    }
    if (req.method === "GET" && ver === "v2" && a === "voices") {
      eleven["voices"] = (eleven["voices"] ?? 0) + 1;
      const g = url.searchParams.get("gender");
      const all = [...savedVoices, ...LIBRARY].filter((v) => !g || v.labels["gender"] === g);
      return send(res, 200, { voices: all, has_more: false, total_count: all.length });
    }
    return send(res, 404, { detail: "not found" });
  }

  function send(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", base);
      const parts = url.pathname.split("/").filter(Boolean);
      if (req.method === "GET" && parts[0] === "out" && parts[1]) {
        const file = path.join(outDir, path.basename(parts[1]));
        if (!existsSync(file)) return send(res, 404, { detail: "not found" });
        res.writeHead(200);
        createReadStream(file).pipe(res);
        return;
      }
      if (parts[0] === "elevenlabs") return await handleElevenLabs(req, res, parts, url);
      if (parts[0] !== "v1") return send(res, 404, { detail: "not found" });
      // GET /v1/models/{owner}/{name}
      if (req.method === "GET" && parts[1] === "models" && parts.length === 4) {
        const fx = fixtureFor(`${parts[2]}/${parts[3]}`);
        if (!fx) return send(res, 404, { detail: "Model not found" });
        return send(res, 200, {
          owner: parts[2],
          name: parts[3],
          latest_version: {
            id: `mock-${hash(fx.model).slice(0, 16)}`,
            openapi_schema: {
              components: { schemas: { Input: fx.input_schema, Output: fx.output_schema } },
            },
          },
        });
      }
      // POST /v1/models/{owner}/{name}/predictions (official models only, as on Replicate)
      // POST /v1/predictions {version} (any model, by version id)
      const officialCreate =
        req.method === "POST" && parts[1] === "models" && parts[4] === "predictions";
      const versionCreate =
        req.method === "POST" && parts[1] === "predictions" && parts.length === 2;
      if (officialCreate || versionCreate) {
        let model: string;
        let rawBody: Buffer | undefined;
        if (officialCreate) {
          model = `${parts[2]}/${parts[3]}`;
          if (NON_OFFICIAL.test(model)) return send(res, 404, { detail: "Not found." });
        } else {
          rawBody = await readBody(req);
          const v = (JSON.parse(rawBody.toString() || "{}") as { version?: string }).version;
          const m = v ? versionToModel.get(v) : undefined;
          if (!m) return send(res, 422, { detail: "Invalid version or not permitted" });
          model = m;
        }
        const fx = fixtureFor(model);
        if (!fx) return send(res, 404, { detail: "Model not found" });
        const body = JSON.parse((rawBody ?? (await readBody(req))).toString() || "{}") as {
          input?: Record<string, unknown>;
          webhook?: string;
        };
        const props = (fx.input_schema as { properties: Record<string, unknown> }).properties;
        const unknown = Object.keys(body.input ?? {}).filter((k) => !(k in props));
        if (unknown.length)
          return send(res, 422, {
            detail: [
              { loc: ["body", "input", unknown[0]], msg: "unexpected input", type: "value_error" },
            ],
          });
        const lat = (LATENCY.find(([re]) => re.test(model))?.[1] ?? 300) * scale;
        const p: MockPrediction = {
          id: randomBytes(13).toString("hex").slice(0, 26),
          model,
          version: `mock-${hash(model).slice(0, 16)}`,
          input: body.input ?? {},
          status: "starting",
          output: null,
          error: null,
          ...(body.webhook ? { webhook: body.webhook } : {}),
          created_at: new Date().toISOString(),
          started_at: null,
          completed_at: null,
          ready_at: Date.now() + lat,
        };
        preds.set(p.id, p);
        created++;
        byModel[model] = (byModel[model] ?? 0) + 1;
        await persist();
        arm(p);
        return send(res, 201, view(p));
      }
      if (req.method === "GET" && parts[1] === "predictions" && parts.length === 2) {
        const all = [...preds.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
        const cursor = Number(url.searchParams.get("cursor") ?? 0);
        const page = all.slice(cursor, cursor + 100);
        return send(res, 200, {
          next: cursor + 100 < all.length ? `${base}/v1/predictions?cursor=${cursor + 100}` : null,
          previous: null,
          results: page.map(view),
        });
      }
      if (req.method === "GET" && parts[1] === "predictions" && parts[2]) {
        const p = preds.get(parts[2]);
        if (!p) return send(res, 404, { detail: "Not found" });
        if (Date.now() >= p.ready_at && p.status !== "canceled") await complete(p);
        return send(res, 200, view(p));
      }
      if (req.method === "POST" && parts[1] === "predictions" && parts[3] === "cancel") {
        const p = preds.get(parts[2]!);
        if (!p) return send(res, 404, { detail: "Not found" });
        if (p.status === "starting" || p.status === "processing") {
          p.status = "canceled";
          p.completed_at = new Date().toISOString();
          await persist();
        }
        return send(res, 200, view(p));
      }
      if (req.method === "POST" && parts[1] === "files") {
        const raw = await readBody(req);
        const form = await new Request(`${base}/v1/files`, {
          method: "POST",
          headers: { "content-type": String(req.headers["content-type"]) },
          body: new Uint8Array(raw),
        }).formData();
        const content = form.get("content");
        if (!(content instanceof Blob)) return send(res, 400, { detail: "content missing" });
        const id = randomBytes(12).toString("hex");
        const name = (content as File).name || "file.bin";
        const dest = path.join(filesDir, `${id}${path.extname(name)}`);
        await fs.writeFile(dest, Buffer.from(await content.arrayBuffer()));
        files.set(id, { path: dest, mime: content.type });
        await persist();
        return send(res, 201, {
          id,
          name,
          content_type: content.type,
          size: content.size,
          urls: { get: `${base}/v1/files/${id}/download` },
        });
      }
      if (req.method === "GET" && parts[1] === "files" && parts[3] === "download") {
        const f = files.get(parts[2]!);
        if (!f) return send(res, 404, { detail: "Not found" });
        res.writeHead(200, { "content-type": f.mime });
        createReadStream(f.path).pipe(res);
        return;
      }
      if (req.method === "GET" && parts[1] === "webhooks") return send(res, 200, { key: secret });
      return send(res, 404, { detail: "not found" });
    } catch (e) {
      send(res, 500, { detail: e instanceof Error ? e.message : String(e) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (addr && typeof addr === "object") base = `http://127.0.0.1:${addr.port}`;

  return {
    url: base,
    secret,
    stats: () => ({ created, byModel: { ...byModel }, elevenlabs: { ...eleven } }),
    close: async () => {
      for (const t of timers) clearTimeout(t);
      await Promise.allSettled([...generating.values()]);
      await persist();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

export const MOCK_MODELS = FIXTURES.map((f) => f.model);
