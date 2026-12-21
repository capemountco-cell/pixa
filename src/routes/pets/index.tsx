import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ImagePlus, Loader2, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { StepHeader } from "@/components/studio/PetFlow";
import { api, uploadFiles, usd, type Asset, type CostEstimate } from "@/lib/api";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/pets/")({
  head: () => ({
    meta: [
      { title: "Make a movie starring your pets — Pixa" },
      {
        name: "description",
        content:
          "Upload photos of your pets, tell us who they are and what happens, and get a short movie where they talk.",
      },
      { property: "og:title", content: "Make a movie starring your pets — Pixa" },
      {
        property: "og:description",
        content: "Upload photos of your pets and get a short movie where they talk.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: NewPetMovie,
});

interface PetDraft {
  key: number;
  name: string;
  sex: "male" | "female";
  looks: string;
  personality: string;
  photos: Asset[];
}

const LENGTHS = [
  { label: "15 sec", seconds: 15 },
  { label: "1 min", seconds: 60 },
  { label: "2 min", seconds: 120 },
] as const;

const FEELS = [
  { label: "Heist comedy", genre: "heist caper" },
  { label: "Adventure", genre: "family adventure" },
  { label: "Sweet", genre: "heartwarming comedy" },
  { label: "Spooky-cute", genre: "spooky-cute mystery" },
  { label: "Action", genre: "action comedy" },
] as const;

const MAX_PETS = 6;
const MAX_PHOTOS = 8;

let nextKey = 1;
const blankPet = (): PetDraft => ({
  key: nextKey++,
  name: "",
  sex: "female",
  looks: "",
  personality: "",
  photos: [],
});

function petProblem(p: PetDraft, i: number): string | null {
  const who = p.name.trim() || `Pet ${i + 1}`;
  if (!p.photos.length) return `Add at least one photo of ${who}`;
  if (!p.name.trim()) return `Give pet ${i + 1} a name`;
  if (p.looks.trim().length < 3) return `Describe what ${who} looks like`;
  return null;
}

function NewPetMovie() {
  const navigate = useNavigate();
  const [step, setStep] = useState<1 | 2>(1);
  const [pets, setPets] = useState<PetDraft[]>(() => [blankPet()]);
  const [concept, setConcept] = useState("");
  const [seconds, setSeconds] = useState<number>(60);
  const [genre, setGenre] = useState<string>(FEELS[0].genre);
  const [peopleAsLimbsOnly, setPeopleAsLimbsOnly] = useState(true);
  const [petsTalk, setPetsTalk] = useState(true);
  const [music, setMusic] = useState(true);

  const update = (key: number, patch: Partial<PetDraft>) =>
    setPets((ps) => ps.map((p) => (p.key === key ? { ...p, ...patch } : p)));

  const castProblem = useMemo(() => pets.map(petProblem).find(Boolean) ?? null, [pets]);

  const baseParams = {
    mode: "story" as const,
    storyline: concept.trim(),
    genre,
    durationSeconds: seconds,
    languages: ["en"],
    subtitleLanguages: ["en"],
    quality: "standard" as const,
    contentRating: "general" as const,
    previewBeforeRender: true,
    peopleAsLimbsOnly,
    petsTalk,
    music,
  };

  const est = useQuery({
    queryKey: ["pet-estimate", seconds, music, petsTalk],
    queryFn: () => api.post<CostEstimate>("/api/estimate", baseParams),
    enabled: step === 2,
    staleTime: 60_000,
  });

  const create = useMutation({
    mutationFn: () =>
      api.post<{ id: string }>("/api/movies", {
        ...baseParams,
        concept: concept.trim(),
        // The estimate plus room for a redrawn shot or two; never less than the estimate.
        budgetUsd: Math.max(10, Math.ceil((est.data?.total ?? 20) * 1.25)),
        cast: pets.map((p) => ({
          name: p.name.trim(),
          sex: p.sex,
          looks: p.looks.trim(),
          personality: p.personality.trim(),
          photoAssetIds: p.photos.map((a) => a.id),
        })),
      }),
    onSuccess: ({ id }) => void navigate({ to: "/pets/$id", params: { id } }),
    onError: (e) => toast.error((e as Error).message),
  });

  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [step]);

  return (
    <div className="mx-auto w-full max-w-md px-4 pb-28 pt-4">
      <StepHeader
        step={step}
        name={step === 1 ? "Your pets" : "The story"}
        onBack={step === 2 ? () => setStep(1) : () => void navigate({ to: "/" })}
      />

      {step === 1 ? (
        <section className="space-y-4">
          <div>
            <h1 className="font-display text-3xl font-bold leading-tight">Who's starring?</h1>
            <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
              Add 3–6 clear photos of each pet: from the front, from the side, and their face up
              close. More angles make them look more like themselves.
            </p>
          </div>
          {pets.map((p, i) => (
            <PetCard
              key={p.key}
              pet={p}
              index={i}
              canRemove={pets.length > 1}
              onChange={(patch) => update(p.key, patch)}
              onRemove={() => setPets((ps) => ps.filter((x) => x.key !== p.key))}
            />
          ))}
          {pets.length < MAX_PETS && (
            <button
              type="button"
              onClick={() => setPets((ps) => [...ps, blankPet()])}
              className="flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl border border-dashed border-border text-sm font-semibold hover:border-primary/50"
            >
              <Plus className="h-4 w-4" /> Add another pet
            </button>
          )}
        </section>
      ) : (
        <section className="space-y-5">
          <h1 className="font-display text-3xl font-bold leading-tight">What's the story?</h1>
          <label className="block space-y-1.5">
            <span className="text-sm text-muted-foreground">The idea, in your own words</span>
            <textarea
              value={concept}
              onChange={(e) => setConcept(e.target.value)}
              rows={4}
              maxLength={2000}
              placeholder="e.g. While the family throws a party, the cats plan a secret mission to steal the food off the table without getting caught."
              className="w-full resize-none rounded-xl border border-input bg-background px-3 py-2.5 text-[15px] leading-relaxed outline-none focus:ring-2 focus:ring-primary"
            />
          </label>
          <Chips
            label="Length"
            options={LENGTHS.map((l) => ({ label: l.label, value: l.seconds }))}
            value={seconds}
            onChange={setSeconds}
            stretch
          />
          <Chips
            label="Feel"
            options={FEELS.map((f) => ({ label: f.label, value: f.genre }))}
            value={genre}
            onChange={setGenre}
          />
          <div className="divide-y divide-border rounded-2xl bg-card px-4">
            <Rule
              label="People as legs and hands only"
              sub="Seen from pet height; no human faces"
              on={peopleAsLimbsOnly}
              set={setPeopleAsLimbsOnly}
            />
            <Rule
              label="Pets talk, with lip-sync"
              sub="A different voice for each pet"
              on={petsTalk}
              set={setPetsTalk}
            />
            <Rule label="Music score" sub="Ducks under the dialogue" on={music} set={setMusic} />
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Always on: animals are treated kindly, eyes look natural (never glowing), and the camera
            stays at pet height.
          </p>
          <div className="flex items-baseline justify-between">
            <span className="text-sm text-muted-foreground">Estimated cost</span>
            <span className="font-display text-2xl font-bold">
              {est.isLoading ? "…" : est.data ? `about ${usd(est.data.total)}` : "—"}
            </span>
          </div>
          <p className="-mt-3 text-xs leading-relaxed text-muted-foreground">
            Nothing is spent on video until you approve each pet's look and the storyboard.
          </p>
        </section>
      )}

      <div className="fixed inset-x-0 bottom-0 border-t border-border bg-background/95 px-4 py-3 backdrop-blur">
        <div className="mx-auto max-w-md">
          {step === 1 ? (
            <button
              type="button"
              onClick={() => (castProblem ? toast.error(castProblem) : setStep(2))}
              className={cn(
                "min-h-14 w-full rounded-2xl bg-primary text-base font-bold text-primary-foreground",
                castProblem && "opacity-60",
              )}
            >
              Next: the story
            </button>
          ) : (
            <button
              type="button"
              disabled={create.isPending}
              onClick={() =>
                concept.trim().length < 10
                  ? toast.error("Describe the story in a sentence or two")
                  : create.mutate()
              }
              className="flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl bg-primary text-base font-bold text-primary-foreground disabled:opacity-60"
            >
              {create.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              Draw my pets
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function PetCard({
  pet,
  index,
  canRemove,
  onChange,
  onRemove,
}: {
  pet: PetDraft;
  index: number;
  canRemove: boolean;
  onChange: (patch: Partial<PetDraft>) => void;
  onRemove: () => void;
}) {
  const [progress, setProgress] = useState<number | null>(null);
  const add = async (files: File[]) => {
    const room = MAX_PHOTOS - pet.photos.length;
    const images = files.filter((f) => f.type.startsWith("image/")).slice(0, room);
    if (!images.length) {
      if (files.length)
        toast.error(room ? "Choose photos (JPG, PNG or HEIC)" : "8 photos is the most");
      return;
    }
    setProgress(0);
    try {
      const up = await uploadFiles(images, "reference", setProgress);
      onChange({
        photos: [...pet.photos, ...up.filter((u) => !pet.photos.some((p) => p.id === u.id))],
      });
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setProgress(null);
    }
  };
  const id = `pet-${pet.key}`;
  return (
    <div className="space-y-3 rounded-2xl bg-card p-4">
      <div className="flex flex-wrap gap-2">
        {pet.photos.map((a) => (
          <div key={a.id} className="relative h-16 w-16 overflow-hidden rounded-xl bg-muted">
            <img src={a.url} alt="" className="h-full w-full object-cover" />
            <button
              type="button"
              aria-label="Remove photo"
              onClick={() => onChange({ photos: pet.photos.filter((p) => p.id !== a.id) })}
              className="absolute right-0.5 top-0.5 grid h-6 w-6 place-items-center rounded-full bg-background/80"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
        {pet.photos.length < MAX_PHOTOS && (
          <label className="grid h-16 w-16 cursor-pointer place-items-center rounded-xl border border-dashed border-border text-primary hover:border-primary/60">
            {progress !== null ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : (
              <ImagePlus className="h-5 w-5" />
            )}
            <span className="sr-only">Add photos of {pet.name || `pet ${index + 1}`}</span>
            <input
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={(e) => {
                void add([...(e.target.files ?? [])]);
                e.target.value = "";
              }}
            />
          </label>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        <Field id={`${id}-name`} label="Name">
          <input
            id={`${id}-name`}
            value={pet.name}
            maxLength={40}
            onChange={(e) => onChange({ name: e.target.value })}
            className="pet-input"
          />
        </Field>
        <Field id={`${id}-sex`} label="Boy or girl">
          <select
            id={`${id}-sex`}
            value={pet.sex}
            onChange={(e) => onChange({ sex: e.target.value as PetDraft["sex"] })}
            className="pet-input"
          >
            <option value="male">Boy</option>
            <option value="female">Girl</option>
          </select>
        </Field>
      </div>
      <Field id={`${id}-looks`} label="Looks: animal, breed, coat, eye colour, markings">
        <input
          id={`${id}-looks`}
          value={pet.looks}
          maxLength={600}
          placeholder="e.g. Grey British Shorthair cat, copper eyes"
          onChange={(e) => onChange({ looks: e.target.value })}
          className="pet-input"
        />
      </Field>
      <Field id={`${id}-vibe`} label="Personality and habits">
        <input
          id={`${id}-vibe`}
          value={pet.personality}
          maxLength={600}
          placeholder="e.g. Fast genius leader, chirps like a bird"
          onChange={(e) => onChange({ personality: e.target.value })}
          className="pet-input"
        />
      </Field>
      {canRemove && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={onRemove}
            className="inline-flex min-h-11 items-center gap-1.5 px-2 text-sm text-muted-foreground hover:text-foreground"
          >
            <Trash2 className="h-4 w-4" /> Remove
          </button>
        </div>
      )}
    </div>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </label>
      {children}
    </div>
  );
}

function Chips<T extends string | number>({
  label,
  options,
  value,
  onChange,
  stretch,
}: {
  label: string;
  options: { label: string; value: T }[];
  value: T;
  onChange: (v: T) => void;
  stretch?: boolean;
}) {
  return (
    <div className="space-y-2" role="radiogroup" aria-label={label}>
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className={cn("flex gap-2", !stretch && "flex-wrap")}>
        {options.map((o) => (
          <button
            key={String(o.value)}
            type="button"
            role="radio"
            aria-checked={o.value === value}
            onClick={() => onChange(o.value)}
            className={cn(
              "min-h-11 rounded-full px-4 text-sm font-semibold transition",
              stretch && "flex-1",
              o.value === value
                ? "bg-foreground text-background"
                : "border border-border text-foreground hover:border-primary/50",
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function Rule({
  label,
  sub,
  on,
  set,
}: {
  label: string;
  sub: string;
  on: boolean;
  set: (v: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => set(!on)}
      className="flex min-h-14 w-full items-center gap-3 py-2 text-left"
    >
      <span className="flex-1">
        <span className="block text-sm font-semibold">{label}</span>
        <span className="block text-xs text-muted-foreground">{sub}</span>
      </span>
      <span
        className={cn(
          "flex h-6 w-11 items-center rounded-full p-0.5 transition",
          on ? "justify-end bg-primary" : "justify-start bg-muted",
        )}
      >
        <span className="h-5 w-5 rounded-full bg-background" />
      </span>
    </button>
  );
}
