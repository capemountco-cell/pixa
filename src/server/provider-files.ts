import { db, json } from "./db/client";
import { assetPath, type AssetRow } from "./assets";
import { getConfig } from "./config";
import { replicate } from "./replicate/client";

const REUSE_MS = 12 * 60 * 60 * 1000;

/**
 * Return a URL Replicate can fetch for this asset, uploading via the Files API
 * when needed. Uploaded URLs are cached on the asset (per provider endpoint).
 */
export async function providerUrl(asset: AssetRow): Promise<string> {
  const base = getConfig().replicateApiBase;
  const cache = (asset.meta["provider_files"] ?? {}) as Record<string, { url: string; at: number }>;
  const hit = cache[base];
  if (hit && Date.now() - hit.at < REUSE_MS) return hit.url;
  const url = await replicate().uploadFile(await assetPath(asset), asset.mime);
  const sql = await db();
  const next = { ...cache, [base]: { url, at: Date.now() } };
  await sql`update assets set meta = meta || ${json({ provider_files: next })} where id = ${asset.id}`;
  asset.meta["provider_files"] = next;
  return url;
}

export async function providerUrls(assets: AssetRow[]): Promise<string[]> {
  const out: string[] = [];
  for (const a of assets) out.push(await providerUrl(a));
  return out;
}
