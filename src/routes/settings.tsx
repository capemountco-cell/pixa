import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, RefreshCw, Save } from "lucide-react";
import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { toast } from "sonner";

import { PageHeader } from "@/components/studio/AppShell";
import { api, seconds, usd, type StatusInfo, type StudioSettings } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Toggle } from "@/components/studio/Toggle";

export const Route = createFileRoute("/settings")({
  head: () => ({
    meta: [
      { title: "Settings — Pixa" },
      { name: "description", content: "Models, production defaults, budgets and usage." },
      { property: "og:title", content: "Settings — Pixa" },
      { property: "og:description", content: "Models, production defaults, budgets and usage." },
    ],
  }),
  component: SettingsPage,
});

type Tab = "production" | "models" | "usage" | "connection";

function SettingsPage() {
  const [tab, setTab] = useState<Tab>("production");
  const q = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get<{ settings: StudioSettings; status: StatusInfo }>("/api/settings"),
  });
  return (
    <div className="pb-16">
      <PageHeader
        title="Settings"
        subtitle="Studio-wide defaults. API credentials are configured on the server as environment variables and never sent to the browser."
      />
      <div className="mb-6 flex gap-1 border-b border-border px-6 md:px-10">
        {(
          [
            ["production", "Production"],
            ["models", "Models"],
            ["usage", "Usage & costs"],
            ["connection", "Connection"],
          ] as [Tab, string][]
        ).map(([k, l]) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={cn(
              "-mb-px border-b-2 px-3 py-2.5 text-sm",
              tab === k
                ? "border-primary"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {l}
          </button>
        ))}
      </div>
      <div className="px-6 md:px-10">
        {q.data && tab === "production" && <ProductionForm settings={q.data.settings} />}
        {q.data && tab === "models" && <ModelsForm settings={q.data.settings} />}
        {tab === "usage" && <Usage />}
        {q.data && tab === "connection" && <Connection status={q.data.status} />}
      </div>
    </div>
  );
}

function useSave() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: unknown) => api.put("/api/settings", patch),
    onSuccess: () => {
      toast.success("Settings saved");
      void qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e) => toast.error((e as Error).message),
  });
}

function ProductionForm({ settings }: { settings: StudioSettings }) {
  const [p, setP] = useState(settings.production);
  useEffect(() => setP(settings.production), [settings.production]);
  const save = useSave();
  const num = (
    k: keyof typeof p,
    label: string,
    opts: { min?: number; max?: number; step?: number; hint?: string } = {},
  ) => (
    <label className="block">
      <div className="mb-1.5 text-xs font-medium text-muted-foreground">{label}</div>
      <input
        type="number"
        className="input"
        value={p[k] as number}
        min={opts.min}
        max={opts.max}
        step={opts.step ?? 1}
        onChange={(e) => setP({ ...p, [k]: Number(e.target.value) })}
      />
      {opts.hint && <div className="mt-1 text-[11px] text-muted-foreground">{opts.hint}</div>}
    </label>
  );
  const bool = (k: keyof typeof p, label: string, hint?: string) => (
    <Toggle
      label={label}
      hint={hint}
      value={p[k] as boolean}
      onChange={(v) => setP({ ...p, [k]: v })}
    />
  );
  return (
    <div className="max-w-4xl space-y-8">
      <Card title="Budget & retries">
        <div className="grid gap-4 sm:grid-cols-3">
          {num("defaultBudgetUsd", "Default budget per movie (USD)", {
            min: 1,
            hint: "Production pauses before any request that would exceed it",
          })}
          {num("maxRetriesPerShot", "Max retries per shot", { min: 0, max: 6 })}
          {num("renderConcurrency", "Concurrent renders", { min: 1, max: 16 })}
          {num("qcPassScore", "QC pass score (0–10)", { min: 0, max: 10, step: 0.5 })}
          {num("expectedRetryRate", "Expected retry rate (for estimates)", {
            min: 0,
            max: 2,
            step: 0.05,
          })}
        </div>
      </Card>
      <Card title="Generation">
        <div className="grid gap-5 sm:grid-cols-2">
          <label className="block">
            <div className="mb-1.5 text-xs font-medium text-muted-foreground">Dialogue audio</div>
            <select
              className="input"
              value={p.audioMode}
              onChange={(e) => setP({ ...p, audioMode: e.target.value as typeof p.audioMode })}
            >
              <option value="native">Native Seedance audio</option>
              <option value="voice_refs">Seedance + character voice references</option>
              <option value="tts_lipsync">TTS voices + Seedance lip-sync</option>
            </select>
          </label>
          <div className="space-y-4">
            {bool(
              "generateMissingReferences",
              "Generate missing character views",
              "Front, ¾, side, full-body and expression sheets, generated once",
            )}
            {bool(
              "chainLastFrame",
              "Chain continuous shots",
              "Continuous shots start from the previous shot's last frame",
            )}
          </div>
        </div>
      </Card>
      <Card title="Post-production">
        <div className="grid gap-5 sm:grid-cols-2">
          <div className="space-y-4">
            {bool("addScore", "Original background score")}
            {bool("addPostSfx", "Post sound effects")}
            {bool("burnInSubtitles", "Burn captions into the video by default")}
            {bool(
              "embedSubtitleTracks",
              "Embed caption tracks in the MP4",
              "Off: captions ship as separate SRT/VTT files. Some players show embedded tracks automatically.",
            )}
          </div>
          <div className="grid gap-4">
            <label className="block">
              <div className="mb-1.5 text-xs font-medium text-muted-foreground">
                Default content rating
              </div>
              <select
                className="input"
                value={p.contentRating}
                onChange={(e) =>
                  setP({ ...p, contentRating: e.target.value as typeof p.contentRating })
                }
              >
                <option value="general">General</option>
                <option value="pg13">PG-13</option>
              </select>
            </label>
            <label className="block">
              <div className="mb-1.5 text-xs font-medium text-muted-foreground">Color grade</div>
              <select
                className="input"
                value={p.colorGrade}
                onChange={(e) => setP({ ...p, colorGrade: e.target.value as typeof p.colorGrade })}
              >
                <option value="none">None</option>
                <option value="warm_golden">Warm golden</option>
                <option value="soft_film">Soft film</option>
                <option value="teal_orange">Teal & orange</option>
              </select>
            </label>
            <label className="block">
              <div className="mb-1.5 text-xs font-medium text-muted-foreground">Frame rate</div>
              <select
                className="input"
                value={p.fps}
                onChange={(e) => setP({ ...p, fps: Number(e.target.value) as 24 | 30 })}
              >
                <option value={24}>24 fps</option>
                <option value={30}>30 fps</option>
              </select>
            </label>
            {num("targetLufs", "Loudness target (LUFS)", { min: -30, max: -8 })}
            {num("musicDuckDb", "Music ducking under dialogue (dB)", { min: -30, max: 0 })}
          </div>
        </div>
      </Card>
      <button
        className="btn btn-primary"
        onClick={() => save.mutate({ production: p })}
        disabled={save.isPending}
      >
        <Save className="h-4 w-4" /> Save
      </button>
    </div>
  );
}

const MODEL_FIELDS: [keyof StudioSettings["models"], string, string][] = [
  ["video", "Video (standard & premium)", "Seedance model used for final renders"],
  ["videoDraft", "Video (draft)", "e.g. bytedance/seedance-2.0-fast for cheaper previews"],
  ["planner", "Screenwriter / storyboard LLM", "Multimodal LLM for writing, storyboards, QC"],
  ["vision", "Reference analysis", "Must accept images (and ideally video)"],
  ["image", "Reference image generation", "Character sheets, locations, props"],
  ["transcription", "Transcription", "Reference audio and subtitle alignment"],
  ["tts", "Voices (TTS)", "Voice references and TTS lip-sync mode"],
  ["music", "Music", "Background score"],
  ["sfx", "Sound effects", ""],
];

function ModelsForm({ settings }: { settings: StudioSettings }) {
  const [m, setM] = useState(settings.models);
  const save = useSave();
  const refresh = useMutation({
    mutationFn: () =>
      api.post<{ results: { model: string; schema: string; pricing: string; error?: string }[] }>(
        "/api/settings/refresh",
      ),
    onError: (e) => toast.error((e as Error).message),
  });
  return (
    <div className="max-w-4xl space-y-6">
      <Card title="Models">
        <div className="grid gap-4 sm:grid-cols-2">
          {MODEL_FIELDS.map(([k, label, hint]) => (
            <label key={k} className="block">
              <div className="mb-1.5 text-xs font-medium text-muted-foreground">{label}</div>
              <input
                className="input font-mono"
                value={m[k]}
                onChange={(e) => setM({ ...m, [k]: e.target.value })}
              />
              {hint && <div className="mt-1 text-[11px] text-muted-foreground">{hint}</div>}
            </label>
          ))}
        </div>
        <p className="mt-4 text-[11px] text-muted-foreground">
          Input schemas are read from Replicate at runtime and every request is validated against
          them; prompts and reference labels are adapted per model. Pricing comes from each model's
          published billing configuration.
        </p>
      </Card>
      <div className="flex gap-2">
        <button
          className="btn btn-primary"
          onClick={() => save.mutate({ models: m })}
          disabled={save.isPending}
        >
          <Save className="h-4 w-4" /> Save
        </button>
        <button className="btn" onClick={() => refresh.mutate()} disabled={refresh.isPending}>
          {refresh.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <RefreshCw className="h-4 w-4" />
          )}{" "}
          Refresh schemas & prices
        </button>
      </div>
      {refresh.data && (
        <table className="w-full text-xs">
          <tbody>
            {refresh.data.results.map((r) => (
              <tr key={r.model} className="border-t border-border">
                <td className="py-2 font-mono">{r.model}</td>
                <td className="py-2 text-muted-foreground">schema: {r.schema}</td>
                <td className="py-2 text-muted-foreground">pricing: {r.pricing}</td>
                <td className="py-2 text-destructive">{r.error}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

interface UsageData {
  byModel: {
    model: string;
    purpose: string;
    n: number;
    succeeded: number;
    failed: number;
    estimated: number;
    confirmed: number;
  }[];
  totals: { n: number; estimated: number; confirmed: number; video_seconds: number };
  movies: {
    id: string;
    title: string;
    status: string;
    created_at: string;
    estimated_cost: number;
    confirmed: number;
    final_duration: number | null;
    video_seconds: number;
  }[];
  daily: { day: string; confirmed: number; estimated: number }[];
}

function Usage() {
  const q = useQuery({ queryKey: ["usage"], queryFn: () => api.get<UsageData>("/api/usage") });
  const d = q.data;
  if (!d) return <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />;
  const byModel = Object.values(
    d.byModel.reduce<
      Record<
        string,
        { model: string; n: number; confirmed: number; estimated: number; failed: number }
      >
    >((acc, r) => {
      const cur = (acc[r.model] ??= {
        model: r.model,
        n: 0,
        confirmed: 0,
        estimated: 0,
        failed: 0,
      });
      cur.n += r.n;
      cur.confirmed += r.confirmed;
      cur.estimated += r.estimated;
      cur.failed += r.failed;
      return acc;
    }, {}),
  ).sort((a, b) => b.confirmed - a.confirmed);
  return (
    <div className="space-y-6">
      <div className="grid gap-3 sm:grid-cols-4">
        <Kpi label="Confirmed spend" value={usd(d.totals.confirmed)} />
        <Kpi label="Estimated (reserved)" value={usd(d.totals.estimated)} />
        <Kpi label="Generated video" value={seconds(d.totals.video_seconds)} />
        <Kpi label="Predictions" value={String(d.totals.n)} />
      </div>
      {d.daily.length > 0 && (
        <Card title="Daily spend">
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={d.daily}>
                <CartesianGrid stroke="var(--border)" vertical={false} />
                <XAxis dataKey="day" tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} />
                <YAxis
                  tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                  tickFormatter={(v: number) => `$${v}`}
                />
                <Tooltip
                  contentStyle={{
                    background: "var(--popover)",
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    fontSize: 12,
                  }}
                  formatter={(v: number) => usd(v)}
                />
                <Bar
                  dataKey="confirmed"
                  name="Confirmed"
                  fill="var(--chart-1)"
                  radius={[4, 4, 0, 0]}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
      )}
      <div className="grid gap-6 xl:grid-cols-2">
        <Card title="By model">
          <table className="w-full text-xs">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="pb-2 font-medium">Model</th>
                <th className="pb-2 text-right font-medium">Requests</th>
                <th className="pb-2 text-right font-medium">Failed</th>
                <th className="pb-2 text-right font-medium">Estimated</th>
                <th className="pb-2 text-right font-medium">Confirmed</th>
              </tr>
            </thead>
            <tbody>
              {byModel.map((r) => (
                <tr key={r.model} className="border-t border-border">
                  <td className="py-2 font-mono">{r.model}</td>
                  <td className="py-2 text-right tabular-nums">{r.n}</td>
                  <td className="py-2 text-right tabular-nums">{r.failed}</td>
                  <td className="py-2 text-right tabular-nums text-muted-foreground">
                    {usd(r.estimated)}
                  </td>
                  <td className="py-2 text-right tabular-nums">{usd(r.confirmed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        <Card title="By movie">
          <table className="w-full text-xs">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="pb-2 font-medium">Movie</th>
                <th className="pb-2 text-right font-medium">Rendered</th>
                <th className="pb-2 text-right font-medium">Final</th>
                <th className="pb-2 text-right font-medium">Estimate</th>
                <th className="pb-2 text-right font-medium">Confirmed</th>
              </tr>
            </thead>
            <tbody>
              {d.movies.map((m) => (
                <tr key={m.id} className="border-t border-border">
                  <td className="py-2">{m.title}</td>
                  <td className="py-2 text-right tabular-nums">{seconds(m.video_seconds)}</td>
                  <td className="py-2 text-right tabular-nums">{seconds(m.final_duration)}</td>
                  <td className="py-2 text-right tabular-nums text-muted-foreground">
                    {usd(m.estimated_cost)}
                  </td>
                  <td className="py-2 text-right tabular-nums">{usd(m.confirmed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </div>
      <p className="text-[11px] text-muted-foreground">
        Confirmed costs are computed per prediction from the units Replicate reports (output
        seconds, images, tokens, run time) × the model's published price. Your Replicate invoice is
        authoritative.
      </p>
    </div>
  );
}

function Connection({ status }: { status: StatusInfo }) {
  const rows: [string, string, boolean][] = [
    [
      "Provider",
      status.providerMode === "mock" ? "Mock (local fake Replicate, no credits)" : "Replicate",
      status.providerMode === "replicate",
    ],
    [
      "REPLICATE_API_TOKEN",
      status.replicateTokenConfigured ? "Configured on the server" : "Not set",
      status.replicateTokenConfigured,
    ],
    [
      "ELEVENLABS_API_KEY",
      status.elevenlabsConfigured
        ? `Configured on the server · voices: ${status.voiceModel}`
        : status.providerMode === "mock"
          ? `Mock voices · ${status.voiceModel}`
          : `Not set — voices fall back to ${status.voiceModel}`,
      status.elevenlabsConfigured,
    ],
    [
      "Webhooks",
      status.webhooksEnabled
        ? `${status.publicBaseUrl}/api/webhooks/replicate (signature-verified)`
        : "Polling only — set PUBLIC_BASE_URL to enable",
      status.webhooksEnabled,
    ],
    [
      "Workers",
      status.workersOnline ? `${status.workersOnline} online` : "None running",
      status.workersOnline > 0,
    ],
  ];
  return (
    <div className="max-w-3xl space-y-4">
      <Card title="Connection">
        {rows.map(([k, v, ok]) => (
          <div
            key={k}
            className="flex items-center justify-between gap-4 border-t border-border py-2.5 text-sm first:border-0"
          >
            <span className="font-mono text-xs text-muted-foreground">{k}</span>
            <span className="flex items-center gap-2 text-right text-xs">
              <span className={cn("h-1.5 w-1.5 rounded-full", ok ? "bg-success" : "bg-warning")} />
              {v}
            </span>
          </div>
        ))}
      </Card>
      <p className="text-xs text-muted-foreground">
        Credentials are read from server environment variables only (see README). They are never
        stored in the database or exposed to the browser.
      </p>
    </div>
  );
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-border bg-card/50 p-5">
      <h3 className="mb-4 font-display text-xl font-semibold">{title}</h3>
      {children}
    </div>
  );
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-border bg-card/50 p-4">
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className="mt-1 font-display text-3xl font-semibold tabular-nums">{value}</div>
    </div>
  );
}
