import type {
  CharacterProfile,
  ProductionBible,
  Screenplay,
  SetElementProfile,
  Shot,
  Storyboard,
} from "@/domain/schemas";
import type { MovieParams } from "@/domain/settings";

import { db, json } from "./db/client";

export interface UniverseRow {
  id: string;
  name: string;
  bible: ProductionBible | null;
  analysis_status: string;
  /** A pet movie's own universe: never picked as the studio's main universe. */
  private: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface CharacterRow {
  id: string;
  universe_id: string;
  code: string;
  name: string;
  profile: CharacterProfile;
  refs: Record<string, string>;
  approved: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface SetElementRow {
  id: string;
  universe_id: string;
  code: string;
  kind: string;
  name: string;
  profile: SetElementProfile;
  refs: Record<string, string>;
  approved: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface MovieEdit {
  timeline?: { shotId: string; enabled: boolean }[];
  audio?: {
    scoreAssetId?: string;
    sfx?: { at: number; assetId: string; description: string; duration: number }[];
    musicVolumeDb?: number;
    dialogueGainDb?: number;
    sfxEnabled?: boolean;
    musicEnabled?: boolean;
  };
  subtitles?: {
    cues: {
      index: number;
      start: number;
      end: number;
      speaker: string;
      texts: Record<string, string>;
    }[];
    aligned?: boolean;
    edited?: boolean;
  };
  colorGrade?: string;
  burnInSubtitles?: boolean;
  exportReport?: Record<string, unknown>;
  needsExport?: boolean;
}

export interface MovieRow {
  /** The device that made it (see server/device.ts); null for movies made before devices. */
  owner_id: string | null;
  id: string;
  universe_id: string;
  title: string;
  mode: "automatic" | "story" | "storyboard";
  status:
    "queued" | "running" | "awaiting_approval" | "paused" | "completed" | "failed" | "canceled";
  stage: string;
  stage_progress: number;
  params: MovieParams;
  screenplay: Screenplay | null;
  storyboard: Storyboard | null;
  storyboard_version: number;
  edit: MovieEdit;
  pause_reason: string | null;
  preview_approved_at: Date | null;
  error: string | null;
  cancel_requested: boolean;
  final_asset_id: string | null;
  export_version: number;
  estimated_cost: number;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

export interface ShotRow {
  id: string;
  movie_id: string;
  shot_key: string;
  order_index: number;
  spec: Shot;
  spec_version: number;
  status:
    | "pending"
    | "rendering"
    | "reviewing"
    | "retrying"
    | "approved"
    | "flagged"
    | "failed"
    | "canceled";
  attempts: number;
  best_take_id: string | null;
  qc_score: number | null;
  error: string | null;
  thumbnail_asset_id: string | null;
  preview_asset_id: string | null;
  preview_spec_version: number | null;
  preview_rev: number;
  preview_note: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface TakeRow {
  id: string;
  shot_id: string;
  attempt: number;
  spec_version: number;
  prediction_id: string | null;
  clip_asset_id: string | null;
  thumbnail_asset_id: string | null;
  prompt: string;
  input_summary: Record<string, unknown>;
  qc: Record<string, unknown> | null;
  score: number | null;
  passed: boolean | null;
  created_at: Date;
}

export async function getOrCreateDefaultUniverse(): Promise<UniverseRow> {
  const sql = await db();
  const [u] = await sql<
    UniverseRow[]
  >`select * from universes where not private order by created_at asc limit 1`;
  if (u) return u;
  const [created] = await sql<
    UniverseRow[]
  >`insert into universes (name) values ('Main Universe') returning *`;
  return created!;
}

export async function getUniverse(id: string): Promise<UniverseRow | undefined> {
  const sql = await db();
  const [u] = await sql<UniverseRow[]>`select * from universes where id = ${id}`;
  return u;
}

export async function getMovie(id: string): Promise<MovieRow | undefined> {
  const sql = await db();
  const [m] = await sql<MovieRow[]>`select * from movies where id = ${id}`;
  return m;
}

export async function updateMovie(
  id: string,
  patch: Partial<Omit<MovieRow, "id">>,
): Promise<MovieRow> {
  const sql = await db();
  const sets: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    sets[k] = v !== null && typeof v === "object" && !(v instanceof Date) ? json(v) : v;
  }
  sets["updated_at"] = new Date();
  const [m] = await sql<
    MovieRow[]
  >`update movies set ${sql(sets as never)} where id = ${id} returning *`;
  return m!;
}

export async function setStage(movieId: string, stage: string, progress = 0): Promise<void> {
  const sql = await db();
  await sql`update movies set stage = ${stage}, stage_progress = ${progress}, status = case when status in ('queued','paused') then 'running' else status end, updated_at = now() where id = ${movieId}`;
}

export async function listCharacters(universeId: string): Promise<CharacterRow[]> {
  const sql = await db();
  return sql<
    CharacterRow[]
  >`select * from characters where universe_id = ${universeId} order by created_at`;
}

export async function listSetElements(universeId: string): Promise<SetElementRow[]> {
  const sql = await db();
  return sql<
    SetElementRow[]
  >`select * from set_elements where universe_id = ${universeId} order by created_at`;
}

export async function upsertCharacter(
  universeId: string,
  profile: CharacterProfile,
  sourceAssetIds: string[],
): Promise<CharacterRow> {
  const sql = await db();
  const [existing] = await sql<
    CharacterRow[]
  >`select * from characters where universe_id = ${universeId} and code = ${profile.code}`;
  if (existing) {
    const refs = { ...existing.refs };
    sourceAssetIds.forEach((id, i) => {
      if (!Object.values(refs).includes(id))
        refs[`source_${Object.keys(refs).filter((k) => k.startsWith("source")).length + i}`] = id;
    });
    // Approved profiles are locked; otherwise merge new observations.
    const nextProfile = existing.approved
      ? existing.profile
      : { ...existing.profile, ...profile, voice: { ...existing.profile.voice, ...profile.voice } };
    const [row] = await sql<
      CharacterRow[]
    >`update characters set profile = ${json(nextProfile)}, refs = ${json(refs)}, updated_at = now() where id = ${existing.id} returning *`;
    return row!;
  }
  const refs: Record<string, string> = {};
  sourceAssetIds.forEach((id, i) => (refs[`source_${i}`] = id));
  const [row] = await sql<CharacterRow[]>`
    insert into characters (universe_id, code, name, profile, refs)
    values (${universeId}, ${profile.code}, ${profile.name}, ${json(profile)}, ${json(refs)}) returning *`;
  return row!;
}

/** Add an outfit to a character's wardrobe (allowed even for approved, locked profiles). */
export async function addCharacterWardrobe(
  universeId: string,
  characterCode: string,
  item: { id: string; name: string; description: string },
): Promise<boolean> {
  const sql = await db();
  const [c] = await sql<
    CharacterRow[]
  >`select * from characters where universe_id = ${universeId} and code = ${characterCode} for update`;
  if (!c || c.profile.wardrobe.some((w) => w.id === item.id)) return false;
  const profile = { ...c.profile, wardrobe: [...c.profile.wardrobe, item] };
  await sql`update characters set profile = ${json(profile)}, updated_at = now() where id = ${c.id}`;
  return true;
}

export async function upsertSetElement(
  universeId: string,
  profile: SetElementProfile,
  sourceAssetIds: string[],
): Promise<SetElementRow> {
  const sql = await db();
  const [existing] = await sql<
    SetElementRow[]
  >`select * from set_elements where universe_id = ${universeId} and code = ${profile.code}`;
  if (existing) {
    const refs = { ...existing.refs };
    sourceAssetIds.forEach((id, i) => {
      if (!Object.values(refs).includes(id)) refs[`source_${Object.keys(refs).length + i}`] = id;
    });
    const nextProfile = existing.approved ? existing.profile : { ...existing.profile, ...profile };
    const [row] = await sql<
      SetElementRow[]
    >`update set_elements set profile = ${json(nextProfile)}, refs = ${json(refs)}, updated_at = now() where id = ${existing.id} returning *`;
    return row!;
  }
  const refs: Record<string, string> = {};
  sourceAssetIds.forEach((id, i) => (refs[`source_${i}`] = id));
  const [row] = await sql<SetElementRow[]>`
    insert into set_elements (universe_id, code, kind, name, profile, refs)
    values (${universeId}, ${profile.code}, ${profile.kind}, ${profile.name}, ${json(profile)}, ${json(refs)}) returning *`;
  return row!;
}

export async function setCharacterRef(id: string, view: string, assetId: string): Promise<void> {
  const sql = await db();
  await sql`update characters set refs = refs || ${json({ [view]: assetId })}, updated_at = now() where id = ${id}`;
}

export async function setElementRef(id: string, view: string, assetId: string): Promise<void> {
  const sql = await db();
  await sql`update set_elements set refs = refs || ${json({ [view]: assetId })}, updated_at = now() where id = ${id}`;
}

export async function listShots(movieId: string): Promise<ShotRow[]> {
  const sql = await db();
  return sql<ShotRow[]>`select * from shots where movie_id = ${movieId} order by order_index`;
}

export async function getShot(id: string): Promise<ShotRow | undefined> {
  const sql = await db();
  const [s] = await sql<ShotRow[]>`select * from shots where id = ${id}`;
  return s;
}

export async function listTakes(shotId: string): Promise<TakeRow[]> {
  const sql = await db();
  return sql<TakeRow[]>`select * from takes where shot_id = ${shotId} order by attempt`;
}
