import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  BookOpen,
  Check,
  ChevronDown,
  Clapperboard,
  Info,
  Loader2,
  Shuffle,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { PageHeader } from "@/components/studio/AppShell";
import { Dropzone } from "@/components/studio/Dropzone";
import { Toggle } from "@/components/studio/Toggle";
import { GENRES, LANGUAGES, QUALITY_PRESETS, type Quality } from "@/domain/settings";
import {
  api,
  ApiError,
  usd,
  type Asset,
  type CostEstimate,
  type LibraryItem,
  type MovieParams,
  type StatusInfo,
  type StudioSettings,
} from "@/lib/api";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/create")({
  head: () => ({
    meta: [
      { title: "New movie — Pixa" },
      {
        name: "description",
        content: "Upload references, describe a story and generate a complete animated short film.",
      },
      { property: "og:title", content: "New movie — Pixa" },
      {
        property: "og:description",
        content: "Upload references, describe a story and generate a complete animated short film.",
      },
    ],
  }),
  component: CreatePage,
});

const DURATIONS = [30, 60, 90, 150, 240];
type Mode = MovieParams["mode"];
const MODES: { key: Mode; label: string; icon: typeof Shuffle; text: string }[] = [
  {
    key: "automatic",
    label: "Automatic episode",
    icon: Shuffle,
    text: "Invents an original episode with your characters",
  },
  {
    key: "story",
    label: "Story-based",
    icon: BookOpen,
    text: "Turns your storyline into a finished film",
  },
  {
    key: "storyboard",
    label: "Storyboard execution",
    icon: Clapperboard,
    text: "Executes an uploaded screenplay or storyboard JSON",
  },
];

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function CreatePage() {
  const navigate = useNavigate();
  const [refs, setRefs] = useState<Asset[]>([]);
  const [storyboardFile, setStoryboardFile] = useState<Asset[]>([]);
  const [storyline, setStoryline] = useState("");
  const [mode, setMode] = useState<Mode>("automatic");
  const [modeTouched, setModeTouched] = useState(false);
  const [genre, setGenre] = useState<string>(GENRES[0]);
  const [duration, setDuration] = useState(150);
  const [characterIds, setCharacterIds] = useState<string[]>([]);
  const [language, setLanguage] = useState("en");
  const [subtitleLanguages, setSubtitleLanguages] = useState<string[]>(["en", "it"]);
  const [burnInCaptions, setBurnInCaptions] = useState(false);
  const [rating, setRating] = useState<"general" | "pg13" | "">("");
  const [quality, setQuality] = useState<Quality>("standard");
  const [advanced, setAdvanced] = useState(false);
  const [budget, setBudget] = useState<number | "">("");
  const [maxRetries, setMaxRetries] = useState<number | "">("");
  const [fps, setFps] = useState<24 | 30>(24);
  const [audioMode, setAudioMode] = useState<"" | "native" | "voice_refs" | "tts_lipsync">("");
  const [videoModel, setVideoModel] = useState("");

  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get<{ settings: StudioSettings; status: StatusInfo }>("/api/settings"),
  });
  const characters = useQuery({
    queryKey: ["characters"],
    queryFn: () => api.get<{ characters: LibraryItem[] }>("/api/characters"),
  });

  // Infer the mode from what the user provides, unless they picked one.
  useEffect(() => {
    if (modeTouched) return;
    if (storyboardFile.length) setMode("storyboard");
    else if (storyline.trim().length > 12) setMode("story");
    else setMode("automatic");
  }, [storyline, storyboardFile, modeTouched]);

  // A storyboard JSON dropped in the reference area is treated as the storyboard to execute.
  useEffect(() => {
    const sb = refs.find((a) => /storyboard/i.test(a.filename) && /\.json$/i.test(a.filename));
    if (sb && !storyboardFile.length && mode === "storyboard") setStoryboardFile([sb]);
  }, [refs, storyboardFile.length, mode]);

  const effectiveRating = rating || settings.data?.settings.production.contentRating || "general";

  const params = useMemo(() => {
    const p: Record<string, unknown> = {
      mode,
      storyline,
      genre,
      durationSeconds: duration,
      characterIds,
      languages: [language],
      subtitleLanguages: [...new Set([language, ...subtitleLanguages])],
      burnInSubtitles: burnInCaptions,
      contentRating: effectiveRating,
      quality,
      fps,
      referenceAssetIds: refs.map((r) => r.id),
    };
    if (budget !== "") p["budgetUsd"] = budget;
    if (maxRetries !== "") p["maxRetriesPerShot"] = maxRetries;
    if (audioMode) p["audioMode"] = audioMode;
    if (videoModel) p["videoModel"] = videoModel;
    if (mode === "storyboard" && storyboardFile[0]) p["storyboardAssetId"] = storyboardFile[0].id;
    return p;
  }, [
    mode,
    storyline,
    genre,
    duration,
    characterIds,
    language,
    subtitleLanguages,
    burnInCaptions,
    effectiveRating,
    quality,
    fps,
    refs,
    budget,
    maxRetries,
    audioMode,
    videoModel,
    storyboardFile,
  ]);

  const debounced = useDebounced(params, 400);
  const estimate = useQuery({
    queryKey: ["estimate", debounced],
    queryFn: () => api.post<CostEstimate>("/api/estimate", debounced),
    placeholderData: (prev) => prev,
  });

  const create = useMutation({
    mutationFn: () => api.post<{ id: string }>("/api/movies", params),
    onSuccess: ({ id }) => {
      toast.success("Production started — it keeps running if you close this tab");
      void navigate({ to: "/movies/$id", params: { id } });
    },
    onError: (e) =>
      toast.error(
        e instanceof ApiError && e.issues
          ? `${e.message}: ${e.issues.join("; ")}`
          : (e as Error).message,
      ),
  });

  const status = settings.data?.status;
  const blocked =
    mode === "storyboard" && !storyboardFile.length
      ? "Upload a screenplay or storyboard file to execute"
      : mode === "story" && storyline.trim().length < 12
        ? "Describe the storyline (or switch to Automatic episode)"
        : null;

  return (
    <div className="pb-24">
      <PageHeader
        title="New movie"
        subtitle="Give the studio your references and press Generate. Writing, casting, storyboarding, rendering, quality control, sound and editing run on their own."
      />
      <div className="grid gap-8 px-6 md:px-10 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-8">
          <Section n={1} title="References">
            <Dropzone assets={refs} onChange={setRefs} />
            <p className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              Videos are split into shots, frames and audio; documents become production guidelines.
              Characters, locations and style are added to the permanent library and reused in every
              future episode.
            </p>
          </Section>

          <Section n={2} title="Story">
            <div className="grid gap-2 sm:grid-cols-3">
              {MODES.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => {
                    setMode(m.key);
                    setModeTouched(true);
                  }}
                  className={cn(
                    "rounded-xl border p-3.5 text-left transition",
                    mode === m.key
                      ? "border-primary/50 bg-primary/10 glow-gold"
                      : "border-border bg-card/40 hover:bg-card",
                  )}
                >
                  <m.icon
                    className={cn(
                      "mb-2 h-4 w-4",
                      mode === m.key ? "text-primary" : "text-muted-foreground",
                    )}
                  />
                  <div className="text-sm font-medium">{m.label}</div>
                  <div className="mt-0.5 text-xs text-muted-foreground">{m.text}</div>
                </button>
              ))}
            </div>
            {mode === "storyboard" ? (
              <div className="mt-4">
                <Dropzone
                  assets={storyboardFile}
                  onChange={setStoryboardFile}
                  role="storyboard"
                  multiple={false}
                  compact
                  accept=".json,.md,.markdown,.txt,.fountain"
                  title="Drop a screenplay or storyboard"
                  hint="JSON storyboard, Markdown or plain-text screenplay. Generation-API payloads inside it are ignored; only the creative content is used."
                />
              </div>
            ) : (
              <textarea
                value={storyline}
                onChange={(e) => setStoryline(e.target.value)}
                rows={4}
                placeholder="Optional. e.g. On their anniversary, Elena plans a surprise dessert — but a mix-up with the hotel's pastry chef convinces Marco she is hiding a secret admirer…  Leave empty and the studio writes an original episode."
                className="mt-4 w-full resize-y rounded-xl border border-input bg-card/50 px-4 py-3 text-sm outline-none placeholder:text-muted-foreground/70 focus:border-primary/50 focus:ring-2 focus:ring-ring/30"
                data-testid="storyline"
              />
            )}
          </Section>

          <Section n={3} title="Format">
            <div className="grid gap-6 md:grid-cols-2">
              <Field label="Genre">
                <div className="flex flex-wrap gap-1.5">
                  {GENRES.map((g) => (
                    <Chip key={g} active={genre === g} onClick={() => setGenre(g)}>
                      {g}
                    </Chip>
                  ))}
                </div>
              </Field>
              <Field label="Content rating">
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      ["general", "General"],
                      ["pg13", "PG-13"],
                    ] as const
                  ).map(([v, label]) => (
                    <Chip key={v} active={effectiveRating === v} onClick={() => setRating(v)}>
                      {label}
                    </Chip>
                  ))}
                </div>
                <p className="mt-2 text-[11px] text-muted-foreground">
                  {effectiveRating === "pg13"
                    ? "Swimwear, lingerie-style and fitness outfits, cleavage, flirting and kissing. Adults only, no nudity or sexual content. Provider safety checks stay on."
                    : "Everyday wardrobe and light romance, suitable for everyone."}
                </p>
              </Field>
              <Field
                label={`Duration · ${duration >= 60 ? `${Math.floor(duration / 60)}m ${duration % 60 ? `${duration % 60}s` : ""}` : `${duration}s`}`}
              >
                <div className="flex flex-wrap gap-1.5">
                  {DURATIONS.map((d) => (
                    <Chip key={d} active={duration === d} onClick={() => setDuration(d)}>
                      {d >= 60 ? `${d / 60} min` : `${d}s`}
                    </Chip>
                  ))}
                </div>
                <input
                  type="range"
                  min={10}
                  max={600}
                  step={5}
                  value={duration}
                  onChange={(e) => setDuration(Number(e.target.value))}
                  className="mt-3 w-full accent-[var(--primary)]"
                  aria-label="Duration in seconds"
                />
              </Field>
              <Field label="Spoken language">
                <div className="flex flex-wrap gap-1.5">
                  {LANGUAGES.map((l) => (
                    <Chip
                      key={l.code}
                      active={language === l.code}
                      onClick={() => setLanguage(l.code)}
                    >
                      {l.label}
                    </Chip>
                  ))}
                </div>
              </Field>
              <Field label="Captions">
                <div className="flex flex-wrap gap-1.5">
                  {LANGUAGES.map((l) => (
                    <Chip
                      key={l.code}
                      active={subtitleLanguages.includes(l.code) || l.code === language}
                      onClick={() =>
                        setSubtitleLanguages((s) =>
                          s.includes(l.code) ? s.filter((x) => x !== l.code) : [...s, l.code],
                        )
                      }
                    >
                      {l.label}
                    </Chip>
                  ))}
                </div>
                <div className="mt-3">
                  <Toggle
                    label="Burn captions into the video"
                    value={burnInCaptions}
                    onChange={setBurnInCaptions}
                    hint="Off: captions come as separate files and stay hidden until switched on. You can change this later."
                  />
                </div>
              </Field>
              <Field label="Quality">
                <div className="grid grid-cols-3 gap-1.5">
                  {(Object.keys(QUALITY_PRESETS) as Quality[]).map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => setQuality(q)}
                      className={cn(
                        "rounded-lg border px-3 py-2 text-left transition",
                        quality === q
                          ? "border-primary/50 bg-primary/10"
                          : "border-border bg-card/40 hover:bg-card",
                      )}
                    >
                      <div className="text-sm font-medium">{QUALITY_PRESETS[q].label}</div>
                      <div className="text-[10px] text-muted-foreground">
                        {QUALITY_PRESETS[q].resolution}
                      </div>
                    </button>
                  ))}
                </div>
                <div className="mt-1.5 text-[11px] text-muted-foreground">
                  {QUALITY_PRESETS[quality].description}
                </div>
              </Field>
              <Field label="Cast">
                {characters.data?.characters.length ? (
                  <div className="flex flex-wrap gap-2">
                    {characters.data.characters.map((c) => {
                      const on = characterIds.includes(c.id);
                      const img = c.refUrls["front"] ?? Object.values(c.refUrls).find(Boolean);
                      return (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() =>
                            setCharacterIds((s) =>
                              on ? s.filter((x) => x !== c.id) : [...s, c.id],
                            )
                          }
                          className={cn(
                            "flex items-center gap-2 rounded-full border py-1 pl-1 pr-3 text-xs transition",
                            on
                              ? "border-primary/50 bg-primary/10"
                              : "border-border bg-card/40 hover:bg-card",
                          )}
                        >
                          {img ? (
                            <img src={img} alt="" className="h-6 w-6 rounded-full object-cover" />
                          ) : (
                            <span className="h-6 w-6 rounded-full bg-muted" />
                          )}
                          {c.name}
                          {on && <Check className="h-3 w-3 text-primary" />}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="text-xs text-muted-foreground">
                    Characters are created automatically from your references. Approved characters
                    appear here for reuse.
                  </div>
                )}
              </Field>
            </div>

            <button
              type="button"
              onClick={() => setAdvanced((a) => !a)}
              className="mt-6 flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              <ChevronDown className={cn("h-3.5 w-3.5 transition", advanced && "rotate-180")} />{" "}
              Advanced options
            </button>
            {advanced && (
              <div className="mt-4 grid gap-4 rounded-xl border border-border bg-card/30 p-4 sm:grid-cols-2 lg:grid-cols-3">
                <Field label="Maximum budget (USD)">
                  <input
                    type="number"
                    min={1}
                    step={1}
                    value={budget}
                    placeholder={String(settings.data?.settings.production.defaultBudgetUsd ?? 60)}
                    onChange={(e) => setBudget(e.target.value === "" ? "" : Number(e.target.value))}
                    className="input"
                    data-testid="budget"
                  />
                </Field>
                <Field label="Max retries per shot">
                  <input
                    type="number"
                    min={0}
                    max={6}
                    value={maxRetries}
                    placeholder={String(settings.data?.settings.production.maxRetriesPerShot ?? 2)}
                    onChange={(e) =>
                      setMaxRetries(e.target.value === "" ? "" : Number(e.target.value))
                    }
                    className="input"
                  />
                </Field>
                <Field label="Frame rate">
                  <div className="flex gap-1.5">
                    {([24, 30] as const).map((f) => (
                      <Chip key={f} active={fps === f} onClick={() => setFps(f)}>
                        {f} fps
                      </Chip>
                    ))}
                  </div>
                </Field>
                <Field label="Dialogue audio">
                  <select
                    value={audioMode}
                    onChange={(e) => setAudioMode(e.target.value as typeof audioMode)}
                    className="input"
                  >
                    <option value="">
                      Studio default ({settings.data?.settings.production.audioMode ?? "voice_refs"}
                      )
                    </option>
                    <option value="native">Native Seedance audio</option>
                    <option value="voice_refs">Seedance + character voice references</option>
                    <option value="tts_lipsync">TTS voices + lip-sync</option>
                  </select>
                </Field>
                <Field label="Video model">
                  <input
                    value={videoModel}
                    onChange={(e) => setVideoModel(e.target.value)}
                    placeholder={settings.data?.settings.models.video ?? "bytedance/seedance-2.5"}
                    className="input"
                  />
                </Field>
              </div>
            )}
          </Section>
        </div>

        <aside className="xl:sticky xl:top-6 xl:self-start">
          <div className="rounded-2xl border border-border bg-card/60 p-5 backdrop-blur">
            <div className="text-xs uppercase tracking-[0.18em] text-muted-foreground">
              Estimated cost
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <div className="font-display text-5xl font-semibold" data-testid="estimate-total">
                {estimate.data ? usd(estimate.data.total) : "—"}
              </div>
              {estimate.isFetching && (
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              )}
            </div>
            {estimate.data && (
              <>
                <div
                  className={cn(
                    "mt-1 text-xs",
                    estimate.data.withinBudget ? "text-muted-foreground" : "text-destructive",
                  )}
                >
                  {estimate.data.withinBudget
                    ? `within the ${usd(estimate.data.budgetUsd)} budget`
                    : `exceeds the ${usd(estimate.data.budgetUsd)} budget — raise it in Advanced options`}
                </div>
                <div className="mt-4 space-y-2 border-t border-border pt-4">
                  {estimate.data.lines.map((l) => (
                    <div
                      key={l.label}
                      className="flex justify-between gap-3 text-xs"
                      title={l.detail}
                    >
                      <span className="text-muted-foreground">{l.label}</span>
                      <span className="tabular-nums">{usd(l.usd)}</span>
                    </div>
                  ))}
                </div>
                <div className="mt-4 text-[11px] leading-relaxed text-muted-foreground">
                  ~{estimate.data.shots} shots · {estimate.data.resolution} ·{" "}
                  {Math.round(estimate.data.videoSeconds)}s rendered. Estimates use published
                  Replicate prices; confirmed costs are tracked per prediction. Spending never
                  exceeds your budget — production pauses first.
                </div>
              </>
            )}
            {estimate.isError && (
              <div className="mt-2 text-xs text-destructive">
                {(estimate.error as Error).message}
              </div>
            )}
            <button
              type="button"
              disabled={
                create.isPending ||
                !!blocked ||
                (estimate.data ? !estimate.data.withinBudget : false)
              }
              onClick={() => create.mutate()}
              className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 py-3.5 text-base font-semibold text-primary-foreground shadow-lg shadow-primary/20 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
              data-testid="generate"
            >
              {create.isPending ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <Sparkles className="h-5 w-5" />
              )}
              Generate movie
            </button>
            {blocked && (
              <div className="mt-2 text-center text-xs text-muted-foreground">{blocked}</div>
            )}
            {status && status.workersOnline === 0 && (
              <div className="mt-3 rounded-lg bg-warning/10 px-3 py-2 text-xs text-warning">
                No worker is running. Start one with <code>npm run worker</code>; queued productions
                start automatically.
              </div>
            )}
            {status?.providerMode === "mock" && (
              <div className="mt-3 rounded-lg bg-muted px-3 py-2 text-[11px] text-muted-foreground">
                Mock provider: the pipeline runs end to end with synthetic media and no Replicate
                credits. Set REPLICATE_API_TOKEN on the server for real renders.
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

function Section({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section>
      <div className="mb-3 flex items-center gap-3">
        <span className="grid h-6 w-6 place-items-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
          {n}
        </span>
        <h2 className="font-display text-2xl font-semibold">{title}</h2>
      </div>
      {children}
    </section>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div role="group" aria-label={label} className="block">
      <div className="mb-2 text-xs font-medium text-muted-foreground">{label}</div>
      {children}
    </div>
  );
}

export function Chip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "rounded-full border px-3 py-1 text-xs capitalize transition",
        active
          ? "border-primary/50 bg-primary/15 text-foreground"
          : "border-border bg-card/40 text-muted-foreground hover:bg-card hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}
