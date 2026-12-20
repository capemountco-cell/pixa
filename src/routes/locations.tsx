import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { MapPin } from "lucide-react";
import { useState } from "react";

import { EmptyState, PageHeader } from "@/components/studio/AppShell";
import { LibraryCard } from "@/components/studio/Library";
import { api, type LibraryItem } from "@/lib/api";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/locations")({
  head: () => ({
    meta: [
      { title: "Locations — Pixa" },
      {
        name: "description",
        content: "Reusable locations, props, furniture and accessories with reference images.",
      },
      { property: "og:title", content: "Locations — Pixa" },
      {
        property: "og:description",
        content: "Reusable locations, props, furniture and accessories.",
      },
    ],
  }),
  component: LocationsPage,
});

const KINDS = ["all", "location", "prop", "furniture", "accessory"] as const;

function LocationsPage() {
  const q = useQuery({
    queryKey: ["locations"],
    queryFn: () => api.get<{ elements: LibraryItem[] }>("/api/locations"),
    refetchInterval: 10_000,
  });
  const [kind, setKind] = useState<(typeof KINDS)[number]>("all");
  const items = (q.data?.elements ?? []).filter((e) => kind === "all" || e.kind === kind);
  return (
    <div className="pb-16">
      <PageHeader
        title="Locations & props"
        subtitle="Sets and objects recognised in your references or invented by the screenwriter. Their reference images keep rooms, furniture and accessories consistent across shots and episodes."
      />
      <div className="mb-6 flex gap-1.5 px-6 md:px-10">
        {KINDS.map((k) => (
          <button
            key={k}
            onClick={() => setKind(k)}
            className={cn(
              "rounded-full border px-3 py-1 text-xs capitalize",
              kind === k
                ? "border-primary/50 bg-primary/15"
                : "border-border text-muted-foreground",
            )}
          >
            {k}
          </button>
        ))}
      </div>
      {items.length === 0 && !q.isLoading ? (
        <EmptyState icon={MapPin} title="Nothing here yet">
          Locations and props are added automatically during production.
        </EmptyState>
      ) : (
        <div className="grid gap-5 px-6 md:px-10 lg:grid-cols-2 2xl:grid-cols-3">
          {items.map((c) => (
            <LibraryCard
              key={c.id}
              item={c}
              endpoint="locations"
              views={["establishing"]}
              queryKey="locations"
            />
          ))}
        </div>
      )}
    </div>
  );
}
