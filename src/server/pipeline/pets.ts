import type { MovieParams, Pet } from "@/domain/settings";

import { getAssets } from "../assets";
import { db, json } from "../db/client";
import { listCharacters, type CharacterRow } from "../repo";
import { CHARACTER_VIEWS } from "./casting";

/**
 * Pet movies: the owner uploads photos of each pet and describes them, then gives a
 * concept. These helpers turn that into the brief the analyst and writers follow,
 * and tie each pet's photos to the character the analyst creates for them.
 */

/** The character code a pet gets: CHAR_ plus their name in capitals. */
export function petCode(name: string): string {
  const core = name
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 40);
  return `CHAR_${core || "PET"}`;
}

/** Give two pets with the same name (or one that reduces to the same code) distinct codes. */
export function petCodes(cast: Pet[]): string[] {
  const seen = new Map<string, number>();
  return cast.map((p) => {
    const base = petCode(p.name);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}_${n}`;
  });
}

/**
 * Reference photos in the order the analyst sees them: every pet's first photo, then
 * every pet's second, and so on, so each pet is in the analyst's first images.
 */
export function interleavedPhotoIds(cast: Pet[]): string[] {
  const out: string[] = [];
  const most = Math.max(0, ...cast.map((p) => p.photoAssetIds.length));
  for (let i = 0; i < most; i++)
    for (const p of cast) {
      const id = p.photoAssetIds[i];
      if (id && !out.includes(id)) out.push(id);
    }
  return out;
}

const PEOPLE_AS_LIMBS =
  "People are never the focus and their faces are never shown: they appear only as lower legs, feet, shoes and hands at the pets' eye level, cropped at the knee or the wrist. Describe them only as lower legs or hands, never as a person or by name.";

/** The brief for a pet movie: the cast with their photos, the owner's concept and the house rules. */
export function petBrief(
  params: Pick<MovieParams, "storyline" | "peopleAsLimbsOnly" | "petsTalk">,
  cast: Pet[],
  filenames: Map<string, string>,
): string {
  const codes = petCodes(cast);
  const lines = cast.map((p, i) => {
    const photos = p.photoAssetIds.map((id) => filenames.get(id)).filter(Boolean);
    return [
      `- ${p.name} (code ${codes[i]}, ${p.sex === "female" ? "female" : "male"}): ${p.looks}.`,
      p.personality ? ` Personality: ${p.personality}.` : "",
      photos.length ? ` Photos of ${p.name}: ${photos.join(", ")}.` : "",
    ].join("");
  });
  return [
    `A short movie starring these real pets. Use exactly these names and codes; they are the only animal characters, and each must look exactly like their own photos (breed, coat colour and pattern, markings, eye colour, build):`,
    ...lines,
    `The owner's idea: ${params.storyline.trim() || "a fun everyday adventure at home"}`,
    petRules(params),
  ].join("\n");
}

/** The house rules of a pet movie, for every writer and storyboard prompt. */
export function petRules(params: Pick<MovieParams, "peopleAsLimbsOnly" | "petsTalk">): string {
  return [
    params.petsTalk === false
      ? "The pets do not speak: no dialogue lines at all; they act through body language, sounds and expressions."
      : "Every pet speaks, in short, funny lines that fit their personality, with a voice that suits their sex and character.",
    params.peopleAsLimbsOnly === false
      ? "People may appear, but the pets are always the stars."
      : PEOPLE_AS_LIMBS,
    "The view stays low, at the pets' eye level. Be kind to animals: nobody chases, stomps toward, hurts or scares a pet. Eyes look natural, never glowing.",
  ].join("\n");
}

/** File names of the cast's photos, for the brief. */
export async function photoFilenames(cast: Pet[]): Promise<Map<string, string>> {
  const assets = await getAssets(cast.flatMap((p) => p.photoAssetIds));
  return new Map(assets.map((a) => [a.id, a.filename]));
}

/** The character a pet became: by its code, else by name. */
export function findPetCharacter(
  chars: CharacterRow[],
  pet: Pet,
  code: string,
): CharacterRow | undefined {
  return (
    chars.find((c) => c.code === code) ??
    chars.find((c) => c.name.trim().toLowerCase() === pet.name.trim().toLowerCase())
  );
}

/**
 * After the analysis, give each pet's character every one of their photos as source
 * references (the analyst only sees the first few) and the sex the owner gave.
 */
export async function linkPetPhotos(universeId: string, cast: Pet[]): Promise<string[]> {
  const sql = await db();
  const chars = await listCharacters(universeId);
  const codes = petCodes(cast);
  const missing: string[] = [];
  for (const [i, pet] of cast.entries()) {
    const c = findPetCharacter(chars, pet, codes[i]!);
    if (!c) {
      missing.push(pet.name);
      continue;
    }
    const refs = { ...c.refs };
    // Photos belonging to another pet must not shape this one.
    const others = new Set(cast.filter((p) => p !== pet).flatMap((p) => p.photoAssetIds));
    for (const [k, v] of Object.entries(refs))
      if ((k.startsWith("source") || k === "upload") && others.has(v)) delete refs[k];
    let n = Object.keys(refs).filter((k) => k.startsWith("source")).length;
    for (const id of pet.photoAssetIds)
      if (!Object.values(refs).includes(id)) refs[`source_${n++}`] = id;
    const voice = { ...c.profile.voice, gender: pet.sex === "female" ? "female" : "male" };
    await sql`update characters set name = ${pet.name}, refs = ${json(refs)},
      profile = ${json({ ...c.profile, name: pet.name, voice })}, updated_at = now() where id = ${c.id}`;
  }
  return missing;
}

/** The characters of a pet movie, in cast order, with their generated character sheet. */
export async function petSheets(universeId: string, cast: Pet[]) {
  const chars = await listCharacters(universeId);
  const codes = petCodes(cast);
  return cast.map((pet, i) => {
    const c = findPetCharacter(chars, pet, codes[i]!);
    return {
      pet,
      characterId: c?.id ?? null,
      code: c?.code ?? null,
      views: c
        ? CHARACTER_VIEWS.filter((v) => c.refs[v]).map((v) => ({ view: v, assetId: c.refs[v]! }))
        : [],
      note: (c?.profile as { owner_correction?: string } | undefined)?.owner_correction ?? null,
    };
  });
}

/**
 * Throw away a pet's generated sheet so it is drawn again, with the owner's correction
 * written into the character's description. The source photos stay.
 */
export async function clearPetSheet(characterId: string, correction: string): Promise<void> {
  const sql = await db();
  const [c] = await sql<CharacterRow[]>`select * from characters where id = ${characterId}`;
  if (!c) throw new Error("Character not found");
  const refs = Object.fromEntries(
    Object.entries(c.refs).filter(([k]) => !(CHARACTER_VIEWS as readonly string[]).includes(k)),
  );
  const note = correction.trim();
  const base = String(c.profile.facial_identity ?? "").replace(/ Owner's correction: .*$/s, "");
  const rev = Number((c.profile as { sheet_rev?: unknown }).sheet_rev ?? 0) + 1;
  const profile = {
    ...c.profile,
    sheet_rev: rev,
    ...(note
      ? { facial_identity: `${base} Owner's correction: ${note}`, owner_correction: note }
      : {}),
  };
  await sql`update characters set refs = ${json(refs)}, profile = ${json(profile)}, approved = false,
    updated_at = now() where id = ${characterId}`;
}
