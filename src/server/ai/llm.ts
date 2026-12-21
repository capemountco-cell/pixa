import { z } from "zod";

import { assetPath, createAssetFromFile, type AssetRow } from "../assets";
import { contactSheet } from "../media/ffmpeg";
import { runPrediction } from "../predictions";
import { providerUrl } from "../provider-files";
import { approxTokens, estimate } from "../replicate/pricing";
import { workDir } from "../storage";
import { getModelSchema, validateInput, type InputSchema } from "../replicate/schema-registry";

/**
 * Structured-output calls to a Replicate-hosted language / multimodal model.
 * The model's input keys are discovered from its live schema, so the same code
 * drives Gemini, GPT or any model exposing a prompt + system + media inputs.
 */

export interface LlmCapabilities {
  promptKey: string;
  systemKey?: string;
  imagesKey?: string;
  imagesIsArray: boolean;
  videosKey?: string;
  audioKey?: string;
  maxTokensKey?: string;
  temperatureKey?: string;
  thinkingKey?: string;
  maxImages: number;
}

export function llmCapabilities(schema: InputSchema): LlmCapabilities {
  const p = schema.properties;
  const pick = (...keys: string[]) => keys.find((k) => k in p);
  const imagesKey = pick("images", "image_input", "image");
  const lim = imagesKey ? /max (\d+) images/i.exec(p[imagesKey]?.description ?? "") : null;
  return {
    promptKey: pick("prompt", "text", "input") ?? "prompt",
    ...(pick("system_instruction", "system_prompt", "system")
      ? { systemKey: pick("system_instruction", "system_prompt", "system")! }
      : {}),
    ...(imagesKey ? { imagesKey } : {}),
    imagesIsArray: imagesKey ? p[imagesKey]?.type === "array" : false,
    ...(pick("videos", "video") ? { videosKey: pick("videos", "video")! } : {}),
    ...(pick("audio") ? { audioKey: "audio" } : {}),
    ...(pick("max_output_tokens", "max_completion_tokens", "max_tokens")
      ? { maxTokensKey: pick("max_output_tokens", "max_completion_tokens", "max_tokens")! }
      : {}),
    ...(pick("temperature") ? { temperatureKey: "temperature" } : {}),
    ...(pick("thinking_level") ? { thinkingKey: "thinking_level" } : {}),
    maxImages: lim
      ? Number(lim[1])
      : imagesKey && p[imagesKey]?.type === "array"
        ? 10
        : imagesKey
          ? 1
          : 0,
  };
}

export interface GenerateJsonOptions<T> {
  task: string;
  model: string;
  system: string;
  prompt: string;
  /** Machine-readable context block appended to the prompt. */
  context?: unknown;
  schema: z.ZodType<T>;
  images?: AssetRow[];
  videos?: AssetRow[];
  audio?: AssetRow;
  purposeKey: string;
  movieId?: string | null;
  universeId?: string | null;
  maxRepairs?: number;
  temperature?: number;
  maxOutputTokens?: number;
  onWait?: () => Promise<boolean | void>;
}

export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1]! : text;
  const start = candidate.search(/[[{]/);
  if (start < 0) throw new Error("Model returned no JSON");
  const open = candidate[start]!;
  const close = open === "{" ? "}" : "]";
  const end = candidate.lastIndexOf(close);
  if (end <= start) throw new Error("Model returned truncated JSON");
  return JSON.parse(candidate.slice(start, end + 1));
}

function schemaText(schema: z.ZodType): string {
  try {
    return JSON.stringify(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }));
  } catch {
    return "(schema unavailable)";
  }
}

export async function generateJson<T>(opts: GenerateJsonOptions<T>): Promise<T> {
  const info = await getModelSchema(opts.model);
  const caps = llmCapabilities(info.input);

  const images = [...(opts.images ?? [])];
  const videos = [...(opts.videos ?? [])];
  // Models without native video input get contact sheets instead.
  if (videos.length && !caps.videosKey) {
    for (const v of videos) {
      const out = `${await workDir("sheets")}/${v.id}.jpg`;
      await contactSheet(await assetPath(v), out, 9, 3);
      images.push(
        await createAssetFromFile({
          filePath: out,
          filename: `${v.id}-sheet.jpg`,
          role: "contact_sheet",
          movieId: v.movie_id,
          universeId: v.universe_id,
          dedupe: true,
        }),
      );
    }
    videos.length = 0;
  }
  const usedImages = images.slice(0, caps.maxImages);

  const system = `${opts.system}\n\nTASK: ${opts.task}\nRespond with a single JSON value only — no prose, no markdown fences. It must validate against this JSON Schema:\n${schemaText(opts.schema)}`;
  const basePrompt =
    opts.prompt +
    (opts.context !== undefined
      ? `\n\n<context>\n${JSON.stringify(opts.context)}\n</context>`
      : "") +
    (usedImages.length ? `\n\nAttached images are numbered from 0 in the order given.` : "");

  const media: Record<string, unknown> = {};
  if (caps.imagesKey && usedImages.length) {
    const urls = [];
    for (const a of usedImages) urls.push(await providerUrl(a));
    media[caps.imagesKey] = caps.imagesIsArray ? urls : urls[0];
  }
  if (caps.videosKey && videos.length) {
    const urls = [];
    for (const a of videos) urls.push(await providerUrl(a));
    media[caps.videosKey] = urls;
  }
  if (caps.audioKey && opts.audio) media[caps.audioKey] = await providerUrl(opts.audio);

  let lastError = "";
  let lastText = "";
  const repairs = opts.maxRepairs ?? 2;
  for (let round = 0; round <= repairs; round++) {
    const prompt =
      round === 0
        ? basePrompt
        : `${basePrompt}\n\nYour previous answer was invalid.\nErrors:\n${lastError}\n\nPrevious answer:\n${lastText.slice(0, 30000)}\n\nReturn the corrected, complete JSON.`;
    const input: Record<string, unknown> = {
      [caps.promptKey]: caps.systemKey ? prompt : `${system}\n\n${prompt}`,
      ...media,
    };
    if (caps.systemKey) input[caps.systemKey] = system;
    if (caps.temperatureKey) input[caps.temperatureKey] = opts.temperature ?? 0.8;
    if (caps.maxTokensKey) input[caps.maxTokensKey] = opts.maxOutputTokens ?? 32000;
    if (caps.thinkingKey) input[caps.thinkingKey] = "low";
    const checked = validateInput(info.input, input);
    if (checked.errors.length)
      throw new Error(`Invalid ${opts.model} input: ${checked.errors.join("; ")}`);
    const est = await estimate(opts.model, {
      token_input_count: approxTokens(
        system + prompt,
        usedImages.length,
        videos.reduce((a, v) => a + (v.duration_s ?? 0), 0),
      ),
      token_output_count: Math.min(opts.maxOutputTokens ?? 32000, 12000),
      predict_time_seconds: 60,
    });
    const res = await runPrediction({
      purposeKey: round === 0 ? opts.purposeKey : `${opts.purposeKey}:repair${round}`,
      purpose: opts.task,
      movieId: opts.movieId ?? null,
      universeId: opts.universeId ?? null,
      model: opts.model,
      input: checked.input,
      estimate: est,
      outputMode: "text",
      timeoutMs: 15 * 60_000,
      ...(opts.onWait ? { onWait: opts.onWait } : {}),
    });
    lastText = res.text;
    try {
      const parsed = opts.schema.safeParse(extractJson(res.text));
      if (parsed.success) return parsed.data;
      lastError = parsed.error.issues
        .slice(0, 40)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("\n");
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  throw new Error(
    `${opts.task}: model output failed validation after ${repairs} repair attempts: ${lastError.slice(0, 1500)}`,
  );
}
