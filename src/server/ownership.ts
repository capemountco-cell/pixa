import { createHash, randomBytes } from "node:crypto";

import type { AssetRow } from "./assets";
import { db } from "./db/client";
import { HttpError, notFound } from "./api/http";

/**
 * What a device may see and change. Movies and uploads carry the owner id of the
 * device that made them; anything a movie produced belongs to that movie's owner.
 * Another device's movie or file answers "not found", never "forbidden", so ids
 * cannot be probed.
 */

/** The movie, if this device owns it; otherwise 404. */
export async function requireMovieOwner(movieId: string, owner: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(movieId)) notFound("Movie not found");
  const sql = await db();
  const [m] = await sql<
    { owner_id: string | null }[]
  >`select owner_id from movies where id = ${movieId}`;
  if (!m || m.owner_id !== owner) notFound("Movie not found");
}

/** Whether this device may load a stored file. */
export async function canSeeAsset(asset: AssetRow, owner: string): Promise<boolean> {
  if (asset.owner_id) return asset.owner_id === owner;
  const sql = await db();
  if (asset.movie_id) {
    const [m] = await sql<
      { owner_id: string | null }[]
    >`select owner_id from movies where id = ${asset.movie_id}`;
    return m?.owner_id === owner;
  }
  if (asset.universe_id) {
    const [u] = await sql<
      { private: boolean }[]
    >`select private from universes where id = ${asset.universe_id}`;
    if (!u) return false;
    // The studio's shared library (characters, locations) is visible to every device;
    // a pet movie's private universe only to that movie's owner.
    if (!u.private) return true;
    const [m] = await sql<
      { n: number }[]
    >`select count(*)::int n from movies where universe_id = ${asset.universe_id} and owner_id = ${owner}`;
    return (m?.n ?? 0) > 0;
  }
  return false;
}

/**
 * Files a new movie may use: this device's own uploads, or unowned files from the
 * studio library. Another device's upload is refused as if it did not exist.
 */
export async function assertUsableAssets(ids: string[], owner: string): Promise<void> {
  if (!ids.length) return;
  const sql = await db();
  const rows = await sql<
    { id: string; owner_id: string | null }[]
  >`select id, owner_id from assets where id = any(${ids}::uuid[])`;
  const ok = new Set(rows.filter((r) => !r.owner_id || r.owner_id === owner).map((r) => r.id));
  const missing = ids.filter((id) => !ok.has(id));
  if (missing.length) throw new HttpError(400, `Unknown file: ${missing[0]}`);
}

/* ───────────────────────────── claim links ───────────────────────────── */

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
const CLAIM_HOURS = 24;

/** A one-time link that gives every movie and upload with no owner to the device that opens it. */
export async function createClaimToken(): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  const sql = await db();
  await sql`insert into claim_tokens (token_hash) values (${hashToken(token)})`;
  return token;
}

export async function redeemClaimToken(
  token: string,
  owner: string,
): Promise<{ movies: number; uploads: number }> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) notFound("This claim link is not valid");
  const sql = await db();
  return sql.begin(async (tx) => {
    const [t] = await tx<{ used_at: Date | null; created_at: Date }[]>`
      select used_at, created_at from claim_tokens where token_hash = ${hashToken(token)} for update`;
    if (!t || t.used_at || Date.now() - t.created_at.getTime() > CLAIM_HOURS * 3600_000)
      notFound("This claim link is not valid or was already used");
    const movies =
      await tx`update movies set owner_id = ${owner} where owner_id is null returning id`;
    const uploads = await tx`update assets set owner_id = ${owner}
      where owner_id is null and movie_id is null and role = 'reference' returning id`;
    await tx`update claim_tokens set used_at = now(), used_by = ${owner} where token_hash = ${hashToken(token)}`;
    return { movies: movies.length, uploads: uploads.length };
  });
}
