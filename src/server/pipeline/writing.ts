import { petRules } from "./pets";
import { z } from "zod";

import {
  ScreenplaySchema,
  StoryboardSchema,
  type ProductionBible,
  type Screenplay,
  type Storyboard,
} from "@/domain/schemas";
import type { StudioSettings } from "@/domain/settings";

import { generateJson } from "../ai/llm";
import { getModelSchema } from "../replicate/schema-registry";
import { getAsset, readAssetText } from "../assets";
import { db } from "../db/client";
import { logEvent } from "../events";
import {
  listCharacters,
  listSetElements,
  addCharacterWardrobe,
  upsertCharacter,
  upsertSetElement,
  type MovieRow,
} from "../repo";
import { videoCapabilities } from "../ai/video";
import {
  ADAPTER_SYSTEM,
  REPAIR_SYSTEM,
  SCREENWRITER_SYSTEM,
  STORYBOARD_SYSTEM,
  DEFAULT_TONE,
  ratingOf,
  withRating,
} from "./prompts";
import {
  normalizeStoryboard,
  shotCountTarget,
  validateStoryboard,
  type StoryboardLimits,
} from "./storyboard-validate";

async function productionDocuments(
  universeId: string,
): Promise<{ framework?: string; exampleStoryboard?: string }> {
  const sql = await db();
  const docs = await sql<
    { id: string }[]
  >`select id from assets where universe_id = ${universeId} and role = 'reference' and kind in ('document','data') order by created_at desc limit 6`;
  const out: { framework?: string; exampleStoryboard?: string } = {};
  for (const d of docs) {
    const a = await getAsset(d.id);
    if (!a) continue;
    if (a.kind === "document" && !out.framework) out.framework = await readAssetText(a, 30_000);
    if (a.kind === "data" && !out.exampleStoryboard)
      out.exampleStoryboard = await readAssetText(a, 16_000);
  }
  return out;
}

function castSheet(chars: Awaited<ReturnType<typeof listCharacters>>) {
  return chars.map((c) => ({
    code: c.code,
    name: c.name,
    role: c.profile.role,
    personality: c.profile.personality,
    mannerisms: c.profile.mannerisms,
    voice: c.profile.voice.description,
    wardrobe: c.profile.wardrobe.map((w) => ({ id: w.id, name: w.name })),
    look: `${c.profile.hair.style} ${c.profile.hair.color} hair; ${c.profile.body_proportions}`,
  }));
}

export async function writeScreenplay(
  movie: MovieRow,
  bible: ProductionBible,
  settings: StudioSettings,
  onWait?: () => Promise<boolean | void>,
): Promise<Screenplay> {
  const chars = await listCharacters(movie.universe_id);
  const sets = await listSetElements(movie.universe_id);
  const selected = movie.params.characterIds.length
    ? chars.filter(
        (c) =>
          movie.params.characterIds.includes(c.id) || movie.params.characterIds.includes(c.code),
      )
    : chars;
  const docs = await productionDocuments(movie.universe_id);
  const p = movie.params;
  const sharedContext = {
    mode: p.mode,
    duration_seconds: p.durationSeconds,
    genre: p.genre,
    dialogue_language: p.languages[0] ?? "en",
    storyline: p.storyline,
    characters: castSheet(selected),
    other_characters_available: castSheet(chars.filter((c) => !selected.includes(c))).map((c) => ({
      code: c.code,
      name: c.name,
    })),
    set_elements: sets.map((s) => ({
      code: s.code,
      kind: s.kind,
      name: s.name,
      description: s.profile.description,
    })),
    style: bible.style,
    production_framework: docs.framework ?? null,
    example_storyboard_for_format_only: docs.exampleStoryboard ?? null,
    previous_titles: (
      await (await db())<
        { title: string }[]
      >`select title from movies where universe_id = ${movie.universe_id} and id <> ${movie.id} order by created_at desc limit 20`
    ).map((r) => r.title),
  };

  let screenplay: Screenplay;
  if (p.mode === "storyboard") {
    if (!p.storyboardAssetId)
      throw new Error("Storyboard Execution mode needs an uploaded screenplay or storyboard file");
    const doc = await getAsset(p.storyboardAssetId);
    if (!doc) throw new Error("Uploaded storyboard file not found");
    const text = await readAssetText(doc, 120_000);
    screenplay = await generateJson({
      task: "adapt_screenplay",
      model: settings.models.planner,
      system: withRating(ADAPTER_SYSTEM, ratingOf(movie, settings)),
      prompt: `Adapt the uploaded ${doc.filename} into the screenplay format. Target duration: ${p.durationSeconds}s (use the document's own length if it specifies one).\n\nDOCUMENT:\n${text}`,
      context: { ...sharedContext, source_document: doc.filename },
      schema: ScreenplaySchema,
      purposeKey: `movie:${movie.id}:screenplay`,
      movieId: movie.id,
      universeId: movie.universe_id,
      temperature: 0.3,
      ...(onWait ? { onWait } : {}),
    });
  } else {
    const brief =
      p.mode === "story" && p.storyline.trim()
        ? `Write the film from this storyline, keeping its events and intent, and invent everything else:\n"""${p.storyline.trim()}"""`
        : `No storyline was given: invent a fresh, original premise for this universe (different from previous titles). ${DEFAULT_TONE}`;
    screenplay = await generateJson({
      task: "screenplay",
      model: settings.models.planner,
      system: withRating(SCREENWRITER_SYSTEM, ratingOf(movie, settings)),
      prompt: `${brief}\nGenre: ${p.genre}. Total duration: ${p.durationSeconds} seconds. Dialogue language: ${p.languages[0] ?? "en"}.\nUse the characters, set elements and style in the context. Write the complete screenplay.`,
      context: sharedContext,
      schema: ScreenplaySchema,
      purposeKey: `movie:${movie.id}:screenplay`,
      movieId: movie.id,
      universeId: movie.universe_id,
      temperature: 1.0,
      ...(onWait ? { onWait } : {}),
    });
  }

  for (const c of screenplay.new_characters) await upsertCharacter(movie.universe_id, c, []);
  for (const s of screenplay.new_set_elements) await upsertSetElement(movie.universe_id, s, []);
  for (const w of screenplay.new_wardrobe ?? []) {
    if (await addCharacterWardrobe(movie.universe_id, w.character, w.item))
      await logEvent(movie.id, "writing", `New outfit for ${w.character}: ${w.item.name}`);
  }
  await logEvent(
    movie.id,
    "writing",
    `Screenplay "${screenplay.title}": ${screenplay.scenes.length} scenes`,
  );
  return screenplay;
}

export async function storyboardLimits(
  movie: MovieRow,
  settings: StudioSettings,
): Promise<StoryboardLimits & { supportsReferences: boolean }> {
  const model =
    movie.params.videoModel ??
    (movie.params.quality === "draft" ? settings.models.videoDraft : settings.models.video);
  const caps = videoCapabilities((await getModelSchema(model)).input);
  const chars = await listCharacters(movie.universe_id);
  const sets = await listSetElements(movie.universe_id);
  return {
    minDuration: Math.max(caps.minDuration, 3),
    maxDuration: Math.min(caps.maxDuration, 15),
    targetDuration: movie.params.durationSeconds,
    knownCharacters: new Set(chars.map((c) => c.code)),
    knownSetElements: new Set(sets.map((s) => s.code)),
    wardrobeByCharacter: new Map(
      chars.map((c) => [c.code, new Set(c.profile.wardrobe.map((w) => w.id))]),
    ),
    maxCharactersPerShot: 3,
    supportsReferences: caps.referenceImages,
  };
}

export async function createStoryboard(
  movie: MovieRow,
  screenplay: Screenplay,
  bible: ProductionBible,
  settings: StudioSettings,
  onWait?: () => Promise<boolean | void>,
): Promise<Storyboard> {
  const limits = await storyboardLimits(movie, settings);
  const chars = await listCharacters(movie.universe_id);
  const sets = await listSetElements(movie.universe_id);
  const avg = bible.style.editing_pace.average_shot_seconds || 7;
  const target = shotCountTarget(movie.params.durationSeconds, Math.min(10, Math.max(5, avg)));
  const docs = await productionDocuments(movie.universe_id);
  const uploaded =
    movie.params.mode === "storyboard" && movie.params.storyboardAssetId
      ? await getAsset(movie.params.storyboardAssetId)
      : undefined;
  const context = {
    screenplay,
    target_duration_seconds: movie.params.durationSeconds,
    shot_count_range: target,
    model_limits: {
      min_generation_seconds: limits.minDuration,
      max_generation_seconds: limits.maxDuration,
      supports_reference_images: limits.supportsReferences,
    },
    characters: chars.map((c) => ({
      code: c.code,
      name: c.name,
      wardrobe: c.profile.wardrobe.map((w) => w.id),
      look: c.profile.facial_identity.slice(0, 200),
    })),
    set_elements: sets.map((s) => ({ code: s.code, kind: s.kind, name: s.name })),
    style: bible.style,
    aspect_ratio: "9:16",
    example_storyboard_for_format_only: docs.exampleStoryboard ?? null,
    uploaded_storyboard: uploaded ? await readAssetText(uploaded, 60_000) : null,
  };
  const followUpload = uploaded
    ? `\nThe user uploaded this storyboard/screenplay; reproduce its shots, framing, dialogue and order as faithfully as the model limits allow.`
    : "";
  let sb = await generateJson({
    task: "storyboard",
    model: settings.models.planner,
    system: withRating(STORYBOARD_SYSTEM, ratingOf(movie, settings)),
    prompt: `Create the complete shot-by-shot storyboard for "${screenplay.title}". Target ${target.min}–${target.max} shots totalling ${movie.params.durationSeconds}s of edited footage. Vertical 9:16.${followUpload}${movie.params.cast?.length ? `\n${petRules(movie.params)}` : ""}`,
    context,
    schema: StoryboardSchema,
    purposeKey: `movie:${movie.id}:storyboard:v${movie.storyboard_version + 1}`,
    movieId: movie.id,
    universeId: movie.universe_id,
    temperature: 0.7,
    ...(onWait ? { onWait } : {}),
  });
  sb = normalizeStoryboard(sb, limits);
  for (let round = 1; round <= 2; round++) {
    const errors = validateStoryboard(sb, limits, screenplay).filter((i) => i.severity === "error");
    if (!errors.length) break;
    await logEvent(
      movie.id,
      "storyboarding",
      `Continuity supervisor found ${errors.length} issues — repairing (round ${round})`,
      { level: "warn", data: errors.slice(0, 20) },
    );
    sb = normalizeStoryboard(
      await generateJson({
        task: "storyboard_repair",
        model: settings.models.planner,
        system: withRating(REPAIR_SYSTEM, ratingOf(movie, settings)),
        prompt: `Validation errors:\n${errors.map((e) => `- ${e.shot ?? "storyboard"}: ${e.message}`).join("\n")}\n\nStoryboard:\n${JSON.stringify(sb)}`,
        context: { ...context, errors },
        schema: StoryboardSchema,
        purposeKey: `movie:${movie.id}:storyboard:v${movie.storyboard_version + 1}:fix${round}`,
        movieId: movie.id,
        universeId: movie.universe_id,
        temperature: 0.2,
        ...(onWait ? { onWait } : {}),
      }),
      limits,
    );
  }
  const remaining = validateStoryboard(sb, limits, screenplay);
  const errors = remaining.filter((i) => i.severity === "error");
  if (errors.length) {
    throw new StoryboardInvalidError(errors.map((e) => `${e.shot ?? ""} ${e.message}`.trim()));
  }
  for (const w of remaining)
    await logEvent(movie.id, "storyboarding", `${w.shot ?? ""} ${w.message}`, { level: "warn" });
  await logEvent(
    movie.id,
    "storyboarding",
    `Storyboard validated: ${sb.shots.length} shots, ${sb.shots.reduce((a, s) => a + s.edit_duration, 0).toFixed(1)}s`,
  );
  return sb;
}

export class StoryboardInvalidError extends Error {
  constructor(public errors: string[]) {
    super(`Storyboard failed validation: ${errors.slice(0, 8).join("; ")}`);
  }
}

/** Parse a user-uploaded storyboard if it is already in the studio format (no LLM needed). */
export function tryParseNativeStoryboard(text: string): Storyboard | undefined {
  try {
    const r = StoryboardSchema.safeParse(JSON.parse(text));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}
