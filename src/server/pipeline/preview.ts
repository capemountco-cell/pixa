import type { StudioSettings } from "@/domain/settings";

import { generateImage } from "../ai/media-models";
import type { AssetRow } from "../assets";
import { db } from "../db/client";
import { logEvent } from "../events";
import { getShot, listShots, type MovieRow, type ShotRow } from "../repo";
import { shotReferences } from "./casting";
import { DEFAULT_STYLE_DIRECTION, RATING_VISUAL, animalDirection, ratingOf } from "./prompts";

/** Whether this movie stops for preview approval before paid video rendering. */
export function previewEnabled(movie: MovieRow, settings: StudioSettings): boolean {
  return movie.params.previewBeforeRender ?? settings.production.previewBeforeRender;
}

/** A preview is current when it was made for the shot's present spec. */
export function previewIsCurrent(shot: ShotRow): boolean {
  return !!shot.preview_asset_id && shot.preview_spec_version === shot.spec_version;
}

async function styleLineFor(universeId: string): Promise<string> {
  const sql = await db();
  const [row] = await sql<
    { bible: { style?: { visual_style?: string; lighting?: string } } | null }[]
  >`select bible from universes where id = ${universeId}`;
  return [row?.bible?.style?.visual_style ?? DEFAULT_STYLE_DIRECTION, row?.bible?.style?.lighting]
    .filter(Boolean)
    .join(" ");
}

/** Build the still-image prompt that stands in for the shot. */
export function previewPrompt(
  shot: ShotRow,
  names: Map<string, string>,
  styleLine: string,
  contentLine: string,
): string {
  const s = shot.spec;
  const named = (t: string) =>
    t.replace(/@([A-Z][A-Z0-9_]+)/g, (_, c: string) => names.get(c) ?? c);
  const expressions = Object.entries(s.expressions)
    .map(([c, e]) => `${names.get(c) ?? c}: ${e}`)
    .join("; ");
  return [
    `Single storyboard keyframe from an animated film, vertical 9:16, ${s.framing}.`,
    `Scene: ${named(s.prompt)}`,
    `Moment shown: ${named(s.opening_pose)}.`,
    expressions ? `Expressions — ${expressions}.` : "",
    `Lighting: ${s.lighting}.`,
    shot.preview_note ? `Director's note: ${shot.preview_note}.` : "",
    `Style: ${styleLine}`,
    `Keep every character's face, hair, body proportions and outfit identical to the reference images. Only the listed characters appear: no extra people or animals. Anatomically correct hands. No text, captions, logos or watermarks. ${contentLine}`,
  ]
    .filter(Boolean)
    .map(withoutCameraWords)
    .join(" ");
}

/**
 * Image models draw the word "camera" as a prop (a film camera on the floor, a tripod),
 * and telling them not to makes it worse. A still has no camera move anyway, so camera
 * directions are rewritten as a point of view before they reach the image model.
 */
export function withoutCameraWords(text: string): string {
  return text
    .replace(
      /,?\s*(?:shot|filmed|captured) (?:on|with) (?:an? )?(?:[\w-]+ )?cameras?(?: lens(?:es)?)?/gi,
      "",
    )
    .replace(/\b(?:cinema |film |movie |handheld )?camera lens(?:es)?\b/gi, "lens")
    .replace(
      /\b(?:the )?(?:cinema |film |movie |handheld )?camera (?:sits|is placed|is) (?:on|at)\b/gi,
      "the view is from",
    )
    .replace(/\b(?:cinema |film |movie )?camera\b/gi, "view")
    .replace(/\bcameras\b/gi, "views")
    .replace(/\s{2,}/g, " ");
}

async function makePreview(
  movie: MovieRow,
  shot: ShotRow,
  settings: StudioSettings,
  styleLine: string,
  onWait?: () => Promise<boolean | void>,
): Promise<AssetRow> {
  const { refs, characters } = await shotReferences(movie.universe_id, shot.spec);
  // Face first for each character, then their outfit, then the location.
  const ordered = [
    ...refs.filter((r) => r.kind === "character" && r.view === "front"),
    ...refs.filter((r) => r.kind === "character" && r.view !== "front"),
    ...refs.filter((r) => r.kind === "location"),
    ...refs.filter((r) => r.kind === "prop"),
  ];
  const names = new Map(refs.map((r) => [r.code, r.name]));
  const asset = await generateImage({
    model: settings.models.image,
    prompt: previewPrompt(
      shot,
      names,
      styleLine,
      [RATING_VISUAL[ratingOf(movie, settings)], animalDirection(characters)]
        .filter(Boolean)
        .join(" "),
    ),
    refs: ordered.map((r) => r.asset),
    aspectRatio: "9:16",
    role: "preview",
    purposeKey: `shot:${shot.id}:v${shot.spec_version}:preview:r${shot.preview_rev}`,
    movieId: movie.id,
    universeId: movie.universe_id,
    ...(onWait ? { onWait } : {}),
  });
  const sql = await db();
  await sql`update shots set preview_asset_id = ${asset.id}, preview_spec_version = ${shot.spec_version}, updated_at = now() where id = ${shot.id}`;
  return asset;
}

/**
 * Make (or reuse) one preview frame per enabled shot. Idempotent: a frame already made
 * for the shot's current spec and revision is never paid for twice.
 */
export async function makePreviews(
  movie: MovieRow,
  settings: StudioSettings,
  onWait?: () => Promise<boolean | void>,
  onProgress?: (p: number) => Promise<void>,
): Promise<number> {
  const enabled = new Set(
    (movie.edit.timeline ?? []).filter((t) => t.enabled !== false).map((t) => t.shotId),
  );
  const shots = (await listShots(movie.id)).filter((s) => !enabled.size || enabled.has(s.id));
  const todo = shots.filter((s) => !previewIsCurrent(s));
  if (!todo.length) return 0;
  const styleLine = await styleLineFor(movie.universe_id);
  await logEvent(movie.id, "previewing", `Drawing ${todo.length} preview frames`);
  let done = shots.length - todo.length;
  let next = 0;
  const workers = Array.from({ length: Math.min(4, todo.length) }, async () => {
    while (next < todo.length) {
      const s = (await getShot(todo[next++]!.id))!;
      await makePreview(movie, s, settings, styleLine, onWait);
      done++;
      await onProgress?.(done / shots.length);
    }
  });
  await Promise.all(workers);
  return todo.length;
}
