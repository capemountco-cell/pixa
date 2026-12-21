import { createHash } from "node:crypto";
import { isHumanCharacter } from "@/domain/schemas";
import type { ProductionBible, Storyboard } from "@/domain/schemas";
import type { StudioSettings } from "@/domain/settings";

import { generateImage, MINIMAX_VOICES, synthesizeSpeech } from "../ai/media-models";
import { getAssets, type AssetRow } from "../assets";
import { logEvent } from "../events";
import { getModelSchema } from "../replicate/schema-registry";
import { db, json } from "../db/client";
import {
  listCharacters,
  listSetElements,
  setCharacterRef,
  setElementRef,
  type CharacterRow,
  type MovieRow,
  type SetElementRow,
} from "../repo";
import { RATING_VISUAL, ratingOf } from "./prompts";
import { effectiveTtsModel, ensureElevenVoice, isElevenModel } from "../ai/voices";

export const CHARACTER_VIEWS = [
  "front",
  "three_quarter",
  "side",
  "full_body",
  "expressions",
] as const;

const VIEW_PROMPTS: Record<(typeof CHARACTER_VIEWS)[number], string> = {
  front:
    "Character reference portrait, front view, head and shoulders, neutral warm expression, looking at camera, plain softly lit warm studio backdrop.",
  three_quarter:
    "Character reference, three-quarter view facing left, waist up, gentle smile, plain softly lit warm studio backdrop.",
  side: "Character reference, clean side profile view, head and shoulders, plain softly lit warm studio backdrop.",
  full_body:
    "Character reference, full body standing pose head to toe, front view, arms relaxed, plain softly lit warm studio backdrop, whole figure visible.",
  expressions:
    "Expression sheet: the same character in a 2x2 grid showing delight, jealousy, surprise and smug satisfaction, head and shoulders, plain backdrop.",
};

/** Reference views for animals: natural four-legged poses, no human framing words. */
const ANIMAL_VIEW_PROMPTS: Record<(typeof CHARACTER_VIEWS)[number], string> = {
  front:
    "Animal reference photo, front view of the face and chest, alert natural expression, looking at camera, plain softly lit warm studio backdrop.",
  three_quarter:
    "Animal reference photo, three-quarter view facing left, sitting naturally on its haunches, plain softly lit warm studio backdrop.",
  side: "Animal reference photo, clean side profile of the head and shoulders, plain softly lit warm studio backdrop.",
  full_body:
    "Animal reference photo, full body side view standing naturally on all four legs, whole animal and tail visible, plain softly lit warm studio backdrop.",
  expressions:
    "Reference sheet: the same animal in a 2x2 grid showing curious, playful, startled and content natural animal expressions, head and shoulders, plain backdrop.",
};

function viewPrompt(c: CharacterRow, view: (typeof CHARACTER_VIEWS)[number]): string {
  return (isHumanCharacter(c.profile) ? VIEW_PROMPTS : ANIMAL_VIEW_PROMPTS)[view];
}

/** Extra direction for a character who is not human. */
function speciesLine(c: CharacterRow): string {
  return isHumanCharacter(c.profile)
    ? ""
    : ` The character is a real ${c.profile.species} with natural animal anatomy, proportions and posture: not a human, not humanoid or anthropomorphic, no clothing.`;
}

function identityText(c: CharacterRow, wardrobeId?: string): string {
  const p = c.profile;
  if (!isHumanCharacter(p))
    return `${p.name}, a ${p.species}: ${p.facial_identity}. Eyes: ${p.eyes}. Coat: ${p.hair.style}, ${p.hair.color}. Build: ${p.body_proportions}. Accessories: ${p.signature_accessories.join(", ") || "none"}.`;
  const w = p.wardrobe.find((x) => x.id === wardrobeId) ?? p.wardrobe[0];
  return `${p.name}: ${p.facial_identity}. Skin: ${p.skin_tone}. Eyes: ${p.eyes}. Hair: ${p.hair.style}, ${p.hair.color}. Body: ${p.body_proportions}. Accessories: ${p.signature_accessories.join(", ") || "none"}. Wardrobe: ${w?.description ?? "signature outfit"}.`;
}

/** A redraw the owner asked for gets new images even when the description is unchanged. */
function sheetRev(c: CharacterRow): string {
  const rev = Number((c.profile as { sheet_rev?: unknown }).sheet_rev ?? 0);
  return rev > 0 ? `:r${rev}` : "";
}

function sourceRefIds(refs: Record<string, string>): string[] {
  return Object.entries(refs)
    .filter(([k]) => k.startsWith("source") || k === "upload")
    .map(([, v]) => v);
}

export function canonicalRefIds(refs: Record<string, string>): string[] {
  const order = ["front", "three_quarter", "full_body", "side"];
  return [...order.map((k) => refs[k]).filter((x): x is string => !!x), ...sourceRefIds(refs)];
}

function usedCodes(sb: Storyboard) {
  const characters = new Set<string>();
  const sets = new Set<string>();
  const wardrobe = new Map<string, Set<string>>();
  const speakers = new Set<string>();
  for (const s of sb.shots) {
    s.dialogue.forEach((d) => speakers.add(d.speaker));
    s.characters.forEach((c) => characters.add(c));
    sets.add(s.location);
    s.props.forEach((p) => sets.add(p));
    for (const [c, w] of Object.entries(s.wardrobe)) {
      if (!wardrobe.has(c)) wardrobe.set(c, new Set());
      wardrobe.get(c)!.add(w);
    }
  }
  return { characters, sets, wardrobe, speakers };
}

/** Pick a stable provider voice for a character's voice profile. */
export function assignVoice(c: CharacterRow, taken: Set<string>): string {
  if (c.profile.voice.tts_voice_id) return c.profile.voice.tts_voice_id;
  const g = `${c.profile.voice.gender} ${c.profile.voice.description}`.toLowerCase();
  const pool = /female|woman|feminine|she/.test(g) ? MINIMAX_VOICES.female : MINIMAX_VOICES.male;
  const free = pool.find((v) => !taken.has(v)) ?? pool[0]!;
  taken.add(free);
  return free;
}

export async function prepareCharacters(
  movie: MovieRow,
  storyboard: Storyboard,
  bible: ProductionBible,
  settings: StudioSettings,
  onWait?: () => Promise<boolean | void>,
  onProgress?: (p: number) => Promise<void>,
): Promise<void> {
  const used = usedCodes(storyboard);
  const chars = (await listCharacters(movie.universe_id)).filter((c) =>
    used.characters.has(c.code),
  );
  const style = bible.style.visual_style;
  const sql = await db();
  const takenVoices = new Set<string>();
  let done = 0;
  for (const c of chars) {
    let refs = { ...c.refs };
    const gen = async (view: string, prompt: string, refIds: string[], aspect: string) => {
      const refAssets = await getAssets(refIds);
      const asset = await generateImage({
        model: settings.models.image,
        prompt,
        refs: refAssets,
        aspectRatio: aspect,
        role: "character_ref",
        // Animal keys include the prompt, so a corrected profile yields a fresh image
        // instead of the cached one; identical prompts still never pay twice.
        purposeKey: `char:${c.id}:${view}:${isHumanCharacter(c.profile) ? "v1" : `a-${createHash("sha256").update(prompt).digest("hex").slice(0, 12)}`}${sheetRev(c)}`,
        universeId: movie.universe_id,
        movieId: movie.id,
        ...(onWait ? { onWait } : {}),
      });
      await setCharacterRef(c.id, view, asset.id);
      refs = { ...refs, [view]: asset.id };
      return asset;
    };
    if (settings.production.generateMissingReferences) {
      const defaultWardrobe = c.profile.wardrobe[0]?.id;
      for (const view of CHARACTER_VIEWS) {
        if (refs[view]) continue; // approved/existing references are reused, never regenerated
        const basis = refs["front"] ? [refs["front"], ...sourceRefIds(refs)] : sourceRefIds(refs);
        await logEvent(
          movie.id,
          "characters",
          `Generating ${view.replace("_", " ")} reference for ${c.name}`,
        );
        await gen(
          view,
          `${viewPrompt(c, view)} ${identityText(c, defaultWardrobe)}${speciesLine(c)} Style: ${style}. Preserve the exact identity from the reference images. ${RATING_VISUAL[ratingOf(movie, settings)]}`,
          basis,
          view === "full_body" || view === "expressions" ? "9:16" : "3:4",
        );
      }
      // Wardrobe variations required by the storyboard.
      const outfits = isHumanCharacter(c.profile) ? (used.wardrobe.get(c.code) ?? []) : [];
      for (const w of outfits) {
        const key = `wardrobe:${w}`;
        if (w === defaultWardrobe || refs[key]) continue;
        await logEvent(movie.id, "characters", `Generating wardrobe ${w} for ${c.name}`);
        await gen(
          key,
          `${VIEW_PROMPTS.full_body} ${identityText(c, w)} Style: ${style}. Same person as the references, only the outfit changes. ${RATING_VISUAL[ratingOf(movie, settings)]}`,
          [refs["front"]!, refs["full_body"]!].filter(Boolean),
          "9:16",
        );
      }
    }
    if (!used.speakers.has(c.code)) {
      // No lines in this storyboard: no voice to design or record.
      done++;
      await onProgress?.(done / Math.max(1, chars.length));
      continue;
    }
    // Voice: a lasting ElevenLabs voice per character (or a MiniMax system voice), plus
    // a reference sample for consistent dialogue across shots.
    const tts = effectiveTtsModel(settings);
    const audioMode = movie.params.audioMode ?? settings.production.audioMode;
    let voiceId: string;
    let voiceKey = "v1";
    if (isElevenModel(tts)) {
      const hadVoice = !!c.profile.voice.elevenlabs_voice_id;
      const v = await ensureElevenVoice(c, {
        movieId: movie.id,
        universeId: movie.universe_id,
        taken: takenVoices,
      });
      voiceId = v.voiceId;
      voiceKey = `elevenlabs-${voiceId}`;
      if (v.sample) {
        await setCharacterRef(c.id, "voice", v.sample.id);
        refs = { ...refs, voice: v.sample.id };
      } else if (!hadVoice) {
        delete refs["voice"]; // the old sample is another voice; make a new one below
      }
    } else {
      voiceId = assignVoice(c, takenVoices);
      if (!c.profile.voice.tts_voice_id) {
        await sql`update characters set profile = jsonb_set(profile, '{voice,tts_voice_id}', ${json(voiceId)}) where id = ${c.id}`;
      }
    }
    if (audioMode !== "native" && !refs["voice"]) {
      const sample = await synthesizeSpeech({
        model: tts,
        text: voiceSampleLine(c),
        voiceId,
        role: "voice",
        purposeKey: `char:${c.id}:voice:${voiceKey}`,
        universeId: movie.universe_id,
        movieId: movie.id,
        ...(onWait ? { onWait } : {}),
      });
      await setCharacterRef(c.id, "voice", sample.id);
    }
    done++;
    await onProgress?.(done / Math.max(1, chars.length));
  }
}

function voiceSampleLine(c: CharacterRow): string {
  return `Oh, darling, you have no idea what kind of evening this is going to be. Trust me — I always get what I want.`.replace(
    "darling",
    /male|man|gentleman/.test(c.profile.voice.gender.toLowerCase()) ? "my friend" : "darling",
  );
}

export async function prepareSetElements(
  movie: MovieRow,
  storyboard: Storyboard,
  bible: ProductionBible,
  settings: StudioSettings,
  onWait?: () => Promise<boolean | void>,
): Promise<void> {
  const used = usedCodes(storyboard);
  const sets = (await listSetElements(movie.universe_id)).filter((s) => used.sets.has(s.code));
  for (const s of sets) {
    if (s.refs["establishing"] || !settings.production.generateMissingReferences) continue;
    const src = sourceRefIds(s.refs);
    const prompt =
      s.kind === "location"
        ? `Establishing reference of ${s.name}, empty of people, vertical composition. ${s.profile.description}. Architecture: ${s.profile.architecture}. Materials: ${s.profile.materials}. Lighting: ${s.profile.lighting}. Style: ${bible.style.visual_style}`
        : `Product-style reference of the ${s.kind} "${s.name}", centered on a neutral warm backdrop. ${s.profile.description}. Materials: ${s.profile.materials}. Style: ${bible.style.visual_style}`;
    await logEvent(movie.id, "locations", `Generating reference for ${s.kind} ${s.name}`);
    const asset = await generateImage({
      model: settings.models.image,
      prompt,
      refs: await getAssets(src),
      aspectRatio: s.kind === "location" ? "9:16" : "1:1",
      role: "location_ref",
      purposeKey: `set:${s.id}:establishing:v1`,
      universeId: movie.universe_id,
      movieId: movie.id,
      ...(onWait ? { onWait } : {}),
    });
    await setElementRef(s.id, "establishing", asset.id);
  }
}

/** Collect the canonical references for one shot. */
export async function shotReferences(
  universeId: string,
  shot: Storyboard["shots"][number],
): Promise<{
  refs: {
    code: string;
    kind: "character" | "location" | "prop" | "style";
    name: string;
    view: string;
    asset: AssetRow;
  }[];
  voices: { code: string; name: string; asset: AssetRow }[];
  characters: CharacterRow[];
  sets: SetElementRow[];
}> {
  const chars = (await listCharacters(universeId)).filter((c) => shot.characters.includes(c.code));
  const sets = (await listSetElements(universeId)).filter(
    (s) => s.code === shot.location || shot.props.includes(s.code),
  );
  const out: {
    code: string;
    kind: "character" | "location" | "prop" | "style";
    name: string;
    view: string;
    assetId: string;
  }[] = [];
  for (const c of chars) {
    const w = shot.wardrobe[c.code];
    const wardrobeRef = w ? c.refs[`wardrobe:${w}`] : undefined;
    const views: [string, string | undefined][] = [
      ["front", c.refs["front"]],
      ["three_quarter", c.refs["three_quarter"]],
      [wardrobeRef ? `wardrobe ${w}` : "full_body", wardrobeRef ?? c.refs["full_body"]],
    ];
    for (const [view, id] of views)
      if (id) out.push({ code: c.code, kind: "character", name: c.name, view, assetId: id });
    if (!views.some(([, id]) => id)) {
      const src = sourceRefIds(c.refs)[0];
      if (src)
        out.push({ code: c.code, kind: "character", name: c.name, view: "source", assetId: src });
    }
  }
  for (const s of sets) {
    const id = s.refs["establishing"] ?? sourceRefIds(s.refs)[0];
    if (id)
      out.push({
        code: s.code,
        kind: s.kind === "location" ? "location" : "prop",
        name: s.name,
        view: s.kind === "location" ? "establishing" : "product",
        assetId: id,
      });
  }
  const assets = await getAssets(out.map((o) => o.assetId));
  const byId = new Map(assets.map((a) => [a.id, a]));
  const voiceAssets = await getAssets(
    chars.map((c) => c.refs["voice"]).filter((x): x is string => !!x),
  );
  const vById = new Map(voiceAssets.map((a) => [a.id, a]));
  return {
    refs: out
      .filter((o) => byId.has(o.assetId))
      .map((o) => ({
        code: o.code,
        kind: o.kind,
        name: o.name,
        view: o.view,
        asset: byId.get(o.assetId)!,
      })),
    voices: chars
      .filter(
        (c) =>
          shot.dialogue.some((d) => d.speaker === c.code) &&
          c.refs["voice"] &&
          vById.has(c.refs["voice"]),
      )
      .map((c) => ({ code: c.code, name: c.name, asset: vById.get(c.refs["voice"]!)! })),
    characters: chars,
    sets,
  };
}

export { getModelSchema };
