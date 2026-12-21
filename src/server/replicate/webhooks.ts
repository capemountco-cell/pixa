import { createHmac, timingSafeEqual } from "node:crypto";

import { getConfig } from "../config";
import { db, json } from "../db/client";
import { replicate } from "./client";

/**
 * Replicate signs webhooks Standard-Webhooks style:
 *   signed content = `${webhook-id}.${webhook-timestamp}.${body}`
 *   key            = base64-decode(secret without "whsec_" prefix)
 *   header         = space separated list of "v1,<base64 hmac-sha256>"
 */
export function verifyWebhookSignature(opts: {
  secret: string;
  id: string | null;
  timestamp: string | null;
  signatureHeader: string | null;
  body: string;
  toleranceSeconds?: number;
  now?: number;
}): boolean {
  const { secret, id, timestamp, signatureHeader, body } = opts;
  if (!id || !timestamp || !signatureHeader) return false;
  const ts = Number(timestamp);
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > (opts.toleranceSeconds ?? 300)) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest();
  for (const part of signatureHeader.split(" ")) {
    const [, sig] = part.split(",");
    if (!sig) continue;
    const got = Buffer.from(sig, "base64");
    if (got.length === expected.length && timingSafeEqual(got, expected)) return true;
  }
  return false;
}

export function signWebhook(secret: string, id: string, timestamp: string, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

let secretCache: { value: string; at: number } | undefined;

export async function getWebhookSecret(): Promise<string> {
  const cfg = getConfig();
  if (cfg.replicateWebhookSecret) return cfg.replicateWebhookSecret;
  if (secretCache && Date.now() - secretCache.at < 3600_000) return secretCache.value;
  const sql = await db();
  try {
    const { key } = await replicate().getWebhookSecret();
    secretCache = { value: key, at: Date.now() };
    await sql`insert into settings (key, value) values ('webhook_secret', ${json({ key })})
              on conflict (key) do update set value = excluded.value, updated_at = now()`;
    return key;
  } catch (e) {
    const [row] = await sql<
      { value: { key: string } }[]
    >`select value from settings where key = 'webhook_secret'`;
    if (row) return row.value.key;
    throw e;
  }
}

/** Webhook URL for predictions, or undefined when this deployment is not publicly reachable. */
export function webhookUrl(): string | undefined {
  const base = getConfig().publicBaseUrl;
  return base ? `${base.replace(/\/$/, "")}/api/webhooks/replicate` : undefined;
}
