import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Images } from "lucide-react";
import { useState } from "react";

import { EmptyState, PageHeader } from "@/components/studio/AppShell";
import { AssetTile, Dropzone } from "@/components/studio/Dropzone";
import { api, type Asset } from "@/lib/api";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/assets")({
  head: () => ({
    meta: [
      { title: "Asset Library — Pixa" },
      {
        name: "description",
        content:
          "Every uploaded and generated asset: references, clips, voices, music and exports.",
      },
      { property: "og:title", content: "Asset Library — Pixa" },
      { property: "og:description", content: "Every uploaded and generated asset." },
    ],
  }),
  component: AssetsPage,
});

const FILTERS = [
  { key: "", label: "All" },
  { key: "reference", label: "References" },
  { key: "character_ref,location_ref,canonical_ref", label: "Character & set refs" },
  { key: "clip", label: "Rendered clips" },
  { key: "voice,dialogue", label: "Voices" },
  { key: "music,sfx", label: "Music & SFX" },
  { key: "export", label: "Exports" },
];

function AssetsPage() {
  const [role, setRole] = useState("");
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["assets", role],
    queryFn: () => api.get<{ assets: Asset[] }>(`/api/assets${role ? `?role=${role}` : ""}`),
  });
  const [uploaded, setUploaded] = useState<Asset[]>([]);
  const assets = q.data?.assets ?? [];
  return (
    <div className="pb-16">
      <PageHeader
        title="Asset Library"
        subtitle="Everything uploaded or generated is stored durably and content-addressed, so nothing is downloaded or generated twice."
      />
      <div className="px-6 md:px-10">
        <Dropzone
          assets={uploaded}
          onChange={(a) => {
            setUploaded(a);
            void qc.invalidateQueries({ queryKey: ["assets"] });
          }}
          compact
          title="Add references to the library"
        />
        <div className="my-6 flex flex-wrap gap-1.5">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              onClick={() => setRole(f.key)}
              className={cn(
                "rounded-full border px-3 py-1 text-xs",
                role === f.key
                  ? "border-primary/50 bg-primary/15"
                  : "border-border text-muted-foreground",
              )}
            >
              {f.label}
            </button>
          ))}
        </div>
        {assets.length === 0 && !q.isLoading ? (
          <EmptyState icon={Images} title="No assets" />
        ) : (
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-5 lg:grid-cols-8">
            {assets.map((a) => (
              <a
                key={a.id}
                href={a.url}
                target="_blank"
                rel="noreferrer"
                title={`${a.filename} · ${a.role}`}
              >
                <AssetTile asset={a} />
              </a>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
