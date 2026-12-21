import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Download, Loader2, RefreshCw, Share2, Wand2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { PET_STEPS, StepHeader } from "@/components/studio/PetFlow";
import { api, ApiError, usd, type MovieDetail, type ShotView } from "@/lib/api";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/pets/$id")({
  head: () => ({
    meta: [
      { title: "Your pet movie — Pixa" },
      { name: "description", content: "Check your pets, approve the storyboard and watch." },
      { property: "og:title", content: "Your pet movie — Pixa" },
      { property: "og:description", content: "A short movie starring your pets." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: PetMoviePage,
});

interface CastPet {
  name: string;
  sex: "male" | "female";
  looks: string;
  personality: string;
  characterId: string | null;
  code: string | null;
  photoUrls: string[];
  sheet: { view: string; url: string }[];
  correction: string | null;
}
interface CastInfo {
  awaitingApproval: boolean;
  approved: boolean;
  concept: string | null;
  pets: CastPet[];
}

const RENDER_STAGES = ["rendering", "reviewing", "regenerating", "audio", "editing", "exporting"];
const BEFORE_LOOKS = ["queued", "analyzing", "writing", "storyboarding", "characters", "locations"];

type View =
  "drawing-pets" | "looks" | "drawing-board" | "board" | "rendering" | "watch" | "stopped";

function viewOf(d: MovieDetail, cast: CastInfo | undefined): View {
  const m = d.movie;
  if (m.status === "completed") return "watch";
  if (m.status === "failed" || m.status === "paused" || m.status === "canceled") return "stopped";
  if (cast?.awaitingApproval) return "looks";
  if (m.status === "awaiting_approval") return "board";
  if (RENDER_STAGES.includes(m.stage)) return "rendering";
  if (m.stage === "previewing") return "drawing-board";
  if (BEFORE_LOOKS.includes(m.stage))
    return cast && !cast.approved ? "drawing-pets" : "drawing-board";
  return "rendering";
}

const STEP_OF: Record<View, number> = {
  "drawing-pets": 3,
  looks: 3,
  "drawing-board": 4,
  board: 4,
  rendering: 5,
  watch: 6,
  stopped: 5,
};

/** Another device's movie (or a deleted one) answers 404: say so instead of retrying. */
const noRetryOn404 = (n: number, e: Error) => !(e instanceof ApiError && e.status === 404) && n < 3;

function PetMoviePage() {
  const { id } = Route.useParams();
  const navigate = useNavigate();
  const detail = useQuery({
    queryKey: ["movie", id],
    queryFn: () => api.get<MovieDetail>(`/api/movies/${id}`),
    retry: noRetryOn404,
    refetchInterval: (q) => {
      const s = q.state.data?.movie.status;
      return s === "running" || s === "queued" ? 4000 : 20_000;
    },
  });
  const cast = useQuery({
    queryKey: ["cast", id],
    queryFn: () => api.get<CastInfo>(`/api/movies/${id}/cast`),
    retry: noRetryOn404,
    refetchInterval: () => {
      const s = detail.data?.movie.status;
      return s === "running" || s === "queued" ? 4000 : 20_000;
    },
  });

  if (detail.isLoading)
    return (
      <div className="grid min-h-[60vh] place-items-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  if (!detail.data)
    return (
      <div className="mx-auto max-w-md px-4 py-16 text-center text-sm text-muted-foreground">
        <p className="font-display text-2xl font-bold text-foreground">Movie not found</p>
        <p className="mt-2">
          Movies are private to the device that made them. Open it on that phone or browser.
        </p>
        <Link to="/pets" className="mt-6 inline-block font-semibold text-primary">
          Make your own
        </Link>
      </div>
    );

  const d = detail.data;
  const view = viewOf(d, cast.data);
  const step = STEP_OF[view];
  return (
    <div className="mx-auto w-full max-w-md px-4 pb-28 pt-4">
      <StepHeader
        step={step}
        name={PET_STEPS[step - 1]!}
        onBack={() => void navigate({ to: "/" })}
      />
      {view === "drawing-pets" && (
        <Working
          title="Drawing your pets"
          detail={d}
          lines={[
            "Studying your photos",
            "Writing the story",
            "Planning every shot",
            "Drawing each pet from every side",
          ]}
        />
      )}
      {view === "looks" && cast.data && <Looks id={id} cast={cast.data} />}
      {view === "drawing-board" && (
        <Working
          title="Drawing the storyboard"
          detail={d}
          lines={["One still frame per shot, with what each pet says"]}
          shots={d.shots}
        />
      )}
      {view === "board" && <Board id={id} detail={d} cast={cast.data} />}
      {view === "rendering" && <Rendering detail={d} />}
      {view === "watch" && <Watch id={id} detail={d} />}
      {view === "stopped" && <Stopped id={id} detail={d} />}
    </div>
  );
}

function Working({
  title,
  detail,
  lines,
  shots,
}: {
  title: string;
  detail: MovieDetail;
  lines: string[];
  shots?: ShotView[];
}) {
  const frames = (shots ?? []).filter((s) => s.previewUrl);
  return (
    <section className="space-y-4">
      <h1 className="font-display text-3xl font-bold leading-tight">{title}</h1>
      <div className="space-y-2 rounded-2xl bg-card p-4">
        {lines.map((l) => (
          <div key={l} className="flex items-center gap-3 text-sm">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
            {l}
          </div>
        ))}
        <div className="pt-1 text-xs text-muted-foreground">{latest(detail)}</div>
      </div>
      {frames.length > 0 && (
        <div className="grid grid-cols-3 gap-1.5">
          {frames.map((s) => (
            <img
              key={s.id}
              src={s.previewUrl!}
              alt={s.spec.action}
              className="aspect-[9/16] w-full rounded-lg object-cover"
            />
          ))}
        </div>
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        This takes a few minutes. You can close the app; it keeps working.
      </p>
    </section>
  );
}

function latest(d: MovieDetail): string {
  const e = d.events.find((x) => x.level !== "debug");
  return e ? e.message : "Starting…";
}

/* ───────────────────────────── looks check ───────────────────────────── */

function Looks({ id, cast }: { id: string; cast: CastInfo }) {
  const qc = useQueryClient();
  const [ok, setOk] = useState<Record<string, boolean>>({});
  const [fixing, setFixing] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["movie", id] });
    void qc.invalidateQueries({ queryKey: ["cast", id] });
  };
  const redraw = useMutation({
    mutationFn: (characterId: string) =>
      api.post(`/api/movies/${id}/cast`, { action: "redraw", characterId, note }),
    onSuccess: () => {
      toast.success("Redrawing — this takes a minute or two");
      setFixing(null);
      setNote("");
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });
  const approve = useMutation({
    mutationFn: () => api.post(`/api/movies/${id}/cast`, { action: "approve" }),
    onSuccess: refresh,
    onError: (e) => toast.error((e as Error).message),
  });
  const pets = cast.pets.filter((p) => p.characterId);
  const missing = cast.pets.filter((p) => !p.characterId);
  const allOk = pets.length > 0 && pets.every((p) => ok[p.characterId!]);
  return (
    <section className="space-y-4">
      <div>
        <h1 className="font-display text-3xl font-bold leading-tight">Is this really them?</h1>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
          Every shot is drawn from these sheets, so check the coat, markings and eyes against your
          photos.
        </p>
      </div>
      {missing.length > 0 && (
        <div className="rounded-2xl border border-border p-3 text-sm text-muted-foreground">
          {missing.map((p) => p.name).join(", ")} {missing.length > 1 ? "aren't" : "isn't"} in this
          story's shots, so no sheet was drawn.
        </div>
      )}
      {pets.map((p) => {
        const cid = p.characterId!;
        return (
          <div key={cid} className="space-y-3 rounded-2xl bg-card p-4">
            <div className="flex items-center justify-between">
              <div className="font-display text-lg font-bold">{p.name}</div>
              <div
                className={cn(
                  "text-xs font-semibold",
                  ok[cid] ? "text-emerald-400" : "text-muted-foreground",
                )}
              >
                {ok[cid] ? "Approved" : "Needs your check"}
              </div>
            </div>
            <div className="flex gap-1.5 overflow-x-auto pb-1">
              {p.photoUrls.slice(0, 3).map((u) => (
                <img
                  key={u}
                  src={u}
                  alt={`Your photo of ${p.name}`}
                  className="h-20 w-16 shrink-0 rounded-lg object-cover ring-2 ring-primary/40"
                />
              ))}
              {p.sheet.map((v) => (
                <img
                  key={v.view}
                  src={v.url}
                  alt={`${p.name}, ${v.view.replace("_", " ")} view`}
                  className="h-20 w-16 shrink-0 rounded-lg object-cover"
                />
              ))}
            </div>
            <div className="text-[11px] text-muted-foreground">
              Outlined: your photos. The rest: how {p.name} will be drawn.
            </div>
            {fixing === cid ? (
              <div className="space-y-2">
                <label htmlFor={`fix-${cid}`} className="text-xs text-muted-foreground">
                  What's different from the real {p.name}?
                </label>
                <textarea
                  id={`fix-${cid}`}
                  rows={3}
                  value={note}
                  maxLength={1000}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="e.g. Her coat is darker and fluffier, no white on the chest, green eyes"
                  className="pet-input resize-none"
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setFixing(null)}
                    className="min-h-11 flex-1 rounded-full border border-border text-sm font-semibold"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={redraw.isPending}
                    onClick={() => redraw.mutate(cid)}
                    className="min-h-11 flex-1 rounded-full bg-foreground text-sm font-semibold text-background disabled:opacity-60"
                  >
                    Redraw {p.name}
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setOk((o) => ({ ...o, [cid]: true }))}
                  className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-full bg-foreground text-sm font-semibold text-background"
                >
                  <Check className="h-4 w-4" /> That's them
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOk((o) => ({ ...o, [cid]: false }));
                    setFixing(cid);
                    setNote(p.correction ?? "");
                  }}
                  className="min-h-11 flex-1 rounded-full border border-border text-sm font-semibold"
                >
                  Not quite, redraw
                </button>
              </div>
            )}
          </div>
        );
      })}
      <BottomBar>
        <button
          type="button"
          disabled={!allOk || approve.isPending}
          onClick={() => approve.mutate()}
          className="flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl bg-primary text-base font-bold text-primary-foreground disabled:opacity-50"
        >
          {approve.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
          {allOk ? "Draw the storyboard" : "Check every pet to continue"}
        </button>
      </BottomBar>
    </section>
  );
}

/* ───────────────────────────── storyboard ───────────────────────────── */

function Board({
  id,
  detail,
  cast,
}: {
  id: string;
  detail: MovieDetail;
  cast: CastInfo | undefined;
}) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const names = new Map((cast?.pets ?? []).filter((p) => p.code).map((p) => [p.code!, p.name]));
  const refresh = () => void qc.invalidateQueries({ queryKey: ["movie", id] });
  const redo = useMutation({
    mutationFn: (shotId: string) =>
      api.post(`/api/movies/${id}/shots/${shotId}`, { action: "redo_preview", note }),
    onSuccess: () => {
      toast.success("Redrawing that shot");
      setEditing(null);
      setNote("");
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });
  const approve = useMutation({
    mutationFn: () => api.post(`/api/movies/${id}`, { action: "approve_preview" }),
    onSuccess: refresh,
    onError: (e) => toast.error((e as Error).message),
  });
  const shots = detail.shots;
  const stale = shots.some((s) => !s.previewCurrent);
  const cost = detail.movie.finishEstimateUsd;
  return (
    <section className="space-y-4">
      <div>
        <h1 className="font-display text-3xl font-bold leading-tight">
          {detail.movie.title || "Your storyboard"}
        </h1>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
          One still per shot, with what each pet says. Tap a shot to change it.
        </p>
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        {shots.map((s) => {
          const line = s.spec.dialogue[0];
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => {
                setEditing(s.id);
                setNote(s.previewNote ?? "");
              }}
              className={cn(
                "flex flex-col overflow-hidden rounded-2xl bg-card text-left",
                editing === s.id && "ring-2 ring-primary",
              )}
            >
              {s.previewUrl ? (
                <img
                  src={s.previewUrl}
                  alt={s.spec.action}
                  className={cn(
                    "aspect-[9/16] w-full object-cover",
                    !s.previewCurrent && "opacity-40",
                  )}
                />
              ) : (
                <div className="grid aspect-[9/16] w-full place-items-center bg-muted">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              )}
              <span className="p-2.5 text-xs leading-snug text-muted-foreground">
                {line ? (
                  <>
                    <span className="font-semibold text-foreground">
                      {names.get(line.speaker) ?? line.speaker.replace(/^CHAR_/, "")}:
                    </span>{" "}
                    “{line.text}”
                  </>
                ) : (
                  s.spec.action
                )}
              </span>
            </button>
          );
        })}
      </div>
      {editing && (
        <div className="space-y-2 rounded-2xl bg-card p-4">
          <label htmlFor="shot-note" className="text-sm font-semibold">
            What should be different in this shot?
          </label>
          <textarea
            id="shot-note"
            rows={3}
            value={note}
            maxLength={1000}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. Shadow should be on the counter, not the floor"
            className="pet-input resize-none"
          />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setEditing(null)}
              className="min-h-11 flex-1 rounded-full border border-border text-sm font-semibold"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={redo.isPending || !note.trim()}
              onClick={() => redo.mutate(editing)}
              className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-full bg-foreground text-sm font-semibold text-background disabled:opacity-50"
            >
              <RefreshCw className="h-4 w-4" /> Redraw shot
            </button>
          </div>
        </div>
      )}
      <BottomBar>
        <button
          type="button"
          disabled={approve.isPending || stale}
          onClick={() => approve.mutate()}
          className="flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl bg-primary text-base font-bold text-primary-foreground disabled:opacity-50"
        >
          {approve.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
          {stale
            ? "Waiting for redrawn shots…"
            : `Approve and make the movie${cost != null ? ` · about ${usd(cost)}` : ""}`}
        </button>
      </BottomBar>
    </section>
  );
}

/* ───────────────────────────── rendering ───────────────────────────── */

function Rendering({ detail }: { detail: MovieDetail }) {
  const shots = detail.shots;
  const done = shots.filter((s) => s.bestTakeId).length;
  const stage = detail.movie.stage;
  const at = (keys: string[]) => keys.includes(stage);
  const rows: { label: string; sub: string; state: 0 | 1 | 2 }[] = [
    { label: "Pet sheets", sub: "Approved", state: 2 },
    { label: "Storyboard", sub: "Approved", state: 2 },
    {
      label: "Video shots",
      sub: `${done} of ${shots.length} done`,
      state: at(["rendering", "reviewing", "regenerating"]) ? 1 : 2,
    },
    {
      label: "Voices, music and captions",
      sub: at(["audio"]) ? "Working" : at(["editing", "exporting"]) ? "Done" : "Waiting",
      state: at(["audio"]) ? 1 : at(["editing", "exporting"]) ? 2 : 0,
    },
    {
      label: "Final cut",
      sub: at(["editing", "exporting"]) ? "Working" : "Waiting",
      state: at(["editing", "exporting"]) ? 1 : 0,
    },
  ];
  return (
    <section className="space-y-4">
      <h1 className="font-display text-3xl font-bold leading-tight">Making your movie</h1>
      <div className="divide-y divide-border rounded-2xl bg-card px-4">
        {rows.map((r, i) => (
          <div key={r.label} className="flex min-h-14 items-center gap-3">
            <span
              className={cn(
                "grid h-7 w-7 shrink-0 place-items-center rounded-full text-xs font-bold",
                r.state === 2 && "bg-emerald-400 text-background",
                r.state === 1 && "bg-primary text-primary-foreground",
                r.state === 0 && "bg-muted text-muted-foreground",
              )}
            >
              {r.state === 2 ? (
                <Check className="h-4 w-4" />
              ) : r.state === 1 ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                i + 1
              )}
            </span>
            <span className="flex-1">
              <span
                className={cn("block text-sm font-semibold", !r.state && "text-muted-foreground")}
              >
                {r.label}
              </span>
              <span className="block text-xs text-muted-foreground">{r.sub}</span>
            </span>
          </div>
        ))}
      </div>
      <p className="text-sm leading-relaxed text-muted-foreground">
        A 2-minute movie takes about an hour. You can close the app; it keeps working. A shot that
        fails is never charged twice.
      </p>
      <div className="text-xs text-muted-foreground">{latest(detail)}</div>
    </section>
  );
}

/* ───────────────────────────── watch ───────────────────────────── */

function Watch({ id, detail }: { id: string; detail: MovieDetail }) {
  const m = detail.movie;
  const en = m.subtitleTracks.find((t) => t.language === "en") ?? m.subtitleTracks[0];
  const [sharing, setSharing] = useState(false);
  // Movies are private to this device, so share the video file itself, not a link.
  const share = async () => {
    if (!m.finalUrl) return;
    setSharing(true);
    try {
      const blob = await (await fetch(m.finalUrl)).blob();
      const name = `${(m.title || "pet-movie").replace(/[^\w-]+/g, "-")}.mp4`;
      const file = new File([blob], name, { type: "video/mp4" });
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: m.title });
      } else {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(file);
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
        toast.success("Saved the video: share it from your downloads");
      }
    } catch (e) {
      if ((e as Error).name !== "AbortError") toast.error("Could not share the video");
    } finally {
      setSharing(false);
    }
  };
  return (
    <section className="space-y-4">
      {m.finalUrl ? (
        <video
          src={m.finalUrl}
          controls
          playsInline
          preload="metadata"
          poster={m.thumbnailUrl ?? undefined}
          className="aspect-[9/16] w-full rounded-2xl bg-black object-contain"
        >
          {en?.vttUrl && (
            <track kind="captions" src={en.vttUrl} srcLang={en.language} label="Captions" />
          )}
        </video>
      ) : (
        <div className="grid aspect-[9/16] w-full place-items-center rounded-2xl bg-card text-sm text-muted-foreground">
          The video file is missing
        </div>
      )}
      <div>
        <h1 className="font-display text-2xl font-bold leading-tight">{m.title}</h1>
        <div className="mt-1 text-sm text-muted-foreground">
          1080 × 1920 · cost {usd(m.confirmedCost)}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        {m.finalUrl && (
          <a
            href={`${m.finalUrl}?download=1`}
            className="inline-flex min-h-13 items-center justify-center gap-2 rounded-2xl bg-foreground text-[15px] font-semibold text-background"
          >
            <Download className="h-4 w-4" /> Download MP4
          </a>
        )}
        <button
          type="button"
          onClick={() => void share()}
          disabled={sharing || !m.finalUrl}
          className="inline-flex min-h-13 items-center justify-center gap-2 rounded-2xl border border-border text-[15px] font-semibold"
        >
          {sharing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Share2 className="h-4 w-4" />}{" "}
          Share video
        </button>
      </div>
      <Link
        to="/movies/$id"
        params={{ id }}
        className="flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-card text-sm font-medium"
      >
        <Wand2 className="h-4 w-4" /> Fix a shot in the editor
      </Link>
      <Link
        to="/pets"
        className="flex min-h-11 items-center justify-center text-sm font-semibold text-primary"
      >
        Make another one
      </Link>
    </section>
  );
}

/* ───────────────────────────── stopped ───────────────────────────── */

function Stopped({ id, detail }: { id: string; detail: MovieDetail }) {
  const qc = useQueryClient();
  const m = detail.movie;
  const resume = useMutation({
    mutationFn: () => api.post(`/api/movies/${id}`, { action: "resume" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["movie", id] }),
    onError: (e) => toast.error((e as Error).message),
  });
  const why =
    m.status === "canceled"
      ? "This movie was canceled."
      : (m.pauseReason ?? m.error ?? "Something stopped this movie.");
  return (
    <section className="space-y-4">
      <h1 className="font-display text-3xl font-bold leading-tight">
        {m.status === "canceled" ? "Canceled" : "Paused"}
      </h1>
      <div className="rounded-2xl bg-card p-4 text-sm leading-relaxed">{why}</div>
      <p className="text-xs text-muted-foreground">
        Spent so far {usd(m.confirmedCost)}. Finished work is kept; resuming carries on from here
        without paying for it again.
      </p>
      {m.status !== "canceled" && (
        <button
          type="button"
          disabled={resume.isPending}
          onClick={() => resume.mutate()}
          className="flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl bg-primary text-base font-bold text-primary-foreground disabled:opacity-60"
        >
          {resume.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
          Resume
        </button>
      )}
    </section>
  );
}

function BottomBar({ children }: { children: React.ReactNode }) {
  return (
    <div className="fixed inset-x-0 bottom-0 z-10 border-t border-border bg-background/95 px-4 py-3 backdrop-blur">
      <div className="mx-auto max-w-md">{children}</div>
    </div>
  );
}
