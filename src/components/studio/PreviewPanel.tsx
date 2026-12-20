import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, RefreshCw, Square } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { api, humanize, usd, type MovieDetail, type ShotView } from "@/lib/api";
import { cn } from "@/lib/utils";

/**
 * Preview approval: one still frame per shot, drawn before any paid video render.
 * Approving starts rendering; redrawing a frame or cancelling costs only the frames.
 */
export function PreviewPanel({ data }: { data: MovieDetail }) {
  const m = data.movie;
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ["movie", m.id] });
  const movieAct = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.post(`/api/movies/${m.id}`, body),
    onSuccess: refresh,
    onError: (e) => toast.error((e as Error).message),
  });
  const waiting = m.status === "awaiting_approval";
  const drawing = m.status === "running" && m.stage === "previewing";
  const enabled = new Set(m.edit.timeline.filter((t) => t.enabled).map((t) => t.shotId));
  const shots = data.shots.filter((s) => !enabled.size || enabled.has(s.id));
  const ready = shots.filter((s) => s.previewCurrent).length;
  const spent = m.confirmedCost + m.inFlightCost;

  return (
    <section
      className="mx-6 mt-6 rounded-2xl border border-primary/30 bg-card/60 p-5 md:mx-10"
      data-testid="preview-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-2xl">
          <h2 className="font-display text-2xl font-semibold">Preview before rendering</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            One frame per shot, drawn with the same characters and locations the movie will use.
            Check the scenes, outfits and staging. Redraw any frame with a note, or edit the shot.
            Nothing expensive happens until you approve.
          </p>
          <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
            <span>
              Rating:{" "}
              <span className="text-foreground">
                {m.contentRating === "pg13" ? "PG-13" : "General"}
              </span>
            </span>
            <span>
              Frames: <span className="text-foreground">{ready}</span> / {shots.length}
            </span>
            <span>
              Spent so far: <span className="text-foreground">{usd(spent)}</span>
            </span>
            {m.finishEstimateUsd !== null && (
              <span>
                Rendering the movie:{" "}
                <span className="text-foreground">~{usd(m.finishEstimateUsd)}</span>
              </span>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            className="btn btn-danger"
            disabled={movieAct.isPending}
            onClick={() =>
              confirm("Discard this movie? Only the preview has been paid for.") &&
              movieAct.mutate({ action: "cancel" })
            }
            data-testid="preview-discard"
          >
            <Square className="h-3.5 w-3.5" /> Discard
          </button>
          <button
            className="btn btn-primary"
            disabled={!waiting || movieAct.isPending}
            onClick={() => movieAct.mutate({ action: "approve_preview" })}
            data-testid="preview-approve"
          >
            {drawing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
            {drawing ? "Drawing frames…" : "Approve & render movie"}
          </button>
        </div>
      </div>
      <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
        {shots.map((s) => (
          <PreviewCard key={s.id} movieId={m.id} shot={s} canRedo={waiting} onDone={refresh} />
        ))}
      </div>
    </section>
  );
}

function PreviewCard({
  movieId,
  shot,
  canRedo,
  onDone,
}: {
  movieId: string;
  shot: ShotView;
  canRedo: boolean;
  onDone: () => void;
}) {
  const [note, setNote] = useState("");
  const [open, setOpen] = useState(false);
  const redo = useMutation({
    mutationFn: () =>
      api.post(`/api/movies/${movieId}/shots/${shot.id}`, {
        action: "redo_preview",
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    onSuccess: () => {
      setOpen(false);
      setNote("");
      toast.success(`Redrawing ${shot.key}`);
      onDone();
    },
    onError: (e) => toast.error((e as Error).message),
  });
  const s = shot.spec;
  return (
    <div
      className="overflow-hidden rounded-xl border border-border bg-background/60"
      data-testid="preview-card"
    >
      <div className="relative aspect-[9/16] bg-muted">
        {shot.previewUrl && shot.previewCurrent ? (
          <img
            src={shot.previewUrl}
            alt={`Preview of ${shot.key}`}
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="grid h-full place-items-center text-xs text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
        )}
        <span className="absolute left-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-medium">
          {shot.key} · {s.edit_duration.toFixed(1)}s
        </span>
      </div>
      <div className="space-y-1.5 p-2.5 text-[11px] leading-snug">
        <div className="text-muted-foreground">{s.framing}</div>
        <p className="line-clamp-3">{humanize(s.prompt)}</p>
        {s.dialogue.map((d, i) => (
          <p key={i} className="text-muted-foreground">
            <span className="text-foreground">{humanize(`@${d.speaker}`)}:</span> “{d.text}”
          </p>
        ))}
        {shot.previewNote && <p className="text-primary/90">Note: {shot.previewNote}</p>}
        {canRedo &&
          (open ? (
            <div className="space-y-1.5 pt-1">
              <textarea
                className="input min-h-16 text-[11px]"
                placeholder="e.g. wider shot, she wears the red bikini, sunset light"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
              <div className="flex gap-1.5">
                <button
                  className={cn("btn h-7 px-2 text-[11px]", "btn-primary")}
                  disabled={redo.isPending}
                  onClick={() => redo.mutate()}
                >
                  Redraw
                </button>
                <button className="btn h-7 px-2 text-[11px]" onClick={() => setOpen(false)}>
                  Close
                </button>
              </div>
            </div>
          ) : (
            <button
              className="btn mt-1 h-7 w-full px-2 text-[11px]"
              onClick={() => setOpen(true)}
              data-testid="preview-redo"
            >
              <RefreshCw className="h-3 w-3" /> Redraw frame
            </button>
          ))}
      </div>
    </div>
  );
}
