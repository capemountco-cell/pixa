import { Link, useRouterState } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  Clapperboard,
  Film,
  Images,
  LayoutList,
  MapPin,
  PawPrint,
  Settings,
  Sparkles,
  Users,
} from "lucide-react";
import type { ReactNode } from "react";

import { api, type StatusInfo } from "@/lib/api";
import { cn } from "@/lib/utils";

const NAV = [
  { to: "/", label: "Movies", icon: Film, exact: true },
  { to: "/pets", label: "Pet movie", icon: PawPrint },
  { to: "/characters", label: "Characters", icon: Users },
  { to: "/storyboards", label: "Storyboards", icon: Clapperboard },
  { to: "/locations", label: "Locations", icon: MapPin },
  { to: "/assets", label: "Asset Library", icon: Images },
  { to: "/queue", label: "Generation Queue", icon: LayoutList },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

export function AppShell({ children }: { children: ReactNode }) {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const status = useQuery({
    queryKey: ["status"],
    queryFn: () => api.get<StatusInfo>("/api/status"),
    refetchInterval: 15_000,
  });
  const s = status.data;
  return (
    <div className="flex min-h-screen bg-vignette text-foreground">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar/80 px-3 py-5 backdrop-blur md:flex">
        <Link to="/" className="mb-8 flex items-center gap-2.5 px-3">
          <div className="grid h-8 w-8 place-items-center rounded-lg bg-primary/15 text-primary ring-1 ring-primary/30">
            <Sparkles className="h-4 w-4" />
          </div>
          <div className="leading-tight">
            <div className="font-display text-xl font-semibold">Pixa</div>
            <div className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
              Movie Studio
            </div>
          </div>
        </Link>
        <Link
          to="/create"
          className="mb-6 flex items-center justify-center gap-2 rounded-lg bg-primary px-3 py-2.5 text-sm font-semibold text-primary-foreground shadow-lg shadow-primary/10 transition hover:brightness-110"
        >
          <Sparkles className="h-4 w-4" /> New movie
        </Link>
        <nav className="flex flex-1 flex-col gap-0.5">
          {NAV.map((n) => {
            const active =
              "exact" in n && n.exact
                ? path === n.to || path.startsWith("/movies")
                : path.startsWith(n.to);
            return (
              <Link
                key={n.to}
                to={n.to}
                className={cn(
                  "flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition",
                  active
                    ? "bg-sidebar-accent text-sidebar-accent-foreground"
                    : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
                )}
              >
                <n.icon className={cn("h-4 w-4", active && "text-primary")} />
                {n.label}
              </Link>
            );
          })}
        </nav>
        <div className="space-y-1.5 rounded-lg border border-sidebar-border px-3 py-2.5 text-[11px] text-muted-foreground">
          <StatusDot
            ok={!!s && s.workersOnline > 0}
            label={
              s
                ? s.workersOnline
                  ? `${s.workersOnline} worker${s.workersOnline > 1 ? "s" : ""} online`
                  : "No worker running"
                : "…"
            }
          />
          <StatusDot
            ok={s?.providerMode === "replicate" && s.replicateTokenConfigured}
            warn={s?.providerMode === "mock"}
            label={
              s
                ? s.providerMode === "mock"
                  ? "Mock provider (no credits)"
                  : s.replicateTokenConfigured
                    ? "Replicate connected"
                    : "Replicate token missing"
                : "…"
            }
          />
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-1 overflow-x-auto border-b border-border px-3 py-2 md:hidden">
          {NAV.map((n) => (
            <Link
              key={n.to}
              to={n.to}
              className="whitespace-nowrap rounded-md px-2.5 py-1.5 text-xs text-muted-foreground [&.active]:bg-accent [&.active]:text-foreground"
            >
              {n.label}
            </Link>
          ))}
        </header>
        <main className="flex-1">{children}</main>
      </div>
    </div>
  );
}

function StatusDot({ ok, warn, label }: { ok: boolean; warn?: boolean; label: string }) {
  return (
    <div className="flex items-center gap-2">
      <span
        className={cn(
          "h-1.5 w-1.5 rounded-full",
          ok ? "bg-success" : warn ? "bg-warning" : "bg-destructive",
        )}
      />
      {label}
    </div>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4 px-6 pb-6 pt-8 md:px-10">
      <div>
        <h1 className="font-display text-4xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-1.5 max-w-2xl text-sm text-muted-foreground">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = {
    completed: "bg-success/15 text-success ring-success/30",
    approved: "bg-success/15 text-success ring-success/30",
    running: "bg-primary/15 text-primary ring-primary/30",
    rendering: "bg-primary/15 text-primary ring-primary/30",
    reviewing: "bg-chart-2/15 text-chart-2 ring-chart-2/30",
    retrying: "bg-warning/15 text-warning ring-warning/30",
    queued: "bg-muted text-muted-foreground ring-border",
    pending: "bg-muted text-muted-foreground ring-border",
    paused: "bg-warning/15 text-warning ring-warning/30",
    awaiting_approval: "bg-chart-2/15 text-chart-2 ring-chart-2/30",
    flagged: "bg-warning/15 text-warning ring-warning/30",
    failed: "bg-destructive/15 text-destructive ring-destructive/30",
    canceled: "bg-muted text-muted-foreground ring-border",
  };
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium capitalize ring-1",
        map[status] ?? map["queued"],
      )}
    >
      {status.replace(/_/g, " ")}
    </span>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  children,
}: {
  icon: typeof Film;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="mx-6 flex flex-col items-center justify-center rounded-2xl border border-dashed border-border px-6 py-20 text-center md:mx-10">
      <Icon className="mb-4 h-8 w-8 text-muted-foreground" />
      <div className="font-display text-2xl">{title}</div>
      {children && <div className="mt-2 max-w-md text-sm text-muted-foreground">{children}</div>}
    </div>
  );
}
