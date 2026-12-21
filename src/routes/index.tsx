import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Film, PawPrint, Play, Sparkles } from "lucide-react";

import { EmptyState, PageHeader, StatusBadge } from "@/components/studio/AppShell";
import { STAGES } from "@/domain/settings";
import { api, seconds, timeAgo, usd, type MovieSummary } from "@/lib/api";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Movies — Pixa" },
      {
        name: "description",
        content: "Your generated animated short films and productions in progress.",
      },
      { property: "og:title", content: "Movies — Pixa" },
      {
        property: "og:description",
        content: "Your generated animated short films and productions in progress.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: MoviesPage,
});

function stageLabel(stage: string): string {
  return (
    STAGES.find((s) => s.key === stage)?.label ??
    (stage === "completed" ? "Complete" : stage === "queued" ? "Queued" : stage)
  );
}

function MoviesPage() {
  const q = useQuery({
    queryKey: ["movies"],
    queryFn: () => api.get<{ movies: MovieSummary[] }>("/api/movies"),
    refetchInterval: (query) =>
      query.state.data?.movies.some((m) => m.status === "running" || m.status === "queued")
        ? 3000
        : 15000,
  });
  const movies = q.data?.movies ?? [];
  return (
    <div className="pb-16">
      <PageHeader
        title="Movies"
        subtitle="Every production, from the first storyboard to the final export. Productions keep running in the background when you close the app."
        actions={
          <Link
            to="/create"
            className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:brightness-110"
          >
            <Sparkles className="h-4 w-4" /> Generate movie
          </Link>
        }
      />
      <PetBanner />
      {q.isLoading ? (
        <Grid>
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="aspect-[9/16] rounded-2xl bg-card shimmer" />
          ))}
        </Grid>
      ) : q.isError ? (
        <EmptyState icon={Film} title="Couldn't load movies">
          {(q.error as Error).message}
        </EmptyState>
      ) : movies.length === 0 ? (
        <EmptyState icon={Film} title="No movies yet">
          Upload reference material, optionally describe a storyline, and press{" "}
          <b>Generate movie</b>. Production runs automatically.
          <div className="mt-6">
            <Link
              to="/create"
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground"
            >
              <Sparkles className="h-4 w-4" /> Create your first movie
            </Link>
          </div>
        </EmptyState>
      ) : (
        <Grid>
          {movies.map((m) => (
            <MovieCard key={m.id} m={m} />
          ))}
        </Grid>
      )}
    </div>
  );
}

function PetBanner() {
  return (
    <div className="px-6 pb-6 md:px-10">
      <Link
        to="/pets"
        className="flex items-center gap-4 rounded-2xl bg-card p-4 ring-1 ring-border transition hover:ring-primary/40"
      >
        <div className="grid h-12 w-12 shrink-0 place-items-center rounded-xl bg-primary/15 text-primary">
          <PawPrint className="h-6 w-6" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="font-display text-lg font-semibold leading-tight">
            Make a movie starring your pets
          </div>
          <div className="text-sm text-muted-foreground">
            Upload their photos, say who they are and what happens. They talk, too.
          </div>
        </div>
        <span className="hidden rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground sm:block">
          Start
        </span>
      </Link>
    </div>
  );
}

function Grid({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-2 gap-5 px-6 sm:grid-cols-3 md:px-10 lg:grid-cols-4 xl:grid-cols-5">
      {children}
    </div>
  );
}

function MovieCard({ m }: { m: MovieSummary }) {
  const live = m.status === "running" || m.status === "queued";
  return (
    <Link
      to={m.isPetMovie ? "/pets/$id" : "/movies/$id"}
      params={{ id: m.id }}
      className="group block"
      data-testid="movie-card"
    >
      <div className="relative aspect-[9/16] overflow-hidden rounded-2xl bg-card ring-1 ring-border transition group-hover:ring-primary/40">
        {m.thumbnailUrl ? (
          <img
            src={m.thumbnailUrl}
            alt=""
            className="h-full w-full object-cover transition duration-500 group-hover:scale-[1.03]"
            loading="lazy"
          />
        ) : (
          <div className="grid h-full place-items-center">
            <Film className="h-8 w-8 text-muted-foreground/50" />
          </div>
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/10 to-transparent" />
        <div className="absolute left-3 top-3">
          <StatusBadge status={m.status} />
        </div>
        {m.finalUrl && (
          <div className="absolute right-3 top-3 grid h-8 w-8 place-items-center rounded-full bg-black/50 text-white opacity-0 backdrop-blur transition group-hover:opacity-100">
            <Play className="h-3.5 w-3.5 fill-current" />
          </div>
        )}
        <div className="absolute inset-x-0 bottom-0 p-3.5">
          <div className="font-display text-lg font-semibold leading-tight text-white">
            {m.title}
          </div>
          <div className="mt-1 text-[11px] text-white/60">
            {live
              ? stageLabel(m.stage)
              : m.status === "paused"
                ? "Paused"
                : `${seconds(m.durationTarget)} · ${m.quality}`}{" "}
            · {timeAgo(m.createdAt)}
          </div>
          {live && (
            <div className="mt-2 h-1 overflow-hidden rounded-full bg-white/15">
              <div
                className="h-full rounded-full bg-primary transition-all"
                style={{ width: `${Math.round(overall(m) * 100)}%` }}
              />
            </div>
          )}
        </div>
      </div>
      <div className="mt-2 flex justify-between px-1 text-[11px] text-muted-foreground">
        <span>{m.genre}</span>
        <span>{usd(m.confirmedCost)} spent</span>
      </div>
    </Link>
  );
}

export function overall(m: Pick<MovieSummary, "stage" | "stageProgress" | "status">): number {
  if (m.status === "completed") return 1;
  const i = STAGES.findIndex((s) => s.key === m.stage);
  if (i < 0) return 0.02;
  return Math.min(0.99, (i + Math.max(0, Math.min(1, m.stageProgress))) / STAGES.length);
}
