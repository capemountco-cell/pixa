import { useMutation, useQueryClient } from "@tanstack/react-query";
import { BadgeCheck, ImagePlus, Loader2, Lock } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { api, uploadFiles, type LibraryItem } from "@/lib/api";
import { cn } from "@/lib/utils";

const VIEW_LABELS: Record<string, string> = {
  front: "Front",
  three_quarter: "¾ view",
  side: "Side",
  full_body: "Full body",
  expressions: "Expressions",
  establishing: "Establishing",
};

export function LibraryCard({
  item,
  endpoint,
  views,
  queryKey,
}: {
  item: LibraryItem;
  endpoint: "characters" | "locations";
  views: string[];
  queryKey: string;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const patch = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.patch(`/api/${endpoint}/${item.id}`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: [queryKey] }),
    onError: (e) => toast.error((e as Error).message),
  });
  const sources = Object.keys(item.refs).filter(
    (k) => k.startsWith("source") || k.startsWith("wardrobe"),
  );
  const hero =
    item.refUrls["front"] ??
    item.refUrls["establishing"] ??
    Object.values(item.refUrls).find(Boolean) ??
    null;
  const p = item.profile;
  const description =
    (p.facial_identity as string | undefined) ?? (p.description as string | undefined) ?? "";
  return (
    <div
      className="overflow-hidden rounded-2xl border border-border bg-card/50"
      data-testid="library-card"
    >
      <div className="flex gap-4 p-4">
        <div className="h-36 w-24 shrink-0 overflow-hidden rounded-xl bg-muted">
          {hero && <img src={hero} alt={item.name} className="h-full w-full object-cover" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="font-display text-2xl font-semibold leading-tight">{item.name}</div>
              <div className="font-mono text-[11px] text-muted-foreground">
                @{item.code}
                {item.kind ? ` · ${item.kind}` : ""}
              </div>
            </div>
            <button
              onClick={() => patch.mutate({ approved: !item.approved })}
              className={cn(
                "flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] ring-1 transition",
                item.approved
                  ? "bg-success/15 text-success ring-success/30"
                  : "text-muted-foreground ring-border hover:text-foreground",
              )}
              title={
                item.approved
                  ? "Approved: the profile is locked and references are reused"
                  : "Approve to lock this profile for all future episodes"
              }
            >
              {item.approved ? <Lock className="h-3 w-3" /> : <BadgeCheck className="h-3 w-3" />}
              {item.approved ? "Approved" : "Approve"}
            </button>
          </div>
          <p className="mt-2 line-clamp-3 text-xs text-muted-foreground">{description}</p>
          <button
            className="mt-2 text-xs text-primary hover:underline"
            onClick={() => setOpen((o) => !o)}
          >
            {open ? "Hide details" : "Details"}
          </button>
        </div>
      </div>
      <div className="grid grid-cols-5 gap-1.5 px-4 pb-4">
        {views.map((v) => (
          <RefSlot
            key={v}
            label={VIEW_LABELS[v] ?? v}
            url={item.refUrls[v] ?? null}
            onUpload={(assetId) => patch.mutate({ setRef: { view: v, assetId } })}
          />
        ))}
      </div>
      {open && (
        <div className="space-y-3 border-t border-border bg-background/30 p-4 text-xs">
          {Object.entries(p)
            .filter(
              ([k, v]) =>
                !["code", "name", "wardrobe", "voice", "source_image_indices", "kind"].includes(
                  k,
                ) &&
                typeof v === "string" &&
                v,
            )
            .map(([k, v]) => (
              <div key={k}>
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                  {k.replace(/_/g, " ")}
                </div>
                <div>{String(v)}</div>
              </div>
            ))}
          {!!p.wardrobe?.length && (
            <div>
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                Wardrobe
              </div>
              {p.wardrobe.map((w) => (
                <div key={w.id}>
                  <span className="font-medium">{w.name}</span> — {w.description}
                </div>
              ))}
            </div>
          )}
          {p.voice && (
            <div>
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                Voice
              </div>
              <div>
                {p.voice.description}{" "}
                {p.voice.tts_voice_id && (
                  <span className="text-muted-foreground">({p.voice.tts_voice_id})</span>
                )}
              </div>
            </div>
          )}
          {sources.length > 0 && (
            <div>
              <div className="mb-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                Source & variation images
              </div>
              <div className="flex flex-wrap gap-1.5">
                {sources.map(
                  (k) =>
                    item.refUrls[k] && (
                      <img
                        key={k}
                        src={item.refUrls[k]!}
                        alt={k}
                        title={k}
                        className="h-20 w-12 rounded-md object-cover"
                      />
                    ),
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function RefSlot({
  label,
  url,
  onUpload,
}: {
  label: string;
  url: string | null;
  onUpload: (assetId: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      onClick={() => input.current?.click()}
      className="group relative aspect-[3/4] overflow-hidden rounded-lg bg-muted ring-1 ring-border hover:ring-primary/40"
      title={url ? `Replace ${label}` : `Upload ${label}`}
    >
      <input
        ref={input}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          setBusy(true);
          try {
            const [a] = await uploadFiles([f], "canonical_ref");
            if (a) onUpload(a.id);
          } catch (err) {
            toast.error((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      />
      {url ? (
        <img src={url} alt={label} className="h-full w-full object-cover" />
      ) : (
        <div className="grid h-full place-items-center">
          <ImagePlus className="h-4 w-4 text-muted-foreground/60" />
        </div>
      )}
      {busy && (
        <div className="absolute inset-0 grid place-items-center bg-black/50">
          <Loader2 className="h-4 w-4 animate-spin" />
        </div>
      )}
      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent px-1 pb-0.5 pt-3 text-[9px] text-white/80">
        {label}
      </div>
    </button>
  );
}
