import { StudioSettingsSchema, defaultSettings, type StudioSettings } from "@/domain/settings";

import { db, json } from "./db/client";
import { clearPricingMemo } from "./replicate/pricing";

export async function getSettings(): Promise<StudioSettings> {
  const sql = await db();
  const [row] = await sql<{ value: unknown }[]>`select value from settings where key = 'studio'`;
  if (!row) return defaultSettings();
  const parsed = StudioSettingsSchema.safeParse(mergeDeep(defaultSettings(), row.value));
  return parsed.success ? parsed.data : defaultSettings();
}

export async function saveSettings(patch: unknown): Promise<StudioSettings> {
  const current = await getSettings();
  const next = StudioSettingsSchema.parse(mergeDeep(current, patch));
  const sql = await db();
  await sql`insert into settings (key, value, updated_at) values ('studio', ${json(next)}, now())
            on conflict (key) do update set value = excluded.value, updated_at = now()`;
  clearPricingMemo();
  return next;
}

function mergeDeep(a: unknown, b: unknown): unknown {
  if (b === undefined) return a;
  if (
    a &&
    b &&
    typeof a === "object" &&
    typeof b === "object" &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    const out: Record<string, unknown> = { ...(a as Record<string, unknown>) };
    for (const [k, v] of Object.entries(b as Record<string, unknown>))
      out[k] = mergeDeep(out[k], v);
    return out;
  }
  return b;
}
