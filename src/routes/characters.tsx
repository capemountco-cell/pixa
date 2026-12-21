import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Users } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { EmptyState, PageHeader } from "@/components/studio/AppShell";
import { Dropzone } from "@/components/studio/Dropzone";
import { LibraryCard } from "@/components/studio/Library";
import { api, type Asset, type LibraryItem } from "@/lib/api";

export const Route = createFileRoute("/characters")({
  head: () => ({
    meta: [
      { title: "Characters — Pixa" },
      {
        name: "description",
        content:
          "The permanent character library: canonical references, wardrobe and voices reused in every episode.",
      },
      { property: "og:title", content: "Characters — Pixa" },
      { property: "og:description", content: "The permanent character library." },
    ],
  }),
  component: CharactersPage,
});

const VIEWS = ["front", "three_quarter", "side", "full_body", "expressions"];

function CharactersPage() {
  const q = useQuery({
    queryKey: ["characters"],
    queryFn: () => api.get<{ characters: LibraryItem[] }>("/api/characters"),
    refetchInterval: 10_000,
  });
  const [adding, setAdding] = useState(false);
  const items = q.data?.characters ?? [];
  return (
    <div className="pb-16">
      <PageHeader
        title="Characters"
        subtitle="Characters are extracted from your references and kept permanently. Missing canonical views are generated once and reused; approve a character to lock its identity for every future episode."
        actions={
          <button className="btn btn-primary" onClick={() => setAdding((a) => !a)}>
            <Plus className="h-4 w-4" /> Add character
          </button>
        }
      />
      {adding && <NewCharacter onDone={() => setAdding(false)} />}
      {items.length === 0 && !q.isLoading ? (
        <EmptyState icon={Users} title="No characters yet">
          Generate a movie with reference images, or add a character manually.
        </EmptyState>
      ) : (
        <div className="grid gap-5 px-6 md:px-10 lg:grid-cols-2 2xl:grid-cols-3">
          {items.map((c) => (
            <LibraryCard
              key={c.id}
              item={c}
              endpoint="characters"
              views={VIEWS}
              queryKey="characters"
            />
          ))}
        </div>
      )}
    </div>
  );
}

function NewCharacter({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [refs, setRefs] = useState<Asset[]>([]);
  const create = useMutation({
    mutationFn: () =>
      api.post("/api/characters", { name, description, referenceAssetIds: refs.map((r) => r.id) }),
    onSuccess: () => {
      toast.success("Character added");
      void qc.invalidateQueries({ queryKey: ["characters"] });
      onDone();
    },
    onError: (e) => toast.error((e as Error).message),
  });
  return (
    <div className="mx-6 mb-8 grid gap-4 rounded-2xl border border-border bg-card/50 p-5 md:mx-10 md:grid-cols-2">
      <div className="space-y-3">
        <input
          className="input"
          placeholder="Name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <textarea
          className="input min-h-[110px]"
          placeholder="Identity: face, hair, body, signature accessories, personality…"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
        <button
          className="btn btn-primary"
          disabled={!name || create.isPending}
          onClick={() => create.mutate()}
        >
          Create character
        </button>
      </div>
      <Dropzone
        assets={refs}
        onChange={setRefs}
        role="canonical_ref"
        accept="image/*"
        compact
        title="Reference images"
        hint="The first image becomes the front view"
      />
    </div>
  );
}
