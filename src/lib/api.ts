/**
 * Browser-side API client. Talks only to this app's /api routes; provider
 * credentials never reach the browser.
 */
import type { Screenplay, Shot } from "@/domain/schemas";
import type { MovieParams, StudioSettings } from "@/domain/settings";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public issues?: string[],
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers ?? {});
  if (init?.body && !(init.body instanceof FormData))
    headers.set("content-type", "application/json");
  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : {};
  if (!res.ok) {
    const d = data as { error?: string; issues?: string[] };
    throw new ApiError(res.status, d.error ?? `Request failed (${res.status})`, d.issues);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(
      path,
      body === undefined ? { method: "POST" } : { method: "POST", body: JSON.stringify(body) },
    ),
  put: <T>(path: string, body: unknown) =>
    request<T>(path, { method: "PUT", body: JSON.stringify(body) }),
  patch: <T>(path: string, body: unknown) =>
    request<T>(path, { method: "PATCH", body: JSON.stringify(body) }),
};

export interface Asset {
  id: string;
  kind: "image" | "video" | "audio" | "document" | "data";
  role: string;
  filename: string;
  mime: string;
  bytes: number;
  width: number | null;
  height: number | null;
  duration: number | null;
  url: string;
  approved: boolean;
  createdAt: string;
}

/** Upload with progress (XHR, since fetch has no upload progress). */
export function uploadFiles(
  files: File[],
  role: string,
  onProgress?: (p: number) => void,
): Promise<Asset[]> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append("role", role);
    for (const f of files) form.append("files", f, f.name);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/uploads");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText) as { assets?: Asset[]; error?: string };
        if (xhr.status >= 300) reject(new ApiError(xhr.status, data.error ?? "Upload failed"));
        else resolve(data.assets ?? []);
      } catch {
        reject(new ApiError(xhr.status, "Upload failed"));
      }
    };
    xhr.onerror = () => reject(new ApiError(0, "Network error during upload"));
    xhr.send(form);
  });
}

export interface MovieSummary {
  /** Made in the pet movie flow (/pets). */
  isPetMovie: boolean;
  id: string;
  title: string;
  mode: MovieParams["mode"];
  status:
    "queued" | "running" | "awaiting_approval" | "paused" | "completed" | "failed" | "canceled";
  stage: string;
  stageProgress: number;
  durationTarget: number;
  quality: string;
  genre: string;
  budgetUsd: number | null;
  estimatedCost: number;
  confirmedCost: number;
  inFlightCost: number;
  pauseReason: string | null;
  error: string | null;
  finalUrl: string | null;
  thumbnailUrl: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface Cue {
  index: number;
  start: number;
  end: number;
  speaker: string;
  texts: Record<string, string>;
}

export interface Take {
  id: string;
  attempt: number;
  specVersion: number;
  clipUrl: string | null;
  thumbnailUrl: string | null;
  score: number | null;
  passed: boolean | null;
  qc: {
    scores?: Record<string, number>;
    summary?: string;
    issues?: string[];
    technical?: Record<string, unknown>;
    prompt_fixes?: string[];
  } | null;
  prompt: string;
  inputSummary: Record<string, unknown>;
  createdAt: string;
}

export interface ShotView {
  id: string;
  key: string;
  order: number;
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
  specVersion: number;
  qcScore: number | null;
  error: string | null;
  bestTakeId: string | null;
  thumbnailUrl: string | null;
  previewUrl: string | null;
  previewCurrent: boolean;
  previewNote: string | null;
  spec: Shot;
  takes: Take[];
  cost: number;
}

export interface MovieDetail {
  movie: MovieSummary & {
    params: MovieParams;
    screenplay: Screenplay | null;
    storyboardMeta: {
      title: string;
      targetDuration: number;
      music: { style: string; cues: { at: number; description: string }[] };
      version: number;
    } | null;
    edit: {
      timeline: { shotId: string; enabled: boolean }[];
      audio: {
        musicVolumeDb?: number;
        dialogueGainDb?: number;
        musicEnabled?: boolean;
        sfxEnabled?: boolean;
        scoreAssetId?: string;
        sfx?: { at: number; description: string }[];
      };
      subtitles: { cues: Cue[]; aligned?: boolean; edited?: boolean } | null;
      colorGrade: string | null;
      burnInSubtitles: boolean;
      exportReport: Record<string, unknown> | null;
      needsExport: boolean;
    };
    exportVersion: number;
    subtitleTracks: { language: string; srtUrl: string | null; vttUrl: string | null }[];
    cancelRequested: boolean;
    previewApprovedAt: string | null;
    contentRating: "general" | "pg13";
    finishEstimateUsd: number | null;
  };
  stages: readonly { key: string; label: string }[];
  shots: ShotView[];
  events: {
    id: number;
    stage: string | null;
    level: string;
    message: string;
    created_at: string;
  }[];
  predictions: {
    id: string;
    purpose: string;
    purpose_key: string;
    model: string;
    status: string;
    estimated_cost: number;
    confirmed_cost: number | null;
    cost_basis: string | null;
    shot_id: string | null;
    error: string | null;
    created_at: string;
    completed_at: string | null;
  }[];
  costs: { estimated: number; confirmed: number; committed: number; inFlight: number };
}

export interface CostEstimate {
  total: number;
  budgetUsd: number;
  withinBudget: boolean;
  lines: { label: string; usd: number; detail: string }[];
  assumptions: string[];
  pricingSources: { model: string; source: string; retrievedAt: string; unknown: boolean }[];
  videoSeconds: number;
  shots: number;
  resolution: string;
}

export interface LibraryItem {
  id: string;
  code: string;
  name: string;
  kind?: string;
  approved: boolean;
  profile: Record<string, unknown> & {
    name?: string;
    description?: string;
    facial_identity?: string;
    personality?: string;
    wardrobe?: { id: string; name: string; description: string }[];
    voice?: { description?: string; tts_voice_id?: string | null };
  };
  refs: Record<string, string>;
  refUrls: Record<string, string | null>;
}

export interface StatusInfo {
  providerMode: "mock" | "replicate";
  replicateTokenConfigured: boolean;
  elevenlabsConfigured: boolean;
  voiceModel: string;
  webhooksEnabled: boolean;
  publicBaseUrl: string | null;
  workersOnline: number;
}

export type { StudioSettings, MovieParams };

export function usd(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  return `$${n.toFixed(n !== 0 && Math.abs(n) < 0.1 ? 3 : digits)}`;
}

export function seconds(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  const m = Math.floor(n / 60);
  const s = Math.round(n % 60);
  return m ? `${m}:${String(s).padStart(2, "0")}` : `${s}s`;
}

export function timeAgo(iso: string): string {
  const d = (Date.now() - new Date(iso).getTime()) / 1000;
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

/** "@CHAR_ELENA lifts @PROP_SILVER_CLOCHE" → "Elena lifts silver cloche" for display. */
export function humanize(text: string): string {
  return text.replace(/@([A-Z][A-Z0-9_]+)/g, (_m, code: string) => {
    const parts = code.split("_");
    const kind = parts[0];
    const words = parts.slice(1).map((w) => w.toLowerCase());
    if (!words.length) return code;
    if (kind === "CHAR") return words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");
    return words.join(" ");
  });
}
