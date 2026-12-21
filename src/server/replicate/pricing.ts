import { db, json } from "../db/client";
import { fixtureFor } from "./fixtures";

/**
 * Replicate pricing, modelled on the billing tiers Replicate publishes per model
 * (metric + criteria such as target resolution or "video_in" variant).
 *
 * Source order: manual override in Settings → refreshed copy (scraped from the
 * public model page) → bundled snapshot (retrieved 2026-12-20).
 */

export type Metric =
  | "video_output_duration_seconds"
  | "image_output_count"
  | "token_input_count"
  | "token_output_count"
  | "audio_output_count"
  | "audio_output_duration_seconds"
  | "character_input_count"
  | "predict_time_seconds";

interface Criterion {
  title: string;
  type: "equals" | "range";
  value: string | [number | null, number | null];
}
interface Price {
  metric: string;
  price: string;
  title: string;
}
interface Tier {
  criteria: Criterion[];
  prices: Price[];
}
export interface BillingConfig {
  current_tiers: Tier[];
  time_based?: { price_per_second: number };
}

export interface PricingInfo {
  model: string;
  billing: BillingConfig;
  source: "override" | "refreshed" | "snapshot" | "unknown";
  retrievedAt: string;
}

export interface CostContext {
  resolution?: string;
  /** Seedance 2.x bills differently when reference videos are supplied. */
  videoInput?: boolean;
}

export interface CostEstimate {
  usd: number;
  lines: { metric: string; units: number; unitPrice: number; usd: number }[];
  source: PricingInfo["source"];
  retrievedAt: string;
  unknown: boolean;
}

const memo = new Map<string, PricingInfo>();

export async function getPricing(model: string): Promise<PricingInfo> {
  const base = model.split(":")[0]!;
  const hit = memo.get(base);
  if (hit) return hit;
  const sql = await db();
  const [ov] = await sql<
    { value: { pricingOverrides?: Record<string, BillingConfig> } }[]
  >`select value from settings where key = 'studio'`;
  const override = ov?.value?.pricingOverrides?.[base];
  let info: PricingInfo | undefined;
  if (override && Array.isArray((override as BillingConfig).current_tiers)) {
    info = {
      model: base,
      billing: override,
      source: "override",
      retrievedAt: new Date().toISOString(),
    };
  } else {
    const [row] = await sql<
      { value: BillingConfig; updated_at: Date }[]
    >`select value, updated_at from settings where key = ${`pricing:${base}`}`;
    if (row)
      info = {
        model: base,
        billing: row.value,
        source: "refreshed",
        retrievedAt: row.updated_at.toISOString(),
      };
  }
  if (!info) {
    const fx = fixtureFor(base);
    info = fx?.billing
      ? {
          model: base,
          billing: fx.billing as BillingConfig,
          source: "snapshot",
          retrievedAt: fx.retrieved_at,
        }
      : { model: base, billing: { current_tiers: [] }, source: "unknown", retrievedAt: "" };
  }
  memo.set(base, info);
  return info;
}

export function clearPricingMemo(): void {
  memo.clear();
}

function parsePrice(p: Price): number {
  const v = Number(p.price.replace(/[^0-9.]/g, ""));
  const t = p.title.toLowerCase();
  if (t.includes("million")) return v / 1_000_000;
  if (t.includes("thousand")) return v / 1_000;
  return v;
}

function tierMatches(
  tier: Tier,
  ctx: CostContext,
  units: Partial<Record<Metric, number>>,
): boolean {
  return tier.criteria.every((c) => {
    const title = c.title.toLowerCase();
    if (title.includes("resolution"))
      return ctx.resolution === undefined || c.value === ctx.resolution;
    if (title.includes("variant"))
      return c.value === (ctx.videoInput ? "video_in" : "non_video_in");
    if (c.type === "range" && Array.isArray(c.value)) {
      const n = units.token_input_count ?? 0;
      const [lo, hi] = c.value;
      return (lo === null || n > lo) && (hi === null || n <= hi);
    }
    return true;
  });
}

export function priceUnits(
  info: PricingInfo,
  units: Partial<Record<Metric, number>>,
  ctx: CostContext = {},
): CostEstimate {
  const lines: CostEstimate["lines"] = [];
  const tiers = info.billing.current_tiers ?? [];
  let unknown = false;
  if (info.billing.time_based && units.predict_time_seconds !== undefined) {
    const unit = info.billing.time_based.price_per_second;
    lines.push({
      metric: "predict_time_seconds",
      units: units.predict_time_seconds,
      unitPrice: unit,
      usd: unit * units.predict_time_seconds,
    });
  }
  for (const [metric, n] of Object.entries(units) as [Metric, number][]) {
    if (metric === "predict_time_seconds" || !n) continue;
    const candidates = tiers.filter((t) => t.prices.some((p) => p.metric === metric));
    const tier =
      candidates.find((t) => tierMatches(t, ctx, units)) ??
      // Requested resolution not billed separately (e.g. 1080p on a model without it): use the closest higher tier.
      candidates[candidates.length - 1];
    const price = tier?.prices.find((p) => p.metric === metric);
    if (!price) {
      unknown = true;
      continue;
    }
    const unit = parsePrice(price);
    lines.push({ metric, units: n, unitPrice: unit, usd: unit * n });
  }
  if (tiers.length === 0 && !info.billing.time_based) unknown = true;
  return {
    usd: round(lines.reduce((a, l) => a + l.usd, 0)),
    lines,
    source: info.source,
    retrievedAt: info.retrievedAt,
    unknown,
  };
}

export async function estimate(
  model: string,
  units: Partial<Record<Metric, number>>,
  ctx: CostContext = {},
): Promise<CostEstimate> {
  return priceUnits(await getPricing(model), units, ctx);
}

/** Refresh pricing from the public model page (best effort; Replicate has no pricing API). */
export async function refreshPricing(model: string): Promise<PricingInfo> {
  const base = model.split(":")[0]!;
  const res = await fetch(`https://replicate.com/${base}`);
  const html = await res.text();
  const i = html.indexOf('"billingConfig":');
  if (i < 0) throw new Error(`No billing information found for ${base}`);
  const start = html.indexOf("{", i);
  if (
    html
      .slice(i + 16, start)
      .trim()
      .startsWith("null")
  )
    throw new Error(`${base} is billed by hardware time`);
  let depth = 0;
  let j = start;
  for (; j < html.length; j++) {
    if (html[j] === "{") depth++;
    else if (html[j] === "}" && --depth === 0) break;
  }
  const billing = JSON.parse(html.slice(start, j + 1)) as BillingConfig;
  const sql = await db();
  await sql`insert into settings (key, value, updated_at) values (${`pricing:${base}`}, ${json(billing)}, now())
            on conflict (key) do update set value = excluded.value, updated_at = now()`;
  memo.delete(base);
  return getPricing(base);
}

export function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** Rough token estimate for planning-model calls (≈4 chars/token; images ≈ 1,100 tokens). */
export function approxTokens(text: string, images = 0, videoSeconds = 0): number {
  return Math.ceil(text.length / 4) + images * 1100 + Math.ceil(videoSeconds * 300);
}
