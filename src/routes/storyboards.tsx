import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Clapperboard, Upload } from "lucide-react";

import { EmptyState, PageHeader, StatusBadge } from "@/components/studio/AppShell";
import { api, humanize, seconds, timeAgo, type MovieDetail, type MovieSummary } from "@/lib/api";

export const Route = createFileRoute("/storyboards")({
  head: () => ({
    meta: [
      { title: "Storyboards — Pixa" },
      { name: "description", content: "Validated shot-by-shot storyboards for every production." },
      { property: "og:title", content: "Storyboards — Pixa" },
      { property: "og:description", content: "Validated shot-by-shot storyboards." },
    ],
  }),
  component: StoryboardsPage,
});

function StoryboardsPage() {
  const q = useQuery({
    queryKey: ["movies"],
    queryFn: () => api.get<{ movies: MovieSummary[] }>("/api/movies"),
  });
  const movies = (q.data?.movies ?? []).filter(
    (m) => !["queued", "analyzing", "writing"].includes(m.stage) || m.status === "completed",
  );
  return (
    <div className="pb-16">
      <PageHeader
        title="Storyboards"
        subtitle="Every storyboard is validated (timing, continuity, references, dialogue fit) before any paid video request. Upload your own screenplay or storyboard JSON to execute it exactly."
        actions={
          <Link to="/create" className="btn btn-primary">
            <Upload className="h-4 w-4" /> Execute a storyboard
          </Link>
        }
      />
      {movies.length === 0 ? (
        <EmptyState icon={Clapperboard} title="No storyboards yet" />
      ) : (
        <div className="space-y-6 px-6 md:px-10">
          {movies.map((m) => (
            <StoryboardRow key={m.id} m={m} />
          ))}
        </div>
      )}
    </div>
  );
}

function StoryboardRow({ m }: { m: MovieSummary }) {
  const d = useQuery({
    queryKey: ["movie", m.id],
    queryFn: () => api.get<MovieDetail>(`/api/movies/${m.id}`),
  });
  const shots = d.data?.shots ?? [];
  return (
    <div className="rounded-2xl border border-border bg-card/40 p-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <Link
            to="/movies/$id"
            params={{ id: m.id }}
            className="font-display text-2xl font-semibold hover:text-primary"
          >
            {m.title}
          </Link>
          <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
            <StatusBadge status={m.status} /> {shots.length} shots · {seconds(m.durationTarget)} ·{" "}
            {timeAgo(m.createdAt)}
          </div>
        </div>
      </div>
      <div className="flex gap-2 overflow-x-auto pb-2">
        {shots.map((s) => (
          <div key={s.id} className="w-28 shrink-0">
            <div className="aspect-[9/16] overflow-hidden rounded-lg bg-muted">
              {s.thumbnailUrl && (
                <img
                  src={s.thumbnailUrl}
                  alt=""
                  className="h-full w-full object-cover"
                  loading="lazy"
                />
              )}
            </div>
            <div className="mt-1 font-mono text-[10px] text-muted-foreground">
              {s.key} · {s.spec.edit_duration.toFixed(1)}s
            </div>
            <div className="line-clamp-3 text-[11px]">{humanize(s.spec.action)}</div>
            <div className="mt-0.5 text-[10px] text-muted-foreground">
              {s.spec.framing} · {s.spec.transition_in}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
