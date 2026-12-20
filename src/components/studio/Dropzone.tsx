import { FileText, Film, ImageIcon, Loader2, Music, Upload, X } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";

import { uploadFiles, type Asset } from "@/lib/api";
import { cn } from "@/lib/utils";

export function Dropzone({
  assets,
  onChange,
  role = "reference",
  accept = "image/*,video/*,audio/*,.md,.markdown,.txt,.json,.fountain",
  title = "Drop reference material",
  hint = "Video clips, screenshots, character art, production documents (MD) and storyboards (JSON)",
  compact,
  multiple = true,
}: {
  assets: Asset[];
  onChange: (a: Asset[]) => void;
  role?: string;
  accept?: string;
  title?: string;
  hint?: string;
  compact?: boolean;
  multiple?: boolean;
}) {
  const [over, setOver] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const add = useCallback(
    async (files: File[]) => {
      if (!files.length) return;
      setProgress(0);
      try {
        const uploaded = await uploadFiles(multiple ? files : files.slice(0, 1), role, setProgress);
        const merged = multiple
          ? [...assets.filter((a) => !uploaded.some((u) => u.id === a.id)), ...uploaded]
          : uploaded;
        onChange(merged);
      } catch (e) {
        toast.error((e as Error).message);
      } finally {
        setProgress(null);
      }
    },
    [assets, multiple, onChange, role],
  );

  return (
    <div>
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          void add([...e.dataTransfer.files]);
        }}
        onClick={() => input.current?.click()}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
        className={cn(
          "group flex cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed text-center transition",
          compact ? "px-4 py-5" : "px-6 py-10",
          over
            ? "border-primary bg-primary/5"
            : "border-border bg-card/40 hover:border-primary/40 hover:bg-card/70",
        )}
      >
        <input
          ref={input}
          type="file"
          multiple={multiple}
          accept={accept}
          className="hidden"
          data-testid={`upload-${role}`}
          onChange={(e) => {
            void add([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        {progress !== null ? (
          <>
            <Loader2 className="mb-2 h-6 w-6 animate-spin text-primary" />
            <div className="text-sm">Uploading… {Math.round(progress * 100)}%</div>
          </>
        ) : (
          <>
            <div className="mb-3 grid h-11 w-11 place-items-center rounded-full bg-primary/10 text-primary ring-1 ring-primary/20 transition group-hover:scale-105">
              <Upload className="h-5 w-5" />
            </div>
            <div className="text-sm font-medium">{title}</div>
            <div className="mt-1 max-w-md text-xs text-muted-foreground">{hint}</div>
          </>
        )}
      </div>
      {assets.length > 0 && (
        <div className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-5 lg:grid-cols-6">
          {assets.map((a) => (
            <AssetTile
              key={a.id}
              asset={a}
              onRemove={() => onChange(assets.filter((x) => x.id !== a.id))}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function AssetTile({ asset, onRemove }: { asset: Asset; onRemove?: () => void }) {
  const Icon =
    asset.kind === "video"
      ? Film
      : asset.kind === "audio"
        ? Music
        : asset.kind === "image"
          ? ImageIcon
          : FileText;
  return (
    <div className="group relative aspect-square overflow-hidden rounded-xl bg-card ring-1 ring-border">
      {asset.kind === "image" ? (
        <img
          src={asset.url}
          alt={asset.filename}
          className="h-full w-full object-cover"
          loading="lazy"
        />
      ) : asset.kind === "video" ? (
        <video
          src={`${asset.url}#t=0.5`}
          muted
          preload="metadata"
          className="h-full w-full object-cover"
        />
      ) : (
        <div className="grid h-full place-items-center p-2">
          <Icon className="h-6 w-6 text-muted-foreground" />
        </div>
      )}
      <div className="absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/80 to-transparent px-2 pb-1.5 pt-4 text-[10px] text-white/80">
        {asset.kind === "video" && <Film className="mr-1 inline h-3 w-3" />}
        {asset.filename}
      </div>
      {onRemove && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full bg-black/60 text-white opacity-0 transition group-hover:opacity-100"
          aria-label={`Remove ${asset.filename}`}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
