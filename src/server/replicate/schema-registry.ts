import { db, json } from "../db/client";
import { replicate } from "./client";
import { fixtureFor } from "./fixtures";

/**
 * Live model input schemas. Fetched from the Replicate API (latest version's
 * OpenAPI schema) and cached in the database for 12h. Bundled fixtures captured
 * from replicate.com are used only when the API cannot be reached.
 */
export interface JsonSchemaProp {
  type?: string;
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  nullable?: boolean;
  description?: string;
  items?: { type?: string; format?: string };
  format?: string;
  allOf?: { $ref?: string; enum?: unknown[] }[];
  "x-order"?: number;
}

export interface InputSchema {
  properties: Record<string, JsonSchemaProp>;
  required?: string[];
}

export interface ModelSchemaInfo {
  model: string;
  version: string | null;
  input: InputSchema;
  source: "api" | "cache" | "fixture";
  fetchedAt: string;
}

const TTL_MS = 12 * 60 * 60 * 1000;
const memo = new Map<string, ModelSchemaInfo>();

function resolveEnums(schema: InputSchema, all: Record<string, unknown>): InputSchema {
  // Replicate often expresses enums as allOf: [{$ref: "#/components/schemas/resolution"}].
  const props: Record<string, JsonSchemaProp> = {};
  for (const [k, v] of Object.entries(schema.properties ?? {})) {
    const p = { ...v };
    const ref = p.allOf?.[0]?.$ref;
    if (ref) {
      const target = all[ref.split("/").pop()!] as JsonSchemaProp | undefined;
      if (target?.enum) {
        p.enum = target.enum;
        p.type = target.type ?? "string";
      }
    }
    props[k] = p;
  }
  return { properties: props, ...(schema.required ? { required: schema.required } : {}) };
}

export async function getModelSchema(
  model: string,
  opts: { forceRefresh?: boolean } = {},
): Promise<ModelSchemaInfo> {
  const hit = memo.get(model);
  if (hit && !opts.forceRefresh && Date.now() - Date.parse(hit.fetchedAt) < TTL_MS) return hit;
  const sql = await db();
  const key = `schema:${model}`;
  if (!opts.forceRefresh) {
    const [row] = await sql<
      { value: ModelSchemaInfo; updated_at: Date }[]
    >`select value, updated_at from settings where key = ${key}`;
    if (row && Date.now() - row.updated_at.getTime() < TTL_MS) {
      const info = { ...row.value, source: "cache" as const };
      memo.set(model, info);
      return info;
    }
  }
  try {
    const m = await replicate().getModel(model);
    const all = (m.latest_version?.openapi_schema?.components?.schemas ?? {}) as Record<
      string,
      unknown
    >;
    const input = all["Input"] as InputSchema | undefined;
    if (!input?.properties) throw new Error(`Model ${model} exposes no input schema`);
    const info: ModelSchemaInfo = {
      model,
      version: m.latest_version?.id ?? null,
      input: resolveEnums(input, all),
      source: "api",
      fetchedAt: new Date().toISOString(),
    };
    await sql`insert into settings (key, value, updated_at) values (${key}, ${json(info)}, now())
              on conflict (key) do update set value = excluded.value, updated_at = now()`;
    memo.set(model, info);
    return info;
  } catch (e) {
    const [row] = await sql<
      { value: ModelSchemaInfo }[]
    >`select value from settings where key = ${key}`;
    if (row) return { ...row.value, source: "cache" };
    const fx = fixtureFor(model);
    if (fx?.input_schema) {
      const info: ModelSchemaInfo = {
        model,
        version: null,
        input: fx.input_schema as InputSchema,
        source: "fixture",
        fetchedAt: fx.retrieved_at,
      };
      memo.set(model, info);
      return info;
    }
    throw e;
  }
}

export function clearSchemaMemo(): void {
  memo.clear();
}

export interface ValidationResult {
  input: Record<string, unknown>;
  dropped: string[];
  errors: string[];
}

/**
 * Validate (and conservatively clean) a model input against its live schema:
 * unknown keys are dropped, enums/ranges/types are checked. Errors block submission.
 */
export function validateInput(
  schema: InputSchema,
  input: Record<string, unknown>,
): ValidationResult {
  const out: Record<string, unknown> = {};
  const dropped: string[] = [];
  const errors: string[] = [];
  for (const [k, v] of Object.entries(input)) {
    const p = schema.properties[k];
    if (!p) {
      dropped.push(k);
      continue;
    }
    if (v === undefined || v === null) {
      if (!p.nullable && v === null) dropped.push(k);
      continue;
    }
    if (p.enum && !p.enum.includes(v)) {
      errors.push(`${k}=${JSON.stringify(v)} is not one of ${JSON.stringify(p.enum)}`);
      continue;
    }
    if (p.type === "integer" && (typeof v !== "number" || !Number.isInteger(v)))
      errors.push(`${k} must be an integer`);
    if (p.type === "number" && typeof v !== "number") errors.push(`${k} must be a number`);
    if (p.type === "boolean" && typeof v !== "boolean") errors.push(`${k} must be a boolean`);
    if (p.type === "string" && typeof v !== "string") errors.push(`${k} must be a string`);
    if (p.type === "array" && !Array.isArray(v)) errors.push(`${k} must be an array`);
    if (typeof v === "number") {
      if (p.minimum !== undefined && v < p.minimum)
        errors.push(`${k}=${v} is below minimum ${p.minimum}`);
      if (p.maximum !== undefined && v > p.maximum)
        errors.push(`${k}=${v} is above maximum ${p.maximum}`);
    }
    if (Array.isArray(v)) {
      const lim = describedLimit(p.description);
      if (lim.maxItems !== undefined && v.length > lim.maxItems)
        errors.push(`${k} has ${v.length} items; the model accepts up to ${lim.maxItems}`);
      if (v.length === 0) continue; // omit empty arrays
    }
    out[k] = v;
  }
  for (const r of schema.required ?? [])
    if (!(r in out)) errors.push(`Missing required input "${r}"`);
  return { input: out, dropped, errors };
}

/** Parse limits that Replicate only states in prose, e.g. "up to 30" / "combined duration max 30s". */
export function describedLimit(description?: string): {
  maxItems?: number;
  maxTotalSeconds?: number;
} {
  if (!description) return {};
  const r: { maxItems?: number; maxTotalSeconds?: number } = {};
  // A count of items, never a size or duration: "max 10 images, each up to 7MB" means 10.
  const counted =
    /^(?:|images?|items?|files?|videos?|audios?|references?|reference images?|elements?|clips?)$/i;
  for (const m of description.matchAll(
    /(?:up to|max(?:imum)?(?: of)?)\s+(\d+)(\s*[a-z]+(?: images?)?)?/gi,
  )) {
    const unit = (m[2] ?? "").trim();
    if (counted.test(unit) || /^reference/i.test(unit)) {
      r.maxItems = Number(m[1]);
      break;
    }
  }
  const range = r.maxItems === undefined ? description.match(/\((\d+)-(\d+) images?\)/i) : null;
  if (range) r.maxItems = Number(range[2]);
  const secs = description.match(/(?:combined|total) duration max (\d+)\s*s/i);
  if (secs) r.maxTotalSeconds = Number(secs[1]);
  return r;
}
