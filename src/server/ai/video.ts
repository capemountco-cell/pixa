import type { GenerationMode, Shot } from "@/domain/schemas";
import type { Quality } from "@/domain/settings";

import type { AssetRow } from "../assets";
import { providerUrl } from "../provider-files";
import { describedLimit, validateInput, type InputSchema } from "../replicate/schema-registry";

/**
 * Seedance provider adapter: translates an internal storyboard shot into the
 * input schema of the selected Replicate video model. Capabilities are read from
 * the model's live schema, never assumed. BytePlus ModelArk request shapes found
 * in imported storyboards are ignored; only their creative content is used.
 */

export interface VideoCapabilities {
  referenceImages: boolean;
  maxReferenceImages: number;
  referenceVideos: boolean;
  maxReferenceVideos: number;
  maxReferenceVideoSeconds: number;
  referenceAudios: boolean;
  maxReferenceAudios: number;
  maxReferenceAudioSeconds: number;
  firstFrame: boolean;
  lastFrame: boolean;
  nativeAudio: boolean;
  resolutions: string[];
  aspectRatios: string[];
  minDuration: number;
  maxDuration: number;
  fps: number[];
  /** Model requires aspect_ratio="adaptive" for first/last-frame & extension modes. */
  adaptiveForFrames: boolean;
}

export function videoCapabilities(schema: InputSchema): VideoCapabilities {
  const p = schema.properties;
  const lim = (k: string) => describedLimit(p[k]?.description);
  const dur = p["duration"];
  const ar = (p["aspect_ratio"]?.enum as string[] | undefined) ?? [];
  return {
    referenceImages: "reference_images" in p,
    maxReferenceImages: lim("reference_images").maxItems ?? 4,
    referenceVideos: "reference_videos" in p,
    maxReferenceVideos: lim("reference_videos").maxItems ?? 0,
    maxReferenceVideoSeconds: lim("reference_videos").maxTotalSeconds ?? 15,
    referenceAudios: "reference_audios" in p,
    maxReferenceAudios: lim("reference_audios").maxItems ?? 0,
    maxReferenceAudioSeconds: lim("reference_audios").maxTotalSeconds ?? 15,
    firstFrame: "image" in p,
    lastFrame: "last_frame_image" in p,
    nativeAudio: "generate_audio" in p,
    resolutions: (p["resolution"]?.enum as string[] | undefined) ?? ["720p"],
    aspectRatios: ar,
    minDuration: Math.max(2, dur?.minimum ?? 2),
    maxDuration: dur?.maximum ?? 10,
    fps: (p["fps"]?.enum as number[] | undefined) ?? [],
    adaptiveForFrames:
      ar.includes("adaptive") && /adaptive/i.test(p["aspect_ratio"]?.description ?? ""),
  };
}

export interface RefEntry {
  code: string;
  /** composition: the approved preview frame for this shot. */
  kind: "character" | "location" | "prop" | "style" | "composition";
  name: string;
  view: string;
  asset: AssetRow;
}

export interface RenderPlanInput {
  model: string;
  schema: InputSchema;
  shot: Shot;
  mode: GenerationMode;
  styleLine: string;
  refs: RefEntry[];
  voiceRefs: { code: string; name: string; asset: AssetRow }[];
  dialogueAudio?: AssetRow;
  firstFrame?: AssetRow;
  lastFrame?: AssetRow;
  extendFrom?: AssetRow;
  quality: Quality;
  aspectRatio: string;
  generateAudio: boolean;
  /** Replaces the shot's SOUND line, e.g. after the provider flagged generated audio. */
  soundOverride?: string;
  extraDirections?: string[];
  /** Content-rating line appended to the constraints. */
  contentLine?: string;
  seed?: number;
}

export interface RenderPlan {
  input: Record<string, unknown>;
  prompt: string;
  mode: GenerationMode;
  resolution: string;
  duration: number;
  videoInput: boolean;
  labels: { label: string; code: string; view: string; assetId: string }[];
  warnings: string[];
}

const QUALITY_RES: Record<Quality, string[]> = {
  draft: ["480p", "720p"],
  standard: ["720p", "1080p", "480p"],
  premium: ["4k", "1080p", "720p"],
};

export function pickResolution(caps: VideoCapabilities, quality: Quality): string {
  return (
    QUALITY_RES[quality].find((r) => caps.resolutions.includes(r)) ?? caps.resolutions[0] ?? "720p"
  );
}

export function clampDuration(caps: VideoCapabilities, seconds: number): number {
  return Math.max(caps.minDuration, Math.min(caps.maxDuration, Math.round(seconds)));
}

/** Decide which generation mode to use given what the model supports. */
export function resolveMode(
  requested: GenerationMode,
  caps: VideoCapabilities,
  has: { firstFrame: boolean; extendFrom: boolean },
): GenerationMode {
  if (requested === "extend" && caps.referenceVideos && has.extendFrom) return "extend";
  if (
    (requested === "first_frame" || requested === "first_last_frame" || requested === "extend") &&
    caps.firstFrame &&
    has.firstFrame
  ) {
    return requested === "first_last_frame" && caps.lastFrame ? "first_last_frame" : "first_frame";
  }
  if (caps.referenceImages) return "reference";
  if (caps.firstFrame && has.firstFrame) return "first_frame";
  return "text";
}

function describeDialogue(
  shot: Shot,
  nameOf: (code: string) => string,
  voiceLabel: (code: string) => string | undefined,
  lipsyncLabel?: string,
): string {
  if (!shot.dialogue.length) return "No dialogue in this shot; characters do not speak.";
  const lines = shot.dialogue.map((d) => {
    const voice = voiceLabel(d.speaker);
    const delivery = d.delivery ? `, ${d.delivery}` : "";
    return `${d.start.toFixed(1)}s–${d.end.toFixed(1)}s ${nameOf(d.speaker)}${voice ? ` (voice ${voice})` : ""}${delivery}: "${d.text}"`;
  });
  const lip = lipsyncLabel ? ` Lip-sync precisely to the dialogue recording ${lipsyncLabel}.` : "";
  return `Dialogue, one speaker at a time, never overlapping, with natural lip synchronization:${lip}\n${lines.join("\n")}`;
}

/** Build the model input for one shot. Asset labels follow the exact submission order. */
export async function buildRenderPlan(req: RenderPlanInput): Promise<RenderPlan> {
  const caps = videoCapabilities(req.schema);
  const warnings: string[] = [];
  const mode = resolveMode(req.mode, caps, {
    firstFrame: !!req.firstFrame,
    extendFrom: !!req.extendFrom,
  });
  if (mode !== req.mode)
    warnings.push(`Mode ${req.mode} → ${mode} (model capabilities / available frames)`);
  const resolution = pickResolution(caps, req.quality);
  const duration = clampDuration(caps, req.shot.generation_duration);
  if (duration !== req.shot.generation_duration)
    warnings.push(`Duration ${req.shot.generation_duration}s clamped to ${duration}s`);

  const labels: RenderPlan["labels"] = [];
  const input: Record<string, unknown> = {};
  const imageLabelsByCode = new Map<string, string[]>();
  const audioLabelByCode = new Map<string, string>();
  let lipsyncLabel: string | undefined;
  let videoInput = false;

  if (mode === "reference") {
    // Priority: characters in shot (front, three-quarter, full body), location, props, style.
    const order: Record<string, number> = {
      composition: -1,
      character: 0,
      location: 1,
      prop: 2,
      style: 3,
    };
    const viewRank: Record<string, number> = {
      front: 0,
      three_quarter: 1,
      full_body: 2,
      side: 3,
      expressions: 4,
      source: 5,
    };
    const sorted = [...req.refs].sort(
      (a, b) =>
        (order[a.kind] ?? 9) - (order[b.kind] ?? 9) ||
        (viewRank[a.view] ?? 9) - (viewRank[b.view] ?? 9),
    );
    // Make sure every character gets at least one image before any gets a second.
    const firstPass = sorted.filter((r, i) => sorted.findIndex((x) => x.code === r.code) === i);
    const rest = sorted.filter((r) => !firstPass.includes(r));
    const chosen = [...firstPass, ...rest].slice(0, caps.maxReferenceImages);
    if (chosen.length < req.refs.length)
      warnings.push(
        `Using ${chosen.length}/${req.refs.length} reference images (model limit ${caps.maxReferenceImages})`,
      );
    // Keep chosen order stable by kind for readable labels.
    chosen.sort(
      (a, b) =>
        (order[a.kind] ?? 9) - (order[b.kind] ?? 9) ||
        a.code.localeCompare(b.code) ||
        (viewRank[a.view] ?? 9) - (viewRank[b.view] ?? 9),
    );
    const urls: string[] = [];
    for (const r of chosen) {
      urls.push(await providerUrl(r.asset));
      const label = `[Image${urls.length}]`;
      labels.push({ label, code: r.code, view: r.view, assetId: r.asset.id });
      imageLabelsByCode.set(r.code, [...(imageLabelsByCode.get(r.code) ?? []), label]);
    }
    if (urls.length) input["reference_images"] = urls;

    if (caps.referenceAudios && urls.length) {
      const audios: string[] = [];
      let total = 0;
      const pushAudio = async (asset: AssetRow, code: string, view: string) => {
        const d = asset.duration_s ?? 0;
        if (audios.length >= caps.maxReferenceAudios || total + d > caps.maxReferenceAudioSeconds) {
          warnings.push(
            `Skipped reference audio for ${code} (limit ${caps.maxReferenceAudios} files / ${caps.maxReferenceAudioSeconds}s)`,
          );
          return undefined;
        }
        audios.push(await providerUrl(asset));
        total += d;
        const label = `[Audio${audios.length}]`;
        labels.push({ label, code, view, assetId: asset.id });
        return label;
      };
      if (req.dialogueAudio) {
        lipsyncLabel = await pushAudio(req.dialogueAudio, "DIALOGUE", "dialogue_track");
      } else {
        for (const v of req.voiceRefs) {
          const l = await pushAudio(v.asset, v.code, "voice");
          if (l) audioLabelByCode.set(v.code, l);
        }
      }
      if (audios.length) input["reference_audios"] = audios;
    }
  } else if (mode === "first_frame" || mode === "first_last_frame") {
    input["image"] = await providerUrl(req.firstFrame!);
    labels.push({
      label: "image",
      code: "FIRST_FRAME",
      view: "first_frame",
      assetId: req.firstFrame!.id,
    });
    if (mode === "first_last_frame" && req.lastFrame) {
      input["last_frame_image"] = await providerUrl(req.lastFrame);
      labels.push({
        label: "last_frame_image",
        code: "LAST_FRAME",
        view: "last_frame",
        assetId: req.lastFrame.id,
      });
    }
  } else if (mode === "extend") {
    input["reference_videos"] = [await providerUrl(req.extendFrom!)];
    labels.push({
      label: "[Video1]",
      code: "PREVIOUS_CLIP",
      view: "continuation",
      assetId: req.extendFrom!.id,
    });
    videoInput = true;
  }

  const nameOf = (code: string) => {
    const ref = req.refs.find((r) => r.code === code);
    const name = ref?.name ?? code.replace(/^(CHAR|LOC|PROP)_/, "").replace(/_/g, " ");
    const imgs = imageLabelsByCode.get(code);
    return imgs ? `${name} (${imgs.join(" ")})` : name;
  };

  const legend: string[] = [];
  for (const [code, ls] of imageLabelsByCode) {
    const ref = req.refs.find((r) => r.code === code)!;
    if (ref.kind === "composition") {
      legend.push(
        `${ls.join(" ")}: the approved storyboard frame for this shot. Match its composition, framing, poses, wardrobe and lighting; animate the action from it.`,
      );
      continue;
    }
    const views = labels
      .filter((l) => l.code === code && l.label.startsWith("[Image"))
      .map((l) => l.view.replace(/_/g, " "));
    legend.push(
      `${ls.join(" ")}: ${ref.kind} ${ref.name} — ${views.join(", ")} reference. Match identity, proportions, hair and wardrobe exactly.`,
    );
  }
  for (const [code, l] of audioLabelByCode)
    legend.push(
      `${l}: speaking voice of ${req.voiceRefs.find((v) => v.code === code)?.name ?? code}. Use this exact voice timbre.`,
    );
  if (lipsyncLabel) legend.push(`${lipsyncLabel}: the recorded dialogue for this shot.`);
  if (mode === "extend")
    legend.push("[Video1]: the previous shot. Continue it seamlessly from its final frame.");
  if (mode === "first_frame" || mode === "first_last_frame")
    legend.push(
      "Start exactly on the supplied first frame" +
        (mode === "first_last_frame" ? " and land on the supplied last frame." : "."),
    );

  const body = req.shot.prompt.replace(/@([A-Z][A-Z0-9_]+)/g, (_, code: string) => nameOf(code));
  const s = req.shot;
  const sections = [
    `STYLE: ${req.styleLine}`,
    legend.length ? `REFERENCES:\n${legend.join("\n")}` : "",
    `SHOT ${s.shot_id} — ${s.framing}; camera: ${s.camera_movement}; vertical ${req.aspectRatio} composition.`,
    `ACTION: ${body}`,
    `OPENING POSE: ${s.opening_pose}. ENDING POSE: ${s.ending_pose}.`,
    Object.keys(s.expressions).length
      ? `EXPRESSIONS: ${Object.entries(s.expressions)
          .map(([c, e]) => `${nameOf(c)} — ${e}`)
          .join("; ")}. Emotion: ${s.emotion}.`
      : `EMOTION: ${s.emotion}.`,
    `LIGHTING: ${s.lighting}.`,
    describeDialogue(s, nameOf, (c) => audioLabelByCode.get(c), lipsyncLabel),
    req.soundOverride
      ? `SOUND: ${req.soundOverride}`
      : `SOUND: ${[s.ambience, ...s.sound_effects].filter(Boolean).join("; ") || "subtle room tone"}. No background music (the score is added in post).`,
    s.continuity.length ? `CONTINUITY: ${s.continuity.join("; ")}.` : "",
    ...(req.extraDirections?.length
      ? [`CORRECTIONS FROM REVIEW: ${req.extraDirections.join("; ")}.`]
      : []),
    `CONSTRAINTS: Only the characters listed appear: no extra people or animals. Keep faces, hair, body proportions and wardrobe identical to the references. Anatomically correct hands with five fingers. No on-screen text, captions, subtitles, logos or watermarks.${req.contentLine ? ` ${req.contentLine}` : ""}`,
  ].filter(Boolean);
  const prompt = sections.join("\n\n");

  input["prompt"] = prompt;
  input["duration"] = duration;
  input["resolution"] = resolution;
  const wantsAdaptive =
    (mode === "first_frame" || mode === "first_last_frame" || mode === "extend") &&
    caps.adaptiveForFrames;
  input["aspect_ratio"] = wantsAdaptive
    ? "adaptive"
    : caps.aspectRatios.includes(req.aspectRatio)
      ? req.aspectRatio
      : caps.aspectRatios[0];
  if (caps.nativeAudio) input["generate_audio"] = req.generateAudio;
  if (caps.fps.length) input["fps"] = caps.fps[0];
  if ("watermark" in req.schema.properties) input["watermark"] = false;
  if ("output_format" in req.schema.properties) input["output_format"] = "mp4";
  if (req.seed !== undefined && "seed" in req.schema.properties) input["seed"] = req.seed;

  const checked = validateInput(req.schema, input);
  if (checked.dropped.length)
    warnings.push(`Dropped unsupported inputs: ${checked.dropped.join(", ")}`);
  if (checked.errors.length)
    throw new Error(
      `Render input for ${s.shot_id} is invalid for ${req.model}: ${checked.errors.join("; ")}`,
    );
  return { input: checked.input, prompt, mode, resolution, duration, videoInput, labels, warnings };
}
