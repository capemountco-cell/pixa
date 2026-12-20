import fs from "node:fs/promises";
import path from "node:path";

import { getConfig } from "../config";

export type PredictionStatus =
  "starting" | "processing" | "succeeded" | "failed" | "canceled" | "aborted";

export interface ReplicatePrediction {
  id: string;
  model: string;
  version: string;
  input: Record<string, unknown>;
  output: unknown;
  status: PredictionStatus;
  error: unknown;
  logs?: string;
  metrics?: Record<string, number>;
  created_at: string;
  started_at?: string | null;
  completed_at?: string | null;
  urls?: { get?: string; cancel?: string; stream?: string; web?: string };
}

export interface ReplicateModel {
  owner: string;
  name: string;
  latest_version?: {
    id: string;
    openapi_schema?: {
      components?: { schemas?: Record<string, unknown> };
    };
  } | null;
}

export class ReplicateError extends Error {
  constructor(
    message: string,
    public status: number,
    public body: string,
  ) {
    super(message);
  }
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500 || this.status === 0;
  }
}

/** Minimal, dependency-free client for the official Replicate HTTP API. */
/** owner/name -> latest version id, for models that need the version endpoint. */
const communityVersions = new Map<string, string>();

export function resetCommunityVersionCache(): void {
  communityVersions.clear();
}

export class ReplicateClient {
  constructor(
    private base = getConfig().replicateApiBase,
    private token = getConfig().replicateApiToken,
  ) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { ...extra };
    if (this.token) h["Authorization"] = `Bearer ${this.token}`;
    return h;
  }

  private async request<T>(method: string, p: string, body?: unknown, attempt = 0): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${p}`, {
        method,
        headers: this.headers(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (e) {
      if (attempt < 4) {
        await sleep(1000 * 2 ** attempt);
        return this.request(method, p, body, attempt + 1);
      }
      throw new ReplicateError(`Network error calling Replicate: ${String(e)}`, 0, "");
    }
    const text = await res.text();
    if (!res.ok) {
      const err = new ReplicateError(
        `Replicate ${method} ${p} failed: ${res.status} ${text.slice(0, 500)}`,
        res.status,
        text,
      );
      // Only retry idempotent reads automatically. Prediction creation is never blindly
      // retried here: the caller reconciles to avoid duplicate paid predictions.
      // A 429 is the exception: Replicate refused to create anything (rate limit, which
      // drops to 6/min while the balance is under $5), so waiting and retrying is safe.
      const throttled = res.status === 429 && attempt < 8;
      if (throttled || (err.retryable && method === "GET" && attempt < 4)) {
        let ra = Number(res.headers.get("retry-after"));
        if (!(ra > 0)) ra = Number((/"retry_after":\s*(\d+(?:\.\d+)?)/.exec(text) ?? [])[1]);
        if (throttled && !(ra > 0)) ra = 10;
        await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 1000 * 2 ** attempt);
        return this.request(method, p, body, attempt + 1);
      }
      throw err;
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  getModel(model: string): Promise<ReplicateModel> {
    const [owner, name] = splitModel(model);
    return this.request("GET", `/v1/models/${owner}/${name}`);
  }

  /**
   * Create a prediction. `model` may be "owner/name" (official model endpoint) or
   * "owner/name:version" (version endpoint).
   */
  createPrediction(
    model: string,
    input: Record<string, unknown>,
    opts: { webhook?: string | undefined } = {},
  ): Promise<ReplicatePrediction> {
    const extra: Record<string, unknown> = {};
    if (opts.webhook) {
      extra["webhook"] = opts.webhook;
      extra["webhook_events_filter"] = ["completed"];
    }
    const [ownerName, version] = model.split(":");
    if (version) return this.request("POST", `/v1/predictions`, { version, input, ...extra });
    const cached = communityVersions.get(ownerName!);
    if (cached)
      return this.request("POST", `/v1/predictions`, { version: cached, input, ...extra });
    const [owner, name] = splitModel(ownerName!);
    return this.request<ReplicatePrediction>("POST", `/v1/models/${owner}/${name}/predictions`, {
      input,
      ...extra,
    }).catch(async (e: unknown) => {
      // Community models (e.g. openai/whisper) are not served by the official-model
      // endpoint and answer 404. A 404 means nothing was created, so it is safe to
      // resolve the latest version and create through the version endpoint instead.
      if (!(e instanceof ReplicateError) || e.status !== 404) throw e;
      const m = await this.getModel(ownerName!);
      const v = m.latest_version?.id;
      if (!v) throw e;
      communityVersions.set(ownerName!, v);
      return this.request<ReplicatePrediction>("POST", `/v1/predictions`, {
        version: v,
        input,
        ...extra,
      });
    });
  }

  getPrediction(id: string): Promise<ReplicatePrediction> {
    return this.request("GET", `/v1/predictions/${encodeURIComponent(id)}`);
  }

  cancelPrediction(id: string): Promise<ReplicatePrediction> {
    return this.request("POST", `/v1/predictions/${encodeURIComponent(id)}/cancel`);
  }

  listPredictions(
    cursorUrl?: string,
  ): Promise<{ next: string | null; results: ReplicatePrediction[] }> {
    const p = cursorUrl ? cursorUrl.replace(this.base, "") : "/v1/predictions";
    return this.request("GET", p);
  }

  getWebhookSecret(): Promise<{ key: string }> {
    return this.request("GET", "/v1/webhooks/default/secret");
  }

  /** Upload a local file via the Files API; returns a URL usable as model input. */
  async uploadFile(filePath: string, mime: string): Promise<string> {
    const data = await fs.readFile(filePath);
    const form = new FormData();
    form.append("content", new Blob([data], { type: mime }), path.basename(filePath));
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(`${this.base}/v1/files`, {
          method: "POST",
          headers: this.headers(),
          body: form,
        });
        const text = await res.text();
        if (!res.ok)
          throw new ReplicateError(
            `File upload failed: ${res.status} ${text.slice(0, 300)}`,
            res.status,
            text,
          );
        const j = JSON.parse(text) as { urls?: { get?: string } };
        if (!j.urls?.get) throw new ReplicateError("File upload returned no URL", res.status, text);
        return j.urls.get;
      } catch (e) {
        lastErr = e;
        if (e instanceof ReplicateError && !e.retryable) throw e;
        await sleep(1000 * 2 ** attempt);
      }
    }
    throw lastErr;
  }

  /** Headers needed to download provider outputs (Files API URLs require auth). */
  downloadHeaders(url: string): Record<string, string> {
    if (url.startsWith(this.base) && this.token) return { Authorization: `Bearer ${this.token}` };
    return {};
  }
}

export function splitModel(model: string): [string, string] {
  const [owner, name] = model.split(":")[0]!.split("/");
  if (!owner || !name) throw new Error(`Invalid model identifier "${model}" (expected owner/name)`);
  return [owner, name];
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

let clientInstance: ReplicateClient | undefined;
export function replicate(): ReplicateClient {
  if (!clientInstance) clientInstance = new ReplicateClient();
  return clientInstance;
}
export function resetReplicateForTests(): void {
  clientInstance = undefined;
}
