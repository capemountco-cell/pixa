import fs from "node:fs/promises";
import path from "node:path";

import { db, json } from "./db/client";
import { probe } from "./media/ffmpeg";
import { sha256File, storage } from "./storage";

export type AssetKind = "image" | "video" | "audio" | "document" | "data";

export interface AssetRow {
  id: string;
  universe_id: string | null;
  movie_id: string | null;
  /** The device that uploaded it (see server/device.ts); null for generated assets. */
  owner_id: string | null;
  kind: AssetKind;
  role: string;
  filename: string;
  storage_key: string;
  mime: string;
  bytes: number;
  sha256: string;
  width: number | null;
  height: number | null;
  duration_s: number | null;
  meta: Record<string, unknown>;
  approved: boolean;
  created_at: string;
}

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".m4v": "video/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".srt": "application/x-subrip",
  ".vtt": "text/vtt",
  ".ass": "text/x-ssa",
  ".fountain": "text/plain",
};

export function mimeFor(filename: string, fallback = "application/octet-stream"): string {
  return MIME_BY_EXT[path.extname(filename).toLowerCase()] ?? fallback;
}

export function kindFor(mime: string): AssetKind {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/json") return "data";
  return "document";
}

export interface CreateAssetInput {
  filePath: string;
  filename: string;
  role: string;
  universeId?: string | null;
  movieId?: string | null;
  /** The uploading device's owner id. */
  ownerId?: string | null;
  mime?: string;
  meta?: Record<string, unknown>;
  approved?: boolean;
  /** Reuse an existing asset with the same content, role and scope. */
  dedupe?: boolean;
}

/** Copy a local file into durable storage and register it. */
export async function createAssetFromFile(input: CreateAssetInput): Promise<AssetRow> {
  const sql = await db();
  const mime = input.mime ?? mimeFor(input.filename);
  const kind = kindFor(mime);
  const hash = await sha256File(input.filePath);
  if (input.dedupe) {
    const [existing] = await sql<AssetRow[]>`
      select * from assets where sha256 = ${hash} and role = ${input.role}
        and universe_id is not distinct from ${input.universeId ?? null}
        and movie_id is not distinct from ${input.movieId ?? null}
        and owner_id is not distinct from ${input.ownerId ?? null}
      limit 1`;
    if (existing) return existing;
  }
  const stat = await fs.stat(input.filePath);
  const ext = path.extname(input.filename).toLowerCase() || "";
  const key = `${kind}/${hash.slice(0, 2)}/${hash}${ext}`;
  if (!(await storage().exists(key))) await storage().putFile(key, input.filePath);

  let width: number | null = null;
  let height: number | null = null;
  let duration: number | null = null;
  const meta: Record<string, unknown> = { ...(input.meta ?? {}) };
  if (kind === "image" || kind === "video" || kind === "audio") {
    try {
      const p = await probe(input.filePath);
      width = p.width ?? null;
      height = p.height ?? null;
      duration = kind === "image" ? null : p.duration;
      if (kind !== "image") {
        meta["probe"] = {
          fps: p.fps,
          hasAudio: p.hasAudio,
          hasVideo: p.hasVideo,
          videoCodec: p.videoCodec,
          audioCodec: p.audioCodec,
        };
      }
    } catch (e) {
      meta["probe_error"] = String(e instanceof Error ? e.message : e);
    }
  }
  const [row] = await sql<AssetRow[]>`
    insert into assets (owner_id, universe_id, movie_id, kind, role, filename, storage_key, mime, bytes, sha256, width, height, duration_s, meta, approved)
    values (${input.ownerId ?? null}, ${input.universeId ?? null}, ${input.movieId ?? null}, ${kind}, ${input.role}, ${input.filename}, ${key}, ${mime},
            ${stat.size}, ${hash}, ${width}, ${height}, ${duration}, ${json(meta)}, ${input.approved ?? false})
    returning *`;
  return row!;
}

export async function createAssetFromBuffer(
  data: Buffer,
  input: Omit<CreateAssetInput, "filePath">,
): Promise<AssetRow> {
  const tmpDir = await fs.mkdtemp(path.join((await import("node:os")).tmpdir(), "pixa-up-"));
  const p = path.join(tmpDir, path.basename(input.filename) || "upload.bin");
  try {
    await fs.writeFile(p, data);
    return await createAssetFromFile({ ...input, filePath: p });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

export async function getAsset(id: string): Promise<AssetRow | undefined> {
  const sql = await db();
  const [row] = await sql<AssetRow[]>`select * from assets where id = ${id}`;
  return row;
}

export async function getAssets(ids: string[]): Promise<AssetRow[]> {
  if (ids.length === 0) return [];
  const sql = await db();
  const rows = await sql<AssetRow[]>`select * from assets where id = any(${ids}::uuid[])`;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter((r): r is AssetRow => !!r);
}

export async function assetPath(asset: Pick<AssetRow, "storage_key">): Promise<string> {
  return storage().localPath(asset.storage_key);
}

export async function readAssetText(asset: AssetRow, maxChars = 200_000): Promise<string> {
  const text = await fs.readFile(await assetPath(asset), "utf8");
  return text.length > maxChars ? text.slice(0, maxChars) + "\n…[truncated]" : text;
}

export function assetUrl(id: string): string {
  return `/api/media/${id}`;
}
