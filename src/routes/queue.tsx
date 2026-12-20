import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { LayoutList, Loader2 } from "lucide-react";

import { EmptyState, PageHeader, StatusBadge } from "@/components/studio/AppShell";
import { api, timeAgo, usd } from "@/lib/api";

export const Route = createFileRoute("/queue")({
  head: () => ({
    meta: [
      { title: "Generation Queue — Pixa" },
      { name: "description", content: "Background jobs, in-flight predictions and workers." },
      { property: "og:title", content: "Generation Queue — Pixa" },
      {
        property: "og:description",
        content: "Background jobs, in-flight predictions and workers.",
      },
    ],
  }),
  component: QueuePage,
});

interface QueueData {
  jobs: {
    id: string;
    type: string;
    movie_id: string | null;
    title: string | null;
    status: string;
    attempts: number;
    max_attempts: number;
    run_at: string;
    locked_by: string | null;
    last_error: string | null;
    payload: Record<string, unknown>;
    updated_at: string;
  }[];
  predictions: {
    id: string;
    purpose: string;
    model: string;
    status: string;
    estimated_cost: number;
    movie_id: string | null;
    title: string | null;
    replicate_id: string | null;
    created_at: string;
  }[];
  workers: { workerId: string; at: string; running: Record<string, number> }[];
}

const JOB_LABEL: Record<string, string> = {
  "movie.advance": "Production step",
  "shot.render": "Render shot",
  "movie.export": "Export",
};

function QueuePage() {
  const q = useQuery({
    queryKey: ["queue"],
    queryFn: () => api.get<QueueData>("/api/queue"),
    refetchInterval: 2000,
  });
  const d = q.data;
  return (
    <div className="pb-16">
      <PageHeader
        title="Generation Queue"
        subtitle="Jobs live in Postgres and are leased by persistent workers, so closing the browser or restarting a worker never loses work or duplicates a paid prediction."
      />
      <div className="grid gap-6 px-6 md:px-10 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="space-y-6">
          <Panel title="In-flight predictions" count={d?.predictions.length}>
            {!d?.predictions.length ? (
              <Muted>Nothing is rendering right now.</Muted>
            ) : (
              <table className="w-full text-xs">
                <tbody>
                  {d.predictions.map((p) => (
                    <tr key={p.id} className="border-t border-border first:border-0">
                      <td className="py-2 pr-3">
                        <Loader2 className="inline h-3 w-3 animate-spin text-primary" />{" "}
                        {p.purpose.replace(/_/g, " ")}
                      </td>
                      <td className="py-2 pr-3 font-mono text-muted-foreground">{p.model}</td>
                      <td className="py-2 pr-3">
                        {p.movie_id ? (
                          <Link
                            to="/movies/$id"
                            params={{ id: p.movie_id }}
                            className="hover:text-primary"
                          >
                            {p.title}
                          </Link>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        <StatusBadge status={p.status === "processing" ? "rendering" : "queued"} />
                      </td>
                      <td className="py-2 text-right tabular-nums text-muted-foreground">
                        ~{usd(p.estimated_cost)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
          <Panel title="Jobs" count={d?.jobs.length}>
            {!d?.jobs.length ? (
              <EmptyState icon={LayoutList} title="Queue is empty" />
            ) : (
              <table className="w-full text-xs">
                <thead className="text-left text-muted-foreground">
                  <tr>
                    <th className="pb-2 font-medium">Job</th>
                    <th className="pb-2 font-medium">Movie</th>
                    <th className="pb-2 font-medium">Status</th>
                    <th className="pb-2 font-medium">Attempts</th>
                    <th className="pb-2 text-right font-medium">Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {d.jobs.map((j) => (
                    <tr key={j.id} className="border-t border-border align-top">
                      <td className="py-2 pr-3">
                        {JOB_LABEL[j.type] ?? j.type}
                        {j.last_error && (
                          <div
                            className="mt-0.5 max-w-md truncate text-[10px] text-destructive"
                            title={j.last_error}
                          >
                            {j.last_error}
                          </div>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        {j.movie_id ? (
                          <Link
                            to="/movies/$id"
                            params={{ id: j.movie_id }}
                            className="hover:text-primary"
                          >
                            {j.title}
                          </Link>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        <StatusBadge status={j.status === "done" ? "completed" : j.status} />
                      </td>
                      <td className="py-2 pr-3 tabular-nums">
                        {j.attempts}/{j.max_attempts}
                      </td>
                      <td className="py-2 text-right text-muted-foreground">
                        {timeAgo(j.updated_at)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
        </div>
        <Panel title="Workers" count={d?.workers.length}>
          {!d?.workers.length ? (
            <Muted>
              No worker is running. Start one with{" "}
              <code className="rounded bg-muted px-1">npm run worker</code>. Queued jobs wait safely
              until a worker is available.
            </Muted>
          ) : (
            d.workers.map((w) => (
              <div
                key={w.workerId}
                className="flex items-center justify-between border-t border-border py-2 text-xs first:border-0"
              >
                <span className="flex items-center gap-2">
                  <span className="h-1.5 w-1.5 rounded-full bg-success" />
                  {w.workerId}
                </span>
                <span className="text-muted-foreground">
                  {Object.entries(w.running)
                    .filter(([, n]) => n > 0)
                    .map(([k, n]) => `${n} ${JOB_LABEL[k] ?? k}`)
                    .join(", ") || "idle"}
                </span>
              </div>
            ))
          )}
        </Panel>
      </div>
    </div>
  );
}

function Panel({
  title,
  count,
  children,
}: {
  title: string;
  count?: number | undefined;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-border bg-card/50 p-5">
      <div className="mb-3 flex items-baseline justify-between">
        <h3 className="font-display text-xl font-semibold">{title}</h3>
        {count !== undefined && <span className="text-xs text-muted-foreground">{count}</span>}
      </div>
      {children}
    </div>
  );
}

function Muted({ children }: { children: React.ReactNode }) {
  return <div className="text-xs text-muted-foreground">{children}</div>;
}
