import { z } from "zod";

/** Studio-wide settings, editable in Settings. Safe to send to the browser (no secrets). */
export const StudioSettingsSchema = z.object({
  models: z.object({
    video: z.string().default("bytedance/seedance-2.5"),
    videoDraft: z.string().default("bytedance/seedance-2.5"),
    planner: z.string().default("google/gemini-3-pro"),
    vision: z.string().default("google/gemini-3-pro"),
    image: z.string().default("bytedance/seedream-4.5"),
    transcription: z.string().default("openai/whisper"),
    /** "elevenlabs/<model_id>" uses ElevenLabs (needs ELEVENLABS_API_KEY); otherwise a Replicate model. */
    tts: z.string().default("elevenlabs/eleven_multilingual_v2"),
    /** "elevenlabs/music_v1" uses ElevenLabs (needs ELEVENLABS_API_KEY); otherwise a Replicate model. */
    music: z.string().default("elevenlabs/music_v1"),
    sfx: z.string().default("stability-ai/stable-audio-2.5"),
  }),
  production: z.object({
    defaultBudgetUsd: z.number().positive().default(60),
    maxRetriesPerShot: z.number().int().min(0).max(6).default(2),
    renderConcurrency: z.number().int().min(1).max(16).default(3),
    qcPassScore: z.number().min(0).max(10).default(6.5),
    expectedRetryRate: z.number().min(0).max(2).default(0.35),
    fps: z.union([z.literal(24), z.literal(30)]).default(24),
    exportWidth: z.number().int().default(1080),
    exportHeight: z.number().int().default(1920),
    colorGrade: z.enum(["none", "warm_golden", "soft_film", "teal_orange"]).default("warm_golden"),
    burnInSubtitles: z.boolean().default(false),
    contentRating: z.enum(["general", "pg13"]).default("general"),
    /** Stop after the storyboard with one preview frame per shot, and render only after approval. */
    previewBeforeRender: z.boolean().default(true),
    /** Give the video model the approved preview frame as a composition reference. */
    renderFromPreview: z.boolean().default(true),
    /**
     * Put caption tracks inside the MP4. Off by default: MP4 always flags the first text
     * track as enabled, and some players then show it automatically. SRT/VTT files are
     * always produced alongside the video.
     */
    embedSubtitleTracks: z.boolean().default(false),
    /** native: Seedance dialogue; voice_refs: Seedance + per-character reference audio; tts_lipsync: TTS lines driven into Seedance lip-sync */
    audioMode: z.enum(["native", "voice_refs", "tts_lipsync"]).default("tts_lipsync"),
    addScore: z.boolean().default(true),
    addPostSfx: z.boolean().default(true),
    chainLastFrame: z.boolean().default(true),
    generateMissingReferences: z.boolean().default(true),
    musicDuckDb: z.number().default(-14),
    targetLufs: z.number().default(-14),
  }),
  pricingOverrides: z.record(z.string(), z.unknown()).default({}),
});
export type StudioSettings = z.infer<typeof StudioSettingsSchema>;

export function defaultSettings(): StudioSettings {
  return StudioSettingsSchema.parse({ models: {}, production: {} });
}

export const GENRES = [
  "romantic comedy",
  "luxury lifestyle",
  "relationship drama",
  "mystery",
  "satire",
  "farce",
  "heist caper",
  "holiday special",
] as const;

export const LANGUAGES: { code: string; label: string }[] = [
  { code: "en", label: "English" },
  { code: "it", label: "Italian" },
  { code: "es", label: "Spanish" },
  { code: "fr", label: "French" },
  { code: "de", label: "German" },
  { code: "pt", label: "Portuguese" },
  { code: "ja", label: "Japanese" },
];

export const QUALITY_PRESETS = {
  draft: { label: "Draft", resolution: "480p", description: "Fast, cheap preview renders" },
  standard: {
    label: "Standard",
    resolution: "720p",
    description: "Upscaled to 1080×1920 on export",
  },
  premium: {
    label: "Premium",
    resolution: "4k",
    description: "Native 4K renders, downscaled to 1080×1920",
  },
} as const;
export type Quality = keyof typeof QUALITY_PRESETS;

/** One pet starring in a pet movie: their photos and the owner's description. */
export const PetSchema = z.object({
  name: z.string().trim().min(1).max(40),
  sex: z.enum(["male", "female"]),
  /** Breed, coat, eye colour, markings. */
  looks: z.string().trim().min(3).max(600),
  personality: z.string().trim().max(600).default(""),
  photoAssetIds: z.array(z.string().uuid()).min(1).max(8),
});
export type Pet = z.infer<typeof PetSchema>;

export const MovieParamsSchema = z.object({
  mode: z.enum(["automatic", "story", "storyboard"]),
  storyline: z.string().max(12000).default(""),
  /** Pet movie: the owner's idea in their own words (the storyline holds the full brief). */
  concept: z.string().max(2000).optional(),
  genre: z.string().default("romantic comedy"),
  durationSeconds: z.number().int().min(10).max(600).default(150),
  characterIds: z.array(z.string()).default([]),
  languages: z.array(z.string()).min(1).default(["en"]),
  subtitleLanguages: z.array(z.string()).default(["en"]),
  /** Burn captions into the picture. Off unless chosen; soft tracks are always optional. */
  burnInSubtitles: z.boolean().optional(),
  contentRating: z.enum(["general", "pg13"]).optional(),
  previewBeforeRender: z.boolean().optional(),
  quality: z.enum(["draft", "standard", "premium"]).default("standard"),
  budgetUsd: z.number().positive().optional(),
  maxRetriesPerShot: z.number().int().min(0).max(6).optional(),
  fps: z.union([z.literal(24), z.literal(30)]).optional(),
  referenceAssetIds: z.array(z.string()).default([]),
  storyboardAssetId: z.string().optional(),
  videoModel: z.string().optional(),
  audioMode: z.enum(["native", "voice_refs", "tts_lipsync"]).optional(),
  /** Pet movie: the animals starring, each from their own photos. */
  cast: z.array(PetSchema).max(6).optional(),
  /** Pet movie: people appear only as legs, feet and hands, never faces. */
  peopleAsLimbsOnly: z.boolean().optional(),
  /** Pet movie: the pets talk (voices and lip-sync); off means no dialogue. */
  petsTalk: z.boolean().optional(),
  /** Add a music score. Unset follows Settings. */
  music: z.boolean().optional(),
  /** Pet movie: the owner approved every pet's character sheet. */
  castApproved: z.boolean().optional(),
});
export type MovieParams = z.infer<typeof MovieParamsSchema>;

export const STAGES = [
  { key: "analyzing", label: "Analyzing references" },
  { key: "writing", label: "Writing screenplay" },
  { key: "storyboarding", label: "Creating storyboard" },
  { key: "characters", label: "Preparing character assets" },
  { key: "locations", label: "Preparing locations" },
  { key: "previewing", label: "Preview for approval" },
  { key: "rendering", label: "Rendering scenes" },
  { key: "reviewing", label: "Reviewing quality" },
  { key: "regenerating", label: "Regenerating failed scenes" },
  { key: "audio", label: "Processing audio" },
  { key: "editing", label: "Final editing" },
  { key: "exporting", label: "Exporting movie" },
] as const;
export type StageKey = (typeof STAGES)[number]["key"];
