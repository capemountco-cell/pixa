import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CircleDollarSign,
  Download,
  Eye,
  EyeOff,
  Film,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Square,
  Wand2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { StatusBadge } from "@/components/studio/AppShell";
import { PreviewPanel } from "@/components/studio/PreviewPanel";
import { Toggle } from "@/components/studio/Toggle";
import {
  api,
  humanize,
  seconds,
  timeAgo,
  usd,
  type Cue,
  type MovieDetail,
  type ShotView,
} from "@/lib/api";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/movies/$id")({
  head: () => ({
    meta: [
      { title: "Production — Pixa" },
      { name: "description", content: "Live production monitor and movie editor." },
      { property: "og:title", content: "Production — Pixa" },
      { property: "og:description", content: "Live production monitor and movie editor." },
    ],
  }),
  component: MoviePage,
});

type Tab = "monitor" | "edit" | "subtitles" | "audio" | "script";

function useMovie(id: string) {
  return useQuery({
    queryKey: ["movie", id],
    queryFn: () => api.get<MovieDetail>(`/api/movies/${id}`),
    refetchInterval: (q) => {
      const m = q.state.data?.movie;
      if (!m) return 3000;
      return m.status === "running" || m.status === "queued" ? 2000 : 10000;
    },
  });
}

function useAction(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api.post<{ ok: boolean }>(`/api/movies/${id}`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["movie", id] }),
    onError: (e) => toast.error((e as Error).message),
  });
}

function MoviePage() {
  const { id } = Route.useParams();
  const q = useMovie(id);
  const [tab, setTab] = useState<Tab>("monitor");
  const data = q.data;
  useEffect(() => {
    if (
      data?.movie.status === "completed" &&
      tab === "monitor" &&
      !sessionStorage.getItem(`seen-${id}`)
    ) {
      sessionStorage.setItem(`seen-${id}`, "1");
      setTab("edit");
    }
  }, [data?.movie.status, id, tab]);

  if (q.isLoading)
    return (
      <div className="grid h-[60vh] place-items-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  if (q.isError || !data)
    return (
      <div className="p-10 text-sm text-destructive">
        {(q.error as Error | undefined)?.message ?? "Not found"}
      </div>
    );
  const m = data.movie;

  return (
    <div className="pb-20">
      <Header data={data} />
      <StageRail data={data} />
      {!m.previewApprovedAt &&
        (m.status === "awaiting_approval" ||
          (m.status === "running" && m.stage === "previewing")) && <PreviewPanel data={data} />}
      <div className="mt-6 flex gap-1 border-b border-border px-6 md:px-10">
        {(
          [
            ["monitor", "Production"],
            ["edit", "Watch & edit"],
            ["subtitles", "Subtitles"],
            ["audio", "Audio & export"],
            ["script", "Script"],
          ] as [Tab, string][]
        ).map(([k, label]) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={cn(
              "-mb-px border-b-2 px-3 py-2.5 text-sm transition",
              tab === k
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
            data-testid={`tab-${k}`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="px-6 pt-6 md:px-10">
        {tab === "monitor" && <Monitor data={data} />}
        {tab === "edit" && <Editor data={data} />}
        {tab === "subtitles" && <SubtitleEditor data={data} key={`${m.exportVersion}`} />}
        {tab === "audio" && <AudioPanel data={data} />}
        {tab === "script" && <Script data={data} />}
      </div>
    </div>
  );
}

/* ───────────────────────────── header ───────────────────────────── */

function Header({ data }: { data: MovieDetail }) {
  const m = data.movie;
  const act = useAction(m.id);
  const [budget, setBudget] = useState<string>(String(Math.ceil((m.budgetUsd ?? 60) * 1.5)));
  const live = m.status === "running" || m.status === "queued";
  return (
    <div className="px-6 pt-8 md:px-10">
      <div className="mb-1 text-xs text-muted-foreground">
        <Link to="/" className="hover:text-foreground">
          Movies
        </Link>{" "}
        /{" "}
        {m.mode === "automatic"
          ? "Automatic episode"
          : m.mode === "story"
            ? "Story-based movie"
            : "Storyboard execution"}
      </div>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1
            className="font-display text-4xl font-semibold tracking-tight"
            data-testid="movie-title"
          >
            {m.title}
          </h1>
          <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <StatusBadge status={m.status} />
            <span>{seconds(m.durationTarget)} target</span>
            <span>{m.quality}</span>
            <span>{m.genre}</span>
            {m.contentRating === "pg13" && <span>PG-13</span>}
            <span>started {timeAgo(m.createdAt)}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <CostPill data={data} />
          {m.finalUrl && (
            <a className="btn" href={`${m.finalUrl}?download=1`} data-testid="download">
              <Download className="h-4 w-4" /> Download MP4
            </a>
          )}
          {live && !m.cancelRequested && (
            <button
              className="btn btn-danger"
              onClick={() =>
                confirm("Cancel this production? In-flight predictions are canceled.") &&
                act.mutate({ action: "cancel" })
              }
              data-testid="cancel"
            >
              <Square className="h-3.5 w-3.5" /> Cancel
            </button>
          )}
        </div>
      </div>
      {m.status === "paused" && (
        <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-sm">
          <Pause className="h-4 w-4 text-warning" />
          <div className="flex-1 min-w-[240px]">
            <div className="font-medium text-warning">Production paused</div>
            <div className="text-xs text-muted-foreground">{m.pauseReason}</div>
          </div>
          <label className="flex items-center gap-2 text-xs">
            Budget $
            <input
              className="input w-24"
              type="number"
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
              data-testid="resume-budget"
            />
          </label>
          <button
            className="btn btn-primary"
            onClick={() => act.mutate({ action: "resume", budgetUsd: Number(budget) || undefined })}
            data-testid="resume"
          >
            <Play className="h-3.5 w-3.5" /> Resume
          </button>
        </div>
      )}
      {m.status === "failed" && (
        <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm">
          <AlertTriangle className="h-4 w-4 text-destructive" />
          <div className="flex-1">
            <div className="font-medium text-destructive">Production stopped</div>
            <div className="text-xs text-muted-foreground">{m.error}</div>
          </div>
          <button className="btn" onClick={() => act.mutate({ action: "resume" })}>
            <RotateCcw className="h-3.5 w-3.5" /> Retry from last step
          </button>
        </div>
      )}
    </div>
  );
}

function CostPill({ data }: { data: MovieDetail }) {
  const c = data.costs;
  const budget = data.movie.budgetUsd ?? 0;
  const pct = budget ? Math.min(1, c.committed / budget) : 0;
  return (
    <div
      className="flex items-center gap-3 rounded-xl border border-border bg-card/60 px-3 py-2 text-xs"
      title="Confirmed: billed by Replicate units × published price. In flight: reserved estimates for running predictions."
    >
      <CircleDollarSign className="h-4 w-4 text-primary" />
      <div>
        <div className="tabular-nums">
          <span className="font-semibold text-foreground" data-testid="confirmed-cost">
            {usd(c.confirmed)}
          </span>{" "}
          confirmed
          {c.inFlight > 0 && (
            <span className="text-muted-foreground"> · {usd(c.inFlight)} in flight</span>
          )}
        </div>
        <div className="mt-1 flex items-center gap-2 text-muted-foreground">
          <div className="h-1 w-24 overflow-hidden rounded-full bg-muted">
            <div
              className={cn("h-full rounded-full", pct > 0.9 ? "bg-destructive" : "bg-primary")}
              style={{ width: `${pct * 100}%` }}
            />
          </div>
          of {usd(budget)} · est. {usd(data.movie.estimatedCost)}
        </div>
      </div>
    </div>
  );
}

/* ───────────────────────────── stage rail ───────────────────────────── */

function StageRail({ data }: { data: MovieDetail }) {
  const m = data.movie;
  const idx =
    m.status === "completed" ? data.stages.length : data.stages.findIndex((s) => s.key === m.stage);
  return (
    <div className="mt-6 overflow-x-auto px-6 md:px-10">
      <ol className="flex min-w-[860px] gap-1.5">
        {data.stages.map((s, i) => {
          const done = i < idx || m.status === "completed";
          const current = i === idx && m.status !== "completed";
          return (
            <li
              key={s.key}
              className="flex-1"
              data-testid={`stage-${s.key}`}
              data-state={done ? "done" : current ? "current" : "pending"}
            >
              <div className="h-1 overflow-hidden rounded-full bg-muted">
                <div
                  className={cn(
                    "h-full rounded-full transition-all duration-700",
                    done
                      ? "bg-primary"
                      : current
                        ? m.status === "paused"
                          ? "bg-warning"
                          : m.status === "failed"
                            ? "bg-destructive"
                            : "bg-primary"
                        : "",
                  )}
                  style={{
                    width: done
                      ? "100%"
                      : current
                        ? `${Math.max(6, m.stageProgress * 100)}%`
                        : "0%",
                  }}
                />
              </div>
              <div
                className={cn(
                  "mt-2 flex items-center gap-1 text-[11px] leading-tight",
                  done
                    ? "text-foreground/80"
                    : current
                      ? "text-primary"
                      : "text-muted-foreground/60",
                )}
              >
                {done ? (
                  <Check className="h-3 w-3 shrink-0" />
                ) : current && m.status === "running" ? (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                ) : null}
                {s.label}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/* ───────────────────────────── monitor ───────────────────────────── */

function Monitor({ data }: { data: MovieDetail }) {
  const [shotId, setShotId] = useState<string | null>(null);
  const shot = data.shots.find((s) => s.id === shotId);
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    data.shots.forEach((s) => (c[s.status] = (c[s.status] ?? 0) + 1));
    return c;
  }, [data.shots]);
  return (
    <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_380px]">
      <div>
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="font-display text-2xl font-semibold">Scenes</h3>
          <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
            {Object.entries(counts).map(([k, v]) => (
              <span key={k} className="capitalize">
                {v} {k}
              </span>
            ))}
          </div>
        </div>
        {data.shots.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border px-6 py-16 text-center text-sm text-muted-foreground">
            Shots appear here once the storyboard is validated. Nothing is rendered before that.
          </div>
        ) : (
          <div
            className="grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-6"
            data-testid="shot-grid"
          >
            {data.shots.map((s) => (
              <ShotTile key={s.id} s={s} onClick={() => setShotId(s.id)} active={s.id === shotId} />
            ))}
          </div>
        )}
        {shot && (
          <ShotInspector shot={shot} movieId={data.movie.id} onClose={() => setShotId(null)} />
        )}
      </div>
      <div className="space-y-6">
        <CostBreakdown data={data} />
        <EventLog data={data} />
      </div>
    </div>
  );
}

function ShotTile({ s, onClick, active }: { s: ShotView; onClick: () => void; active?: boolean }) {
  const busy = s.status === "rendering" || s.status === "reviewing" || s.status === "retrying";
  return (
    <button
      onClick={onClick}
      className={cn("group text-left", active && "[&>div]:ring-primary")}
      data-testid="shot-tile"
      data-status={s.status}
    >
      <div className="relative aspect-[9/16] overflow-hidden rounded-xl bg-card ring-1 ring-border transition group-hover:ring-primary/40">
        {s.thumbnailUrl ? (
          <img src={s.thumbnailUrl} alt="" className="h-full w-full object-cover" loading="lazy" />
        ) : (
          <div className={cn("h-full w-full", busy && "shimmer")} />
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-black/80 to-transparent" />
        <div className="absolute left-1.5 top-1.5">
          <StatusBadge status={s.status} />
        </div>
        {busy && (
          <Loader2 className="absolute right-2 top-2 h-3.5 w-3.5 animate-spin text-white/80" />
        )}
        <div className="absolute inset-x-0 bottom-0 p-2 text-[10px] text-white/80">
          <div className="font-mono">{s.key}</div>
          <div className="flex justify-between">
            <span>
              {s.attempts > 1 ? `${s.attempts} takes` : s.attempts === 1 ? "1 take" : "—"}
            </span>
            <span>{s.qcScore !== null ? `QC ${s.qcScore.toFixed(1)}` : ""}</span>
          </div>
        </div>
      </div>
    </button>
  );
}

function ShotInspector({
  shot,
  movieId,
  onClose,
}: {
  shot: ShotView;
  movieId: string;
  onClose: () => void;
}) {
  const best = shot.takes.find((t) => t.id === shot.bestTakeId) ?? shot.takes.at(-1);
  const [takeId, setTakeId] = useState(best?.id);
  const take = shot.takes.find((t) => t.id === takeId) ?? best;
  const qc = useQueryClient();
  const select = useMutation({
    mutationFn: (id: string) =>
      api.post(`/api/movies/${movieId}/shots/${shot.id}`, { action: "select_take", takeId: id }),
    onSuccess: () => {
      toast.success("Take selected — re-export scheduled");
      void qc.invalidateQueries({ queryKey: ["movie", movieId] });
    },
    onError: (e) => toast.error((e as Error).message),
  });
  return (
    <div
      className="mt-6 rounded-2xl border border-border bg-card/50 p-5"
      data-testid="shot-inspector"
    >
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <div className="font-mono text-xs text-muted-foreground">
            {shot.key} · {shot.spec.framing} · {shot.spec.camera_movement}
          </div>
          <div className="mt-1 text-sm">{humanize(shot.spec.action)}</div>
        </div>
        <button className="btn" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="grid gap-5 md:grid-cols-[220px_minmax(0,1fr)]">
        <div>
          {take?.clipUrl ? (
            <video
              key={take.clipUrl}
              src={take.clipUrl}
              controls
              playsInline
              className="aspect-[9/16] w-full rounded-xl bg-black"
            />
          ) : (
            <div className="grid aspect-[9/16] place-items-center rounded-xl bg-muted text-xs text-muted-foreground">
              No clip yet
            </div>
          )}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {shot.takes.map((t) => (
              <button
                key={t.id}
                onClick={() => setTakeId(t.id)}
                className={cn(
                  "rounded-md border px-2 py-1 text-[11px]",
                  t.id === take?.id ? "border-primary/50 bg-primary/10" : "border-border",
                )}
              >
                #{t.attempt} {t.score !== null ? t.score.toFixed(1) : "…"}{" "}
                {t.id === shot.bestTakeId && "★"}
              </button>
            ))}
          </div>
          {take && take.id !== shot.bestTakeId && take.clipUrl && (
            <button
              className="btn mt-2 w-full justify-center"
              onClick={() => select.mutate(take.id)}
              disabled={select.isPending}
            >
              <Check className="h-3.5 w-3.5" /> Use this take
            </button>
          )}
        </div>
        <div className="space-y-4 text-xs">
          {shot.error && (
            <div className="rounded-lg bg-destructive/10 px-3 py-2 text-destructive">
              {shot.error}
            </div>
          )}
          {take?.qc && (
            <div>
              <div className="mb-2 font-medium">
                Quality review{" "}
                {take.passed ? (
                  <span className="text-success">passed</span>
                ) : take.passed === false ? (
                  <span className="text-warning">below threshold</span>
                ) : null}
              </div>
              {take.qc.summary && <p className="mb-2 text-muted-foreground">{take.qc.summary}</p>}
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3">
                {Object.entries(take.qc.scores ?? {}).map(([k, v]) => (
                  <div key={k} className="flex items-center justify-between gap-2">
                    <span className="truncate capitalize text-muted-foreground">
                      {k.replace(/_/g, " ")}
                    </span>
                    <span
                      className={cn(
                        "tabular-nums",
                        v < 5 ? "text-destructive" : v < 7 ? "text-warning" : "text-foreground",
                      )}
                    >
                      {v}
                    </span>
                  </div>
                ))}
              </div>
              {!!take.qc.issues?.length && (
                <ul className="mt-2 list-disc space-y-0.5 pl-4 text-muted-foreground">
                  {take.qc.issues.map((i) => (
                    <li key={i}>{i}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {shot.spec.dialogue.length > 0 && (
            <div>
              <div className="mb-1 font-medium">Dialogue</div>
              {shot.spec.dialogue.map((d, i) => (
                <div key={i} className="text-muted-foreground">
                  <span className="text-foreground">{d.speaker.replace(/^CHAR_/, "")}</span> (
                  {d.start.toFixed(1)}–{d.end.toFixed(1)}s): “{d.text}”
                </div>
              ))}
            </div>
          )}
          {take?.prompt && (
            <details>
              <summary className="cursor-pointer font-medium">
                Prompt sent to the video model
              </summary>
              <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-background/60 p-3 font-mono text-[11px] text-muted-foreground">
                {take.prompt}
              </pre>
              {take.inputSummary && (
                <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-background/60 p-3 font-mono text-[11px] text-muted-foreground">
                  {JSON.stringify(take.inputSummary, null, 2)}
                </pre>
              )}
            </details>
          )}
        </div>
      </div>
    </div>
  );
}

function CostBreakdown({ data }: { data: MovieDetail }) {
  const groups = useMemo(() => {
    const g = new Map<string, { n: number; est: number; conf: number; running: number }>();
    for (const p of data.predictions) {
      const key = p.purpose.replace(/_repair\d*$/, "");
      const cur = g.get(key) ?? { n: 0, est: 0, conf: 0, running: 0 };
      cur.n++;
      cur.est += p.estimated_cost;
      cur.conf += p.confirmed_cost ?? 0;
      if (["reserved", "starting", "processing"].includes(p.status)) cur.running++;
      g.set(key, cur);
    }
    return [...g.entries()].sort((a, b) => b[1].conf - a[1].conf);
  }, [data.predictions]);
  return (
    <div className="rounded-2xl border border-border bg-card/50 p-5">
      <div className="mb-3 flex items-baseline justify-between">
        <h3 className="font-display text-xl font-semibold">Costs</h3>
        <span className="text-[11px] text-muted-foreground">
          {data.predictions.length} predictions
        </span>
      </div>
      <div className="mb-3 grid grid-cols-3 gap-2 text-center">
        <Stat label="Estimated" value={usd(data.movie.estimatedCost)} />
        <Stat label="Confirmed" value={usd(data.costs.confirmed)} />
        <Stat label="In flight" value={usd(data.costs.inFlight)} />
      </div>
      <div className="space-y-1.5 text-xs">
        {groups.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-2">
            <span className="text-muted-foreground">
              {k.replace(/_/g, " ")} <span className="opacity-60">×{v.n}</span>
              {v.running ? <Loader2 className="ml-1 inline h-3 w-3 animate-spin" /> : null}
            </span>
            <span className="tabular-nums">{usd(v.conf)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-background/50 px-2 py-2">
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-sm font-semibold tabular-nums">{value}</div>
    </div>
  );
}

function EventLog({ data }: { data: MovieDetail }) {
  return (
    <div className="rounded-2xl border border-border bg-card/50 p-5">
      <h3 className="mb-3 font-display text-xl font-semibold">Production log</h3>
      <ol className="max-h-[460px] space-y-2 overflow-y-auto pr-1 text-xs" data-testid="event-log">
        {data.events.map((e) => (
          <li key={e.id} className="flex gap-2">
            <span
              className={cn(
                "mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full",
                e.level === "error"
                  ? "bg-destructive"
                  : e.level === "warn"
                    ? "bg-warning"
                    : "bg-primary/60",
              )}
            />
            <div className="min-w-0">
              <div
                className={cn(
                  "break-words",
                  e.level === "error"
                    ? "text-destructive"
                    : e.level === "warn"
                      ? "text-warning"
                      : "text-foreground/90",
                )}
              >
                {e.message}
              </div>
              <div className="text-[10px] text-muted-foreground">
                {e.stage ?? ""} · {new Date(e.created_at).toLocaleTimeString()}
              </div>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

/* ───────────────────────────── editor ───────────────────────────── */

function Editor({ data }: { data: MovieDetail }) {
  const m = data.movie;
  const act = useAction(m.id);
  const byId = new Map(data.shots.map((s) => [s.id, s]));
  const [timeline, setTimeline] = useState(m.edit.timeline);
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => setTimeline(m.edit.timeline), [m.edit.timeline]);
  const dirty = JSON.stringify(timeline) !== JSON.stringify(m.edit.timeline);
  const sel = selected ? byId.get(selected) : undefined;
  const move = (i: number, d: number) => {
    const t = [...timeline];
    const j = i + d;
    if (j < 0 || j >= t.length) return;
    [t[i], t[j]] = [t[j]!, t[i]!];
    setTimeline(t);
  };
  const report = m.edit.exportReport as {
    duration?: number;
    width?: number;
    height?: number;
    fps?: number;
    videoCodec?: string;
    audioCodec?: string;
    subtitleLanguages?: string[];
  } | null;
  return (
    <div className="grid gap-8 lg:grid-cols-[340px_minmax(0,1fr)]">
      <div>
        {m.finalUrl ? (
          <video
            key={`${m.finalUrl}-${m.exportVersion}`}
            controls
            playsInline
            className="aspect-[9/16] w-full rounded-2xl bg-black ring-1 ring-border"
            crossOrigin="anonymous"
            data-testid="final-player"
          >
            <source src={m.finalUrl} type="video/mp4" />
            {m.subtitleTracks
              .filter((t) => t.vttUrl)
              .map((t) => (
                <track
                  key={t.language}
                  kind="subtitles"
                  srcLang={t.language}
                  label={t.language.toUpperCase()}
                  src={t.vttUrl!}
                />
              ))}
          </video>
        ) : (
          <div className="grid aspect-[9/16] w-full place-items-center rounded-2xl bg-card text-sm text-muted-foreground ring-1 ring-border">
            <div className="text-center">
              <Film className="mx-auto mb-2 h-6 w-6" />
              The movie appears here after export
            </div>
          </div>
        )}
        {report && (
          <div className="mt-3 text-[11px] text-muted-foreground">
            v{m.exportVersion} · {report.width}×{report.height} · {report.fps} fps ·{" "}
            {report.videoCodec}/{report.audioCodec} · {seconds(report.duration ?? null)}
            {report.subtitleLanguages?.length
              ? ` · subtitles ${report.subtitleLanguages.join(", ")}`
              : ""}
          </div>
        )}
        {m.edit.needsExport && (
          <div className="mt-3 rounded-lg bg-primary/10 px-3 py-2 text-xs text-primary">
            Changes pending — a new export is scheduled.
          </div>
        )}
        <div className="mt-3 flex gap-2">
          <button
            className="btn btn-primary"
            disabled={act.isPending || !data.shots.some((s) => s.bestTakeId)}
            onClick={() =>
              act.mutate(
                { action: "export" },
                { onSuccess: () => toast.success("Re-export queued") },
              )
            }
            data-testid="reexport"
          >
            <RefreshCw className="h-3.5 w-3.5" /> Re-export
          </button>
        </div>
      </div>
      <div>
        <div className="mb-3 flex items-center justify-between">
          <h3 className="font-display text-2xl font-semibold">Scenes</h3>
          {dirty && (
            <div className="flex gap-2">
              <button className="btn" onClick={() => setTimeline(m.edit.timeline)}>
                Reset
              </button>
              <button
                className="btn btn-primary"
                onClick={() =>
                  act.mutate(
                    { action: "timeline", timeline },
                    {
                      onSuccess: () =>
                        toast.success("Scene order saved — press Re-export to apply"),
                    },
                  )
                }
                data-testid="save-timeline"
              >
                <Save className="h-3.5 w-3.5" /> Save order
              </button>
            </div>
          )}
        </div>
        <ol className="space-y-2" data-testid="timeline">
          {timeline.map((t, i) => {
            const s = byId.get(t.shotId);
            if (!s) return null;
            return (
              <li
                key={t.shotId}
                className={cn(
                  "flex items-center gap-3 rounded-xl border p-2 transition",
                  selected === s.id ? "border-primary/50 bg-primary/5" : "border-border bg-card/40",
                  !t.enabled && "opacity-50",
                )}
              >
                <div className="flex flex-col">
                  <button
                    className="p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-30"
                    disabled={i === 0}
                    onClick={() => move(i, -1)}
                    aria-label="Move up"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    className="p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-30"
                    disabled={i === timeline.length - 1}
                    onClick={() => move(i, 1)}
                    aria-label="Move down"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                </div>
                <button
                  onClick={() => setSelected(s.id)}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left"
                >
                  <div className="h-16 w-9 shrink-0 overflow-hidden rounded-md bg-muted">
                    {s.thumbnailUrl && (
                      <img src={s.thumbnailUrl} alt="" className="h-full w-full object-cover" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-mono text-muted-foreground">{s.key}</span>
                      <StatusBadge status={s.status} />
                      {s.qcScore !== null && (
                        <span className="text-muted-foreground">QC {s.qcScore.toFixed(1)}</span>
                      )}
                    </div>
                    <div className="truncate text-sm">{humanize(s.spec.action)}</div>
                    {s.spec.dialogue[0] && (
                      <div className="truncate text-xs text-muted-foreground">
                        “{s.spec.dialogue[0].text}”
                      </div>
                    )}
                  </div>
                </button>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {s.spec.edit_duration.toFixed(1)}s
                </span>
                <button
                  className="p-1.5 text-muted-foreground hover:text-foreground"
                  onClick={() =>
                    setTimeline(
                      timeline.map((x) =>
                        x.shotId === t.shotId ? { ...x, enabled: !x.enabled } : x,
                      ),
                    )
                  }
                  aria-label={t.enabled ? "Disable scene" : "Enable scene"}
                >
                  {t.enabled ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
                </button>
              </li>
            );
          })}
        </ol>
        {sel && <ShotEditor key={`${sel.id}-${sel.specVersion}`} shot={sel} movieId={m.id} />}
      </div>
    </div>
  );
}

function ShotEditor({ shot, movieId }: { shot: ShotView; movieId: string }) {
  const qc = useQueryClient();
  const [dialogue, setDialogue] = useState(shot.spec.dialogue);
  const [prompt, setPrompt] = useState(shot.spec.prompt);
  const [action, setAction] = useState(shot.spec.action);
  const [note, setNote] = useState("");
  const best = shot.takes.find((t) => t.id === shot.bestTakeId);
  const mut = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api.post(`/api/movies/${movieId}/shots/${shot.id}`, body),
    onSuccess: () => {
      toast.success("Regenerating this shot only — the movie re-exports when it is done");
      void qc.invalidateQueries({ queryKey: ["movie", movieId] });
    },
    onError: (e) => toast.error((e as Error).message),
  });
  const changed =
    JSON.stringify(dialogue) !== JSON.stringify(shot.spec.dialogue) ||
    prompt !== shot.spec.prompt ||
    action !== shot.spec.action;
  return (
    <div className="mt-6 rounded-2xl border border-border bg-card/50 p-5" data-testid="shot-editor">
      <div className="mb-4 flex items-center justify-between">
        <div className="font-mono text-xs text-muted-foreground">
          {shot.key} · v{shot.specVersion} · {usd(shot.cost)} spent
        </div>
        {(shot.status === "rendering" ||
          shot.status === "pending" ||
          shot.status === "reviewing" ||
          shot.status === "retrying") && (
          <span className="flex items-center gap-1 text-xs text-primary">
            <Loader2 className="h-3 w-3 animate-spin" />
            {shot.status}
          </span>
        )}
      </div>
      <div className="grid gap-5 md:grid-cols-[180px_minmax(0,1fr)]">
        <div>
          {best?.clipUrl ? (
            <video
              key={best.clipUrl}
              src={best.clipUrl}
              controls
              playsInline
              className="aspect-[9/16] w-full rounded-xl bg-black"
            />
          ) : (
            <div className="aspect-[9/16] rounded-xl bg-muted" />
          )}
        </div>
        <div className="space-y-4">
          <div>
            <div className="mb-1.5 text-xs font-medium text-muted-foreground">Action</div>
            <textarea
              className="input min-h-[60px]"
              value={action}
              onChange={(e) => setAction(e.target.value)}
            />
          </div>
          <div>
            <div className="mb-1.5 text-xs font-medium text-muted-foreground">Dialogue</div>
            {dialogue.length === 0 && (
              <div className="text-xs text-muted-foreground">No dialogue in this shot.</div>
            )}
            <div className="space-y-2">
              {dialogue.map((d, i) => (
                <div key={i} className="flex items-start gap-2">
                  <span className="mt-2 w-24 shrink-0 truncate text-xs text-muted-foreground">
                    {d.speaker.replace(/^CHAR_/, "")}
                  </span>
                  <input
                    className="input"
                    value={d.text}
                    onChange={(e) =>
                      setDialogue(
                        dialogue.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)),
                      )
                    }
                    data-testid="dialogue-input"
                  />
                  <span className="mt-2 shrink-0 text-[10px] tabular-nums text-muted-foreground">
                    {d.start.toFixed(1)}–{d.end.toFixed(1)}s
                  </span>
                </div>
              ))}
            </div>
          </div>
          <details>
            <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
              Video prompt
            </summary>
            <textarea
              className="input mt-2 min-h-[160px] font-mono text-[11px]"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
            <div className="mt-1 text-[10px] text-muted-foreground">
              Reference characters, locations and props as @CODE; they are mapped to [Image1]… in
              the real submission order.
            </div>
          </details>
          <div>
            <div className="mb-1.5 text-xs font-medium text-muted-foreground">
              Direction note (optional)
            </div>
            <input
              className="input"
              placeholder="e.g. keep her earrings visible, slower push-in"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              className="btn btn-primary"
              disabled={mut.isPending}
              onClick={() =>
                mut.mutate({
                  action: "edit",
                  patch: { dialogue, prompt, action, ...(note ? { note } : {}), regenerate: true },
                })
              }
              data-testid="regenerate-shot"
            >
              <Wand2 className="h-3.5 w-3.5" />{" "}
              {changed ? "Save & regenerate shot" : "Regenerate shot"}
            </button>
            {changed && (
              <button
                className="btn"
                disabled={mut.isPending}
                onClick={() =>
                  mut.mutate({
                    action: "edit",
                    patch: { dialogue, prompt, action, regenerate: false },
                  })
                }
              >
                <Save className="h-3.5 w-3.5" /> Save without regenerating
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ───────────────────────────── subtitles ───────────────────────────── */

function SubtitleEditor({ data }: { data: MovieDetail }) {
  const m = data.movie;
  const act = useAction(m.id);
  const [cues, setCues] = useState<Cue[]>(m.edit.subtitles?.cues ?? []);
  const langs = [
    ...new Set([
      ...(m.params.subtitleLanguages ?? []),
      ...cues.flatMap((c) => Object.keys(c.texts)),
    ]),
  ];
  if (!m.edit.subtitles)
    return (
      <div className="text-sm text-muted-foreground">
        Subtitles are generated from the dialogue during final editing, then aligned to the actual
        speech.
      </div>
    );
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-muted-foreground">
          {cues.length} cues ·{" "}
          {m.edit.subtitles.aligned ? "aligned to transcribed speech" : "timed from the storyboard"}{" "}
          {m.edit.subtitles.edited && "· edited by hand"}
          <div className="mt-1 flex gap-2">
            {m.subtitleTracks.map(
              (t) =>
                t.srtUrl && (
                  <a
                    key={t.language}
                    className="text-primary hover:underline"
                    href={`${t.srtUrl}?download=1`}
                  >
                    {t.language.toUpperCase()} .srt
                  </a>
                ),
            )}
          </div>
        </div>
        <div className="flex gap-2">
          {m.edit.subtitles.edited && (
            <button
              className="btn"
              onClick={() =>
                act.mutate(
                  { action: "subtitles", cues: [], reset: true },
                  {
                    onSuccess: () =>
                      toast.success("Subtitles will be regenerated on the next export"),
                  },
                )
              }
            >
              Regenerate from dialogue
            </button>
          )}
          <button
            className="btn btn-primary"
            onClick={() =>
              act.mutate(
                { action: "subtitles", cues },
                {
                  onSuccess: () =>
                    act.mutate(
                      { action: "export" },
                      { onSuccess: () => toast.success("Saved — re-exporting") },
                    ),
                },
              )
            }
            data-testid="save-subtitles"
          >
            <Save className="h-3.5 w-3.5" /> Save & re-export
          </button>
        </div>
      </div>
      <div className="overflow-x-auto rounded-2xl border border-border">
        <table className="w-full text-xs">
          <thead className="bg-card/60 text-muted-foreground">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Start</th>
              <th className="px-3 py-2 text-left font-medium">End</th>
              <th className="px-3 py-2 text-left font-medium">Speaker</th>
              {langs.map((l) => (
                <th key={l} className="px-3 py-2 text-left font-medium">
                  {l.toUpperCase()}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {cues.map((c, i) => (
              <tr key={c.index} className="border-t border-border">
                <td className="px-2 py-1.5">
                  <input
                    type="number"
                    step={0.05}
                    className="input w-20"
                    value={c.start}
                    onChange={(e) =>
                      setCues(
                        cues.map((x, j) => (j === i ? { ...x, start: Number(e.target.value) } : x)),
                      )
                    }
                  />
                </td>
                <td className="px-2 py-1.5">
                  <input
                    type="number"
                    step={0.05}
                    className="input w-20"
                    value={c.end}
                    onChange={(e) =>
                      setCues(
                        cues.map((x, j) => (j === i ? { ...x, end: Number(e.target.value) } : x)),
                      )
                    }
                  />
                </td>
                <td className="px-3 py-1.5 text-muted-foreground">
                  {c.speaker.replace(/^CHAR_/, "")}
                </td>
                {langs.map((l) => (
                  <td key={l} className="px-2 py-1.5">
                    <input
                      className="input min-w-[220px]"
                      value={c.texts[l] ?? ""}
                      onChange={(e) =>
                        setCues(
                          cues.map((x, j) =>
                            j === i ? { ...x, texts: { ...x.texts, [l]: e.target.value } } : x,
                          ),
                        )
                      }
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ───────────────────────────── audio & export ───────────────────────────── */

function AudioPanel({ data }: { data: MovieDetail }) {
  const m = data.movie;
  const act = useAction(m.id);
  const a = m.edit.audio;
  const [musicVolumeDb, setMusic] = useState(a.musicVolumeDb ?? -18);
  const [dialogueGainDb, setDialogue] = useState(a.dialogueGainDb ?? 0);
  const [musicEnabled, setMusicEnabled] = useState(a.musicEnabled ?? true);
  const [sfxEnabled, setSfxEnabled] = useState(a.sfxEnabled ?? true);
  const [colorGrade, setGrade] = useState(m.edit.colorGrade ?? "warm_golden");
  const [burnIn, setBurnIn] = useState(m.edit.burnInSubtitles ?? false);
  const save = () =>
    act.mutate(
      {
        action: "audio",
        musicVolumeDb,
        dialogueGainDb,
        musicEnabled,
        sfxEnabled,
        colorGrade,
        burnInSubtitles: burnIn,
      },
      {
        onSuccess: () =>
          act.mutate(
            { action: "export" },
            { onSuccess: () => toast.success("Saved — re-exporting") },
          ),
      },
    );
  return (
    <div className="grid max-w-4xl gap-6 md:grid-cols-2">
      <div className="space-y-5 rounded-2xl border border-border bg-card/50 p-5">
        <h3 className="font-display text-xl font-semibold">Mix</h3>
        <Slider
          label="Music level"
          unit="dB"
          min={-40}
          max={0}
          value={musicVolumeDb}
          onChange={setMusic}
        />
        <Slider
          label="Dialogue gain"
          unit="dB"
          min={-12}
          max={12}
          value={dialogueGainDb}
          onChange={setDialogue}
        />
        <Toggle
          label="Background score"
          value={musicEnabled}
          onChange={setMusicEnabled}
          hint={
            a.scoreAssetId
              ? "One original cue for the whole film, ducked under dialogue"
              : "No score generated"
          }
        />
        <Toggle
          label="Post sound effects"
          value={sfxEnabled}
          onChange={setSfxEnabled}
          hint={`${a.sfx?.length ?? 0} effects placed on the timeline`}
        />
      </div>
      <div className="space-y-5 rounded-2xl border border-border bg-card/50 p-5">
        <h3 className="font-display text-xl font-semibold">Picture & delivery</h3>
        <div>
          <div className="mb-2 text-xs font-medium text-muted-foreground">Color grade</div>
          <select className="input" value={colorGrade} onChange={(e) => setGrade(e.target.value)}>
            <option value="none">None</option>
            <option value="warm_golden">Warm golden</option>
            <option value="soft_film">Soft film</option>
            <option value="teal_orange">Teal & orange</option>
          </select>
        </div>
        <Toggle
          label="Burn in subtitles"
          value={burnIn}
          onChange={setBurnIn}
          hint="Soft subtitle tracks and .srt files are always included"
        />
        <div className="text-[11px] text-muted-foreground">
          Export: 1080×1920 · 9:16 · H.264 High / AAC · {m.params.fps ?? 24} fps · loudness
          normalized
        </div>
      </div>
      <div className="md:col-span-2">
        <button
          className="btn btn-primary"
          onClick={save}
          disabled={act.isPending}
          data-testid="save-audio"
        >
          <RefreshCw className="h-3.5 w-3.5" /> Apply & re-export
        </button>
      </div>
    </div>
  );
}

function Slider({
  label,
  unit,
  min,
  max,
  value,
  onChange,
}: {
  label: string;
  unit: string;
  min: number;
  max: number;
  value: number;
  onChange: (v: number) => void;
}) {
  return (
    <label className="block">
      <div className="mb-1.5 flex justify-between text-xs">
        <span className="font-medium text-muted-foreground">{label}</span>
        <span className="tabular-nums">
          {value > 0 ? "+" : ""}
          {value} {unit}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={1}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-[var(--primary)]"
      />
    </label>
  );
}

/* ───────────────────────────── script ───────────────────────────── */

function Script({ data }: { data: MovieDetail }) {
  const sp = data.movie.screenplay;
  if (!sp)
    return <div className="text-sm text-muted-foreground">The screenwriter is still working.</div>;
  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <div className="font-display text-3xl font-semibold">{sp.title}</div>
        <p className="mt-2 text-sm text-muted-foreground">{sp.logline}</p>
        <p className="mt-2 text-sm">{sp.premise}</p>
      </div>
      <div className="grid gap-3 text-sm sm:grid-cols-2">
        {(
          [
            ["Hook", sp.opening_hook],
            ["Conflict", sp.central_conflict],
            ["Twist", sp.plot_twist],
            ["Resolution", sp.emotional_resolution],
            ["Punchline", sp.final_punchline],
          ] as [string, string | undefined][]
        ).map(
          ([k, v]) =>
            v && (
              <div key={k} className="rounded-xl border border-border bg-card/40 p-3">
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                  {k}
                </div>
                <div className="mt-1">{v}</div>
              </div>
            ),
        )}
      </div>
      {sp.scenes.map((s) => (
        <div key={s.scene_id} className="rounded-2xl border border-border bg-card/40 p-5">
          <div className="mb-2 font-mono text-xs text-muted-foreground">
            {s.scene_id} · {s.location} · ~{s.target_seconds}s
          </div>
          <div className="mb-3 text-sm">{s.summary}</div>
          <div className="space-y-1.5 font-mono text-[13px]">
            {s.dialogue.map((d, i) => (
              <div key={i}>
                <span className="text-primary">{d.speaker.replace(/^CHAR_/, "")}</span>
                {d.parenthetical ? (
                  <span className="text-muted-foreground"> ({d.parenthetical})</span>
                ) : null}
                : {d.line}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
