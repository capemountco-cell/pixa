import { z } from "zod";

/**
 * Structured data contracts between production stages. Every LLM response is
 * validated against these before it is persisted or acted upon.
 */

export const CODE_RE = /^[A-Z][A-Z0-9_]{1,47}$/;
const code = z.string().regex(CODE_RE, "Use an UPPER_SNAKE_CASE id such as CHAR_ELENA");

// ---------------------------------------------------------------------------
// Production bible (output of reference analysis)
// ---------------------------------------------------------------------------

export const WardrobeSchema = z.object({
  id: code,
  name: z.string().min(1),
  description: z.string().min(1),
});

export const VoiceProfileSchema = z.object({
  description: z.string().min(1),
  gender: z.string().default("unspecified"),
  age: z.string().default("adult"),
  accent: z.string().default("neutral"),
  pitch: z.string().default("medium"),
  pace: z.string().default("natural"),
  /** Optional provider voice id (e.g. a MiniMax system voice) chosen by the casting director. */
  tts_voice_id: z.string().optional(),
  /** ElevenLabs voice for this character (designed and saved, or picked from the library). */
  elevenlabs_voice_id: z.string().optional(),
});

export const CharacterProfileSchema = z.object({
  code,
  name: z.string().min(1),
  role: z.string().min(1),
  /** "human", or what the character really is: "domestic cat (British Shorthair)", "golden retriever"… */
  species: z.string().default("human"),
  age_range: z.string().default("adult"),
  facial_identity: z.string().min(10),
  body_proportions: z.string().min(5),
  skin_tone: z.string().default(""),
  hair: z.object({ style: z.string(), color: z.string() }),
  eyes: z.string().default(""),
  signature_accessories: z.array(z.string()).default([]),
  personality: z.string().min(5),
  mannerisms: z.string().default(""),
  voice: VoiceProfileSchema,
  wardrobe: z.array(WardrobeSchema).min(1),
  expression_notes: z.string().default(""),
  /** Indices into the image list given to the analyst. */
  source_image_indices: z.array(z.number().int().min(0)).default([]),
});
export type CharacterProfile = z.infer<typeof CharacterProfileSchema>;

export function isHumanCharacter(p: { species?: string | undefined }): boolean {
  return !p.species || /^(human|person|man|woman|people)\b/i.test(p.species.trim());
}

export const SetElementProfileSchema = z.object({
  code,
  name: z.string().min(1),
  kind: z.enum(["location", "prop", "furniture", "accessory"]),
  description: z.string().min(5),
  architecture: z.string().default(""),
  materials: z.string().default(""),
  lighting: z.string().default(""),
  palette: z.array(z.string()).default([]),
  source_image_indices: z.array(z.number().int().min(0)).default([]),
});
export type SetElementProfile = z.infer<typeof SetElementProfileSchema>;

export const StyleBibleSchema = z.object({
  visual_style: z.string().min(5),
  animation_style: z.string().min(5),
  rendering_and_materials: z.string().default(""),
  color_palette: z.array(z.string()).default([]),
  lighting: z.string().default(""),
  camera_language: z.string().default(""),
  lens_and_depth_of_field: z.string().default(""),
  editing_pace: z.object({
    average_shot_seconds: z.number().positive(),
    cuts_per_minute: z.number().nonnegative(),
    notes: z.string().default(""),
  }),
  transitions: z.array(z.string()).default([]),
  expressions_and_acting: z.string().default(""),
  dialogue_style: z.string().default(""),
  humor_and_tone: z.string().default(""),
  sound_design: z.string().default(""),
  music_style: z.string().default(""),
  story_structure_patterns: z.array(z.string()).default([]),
  genres: z.array(z.string()).default([]),
  content_guidelines: z.string().default(""),
});
export type StyleBible = z.infer<typeof StyleBibleSchema>;

export const ProductionBibleSchema = z.object({
  universe_name: z.string().min(1),
  style: StyleBibleSchema,
  characters: z.array(CharacterProfileSchema),
  set_elements: z.array(SetElementProfileSchema),
  reference_summary: z.string().default(""),
  transcript_summary: z.string().default(""),
});
export type ProductionBible = z.infer<typeof ProductionBibleSchema>;

// ---------------------------------------------------------------------------
// Screenplay
// ---------------------------------------------------------------------------

export const ScriptLineSchema = z.object({
  speaker: code,
  line: z.string().min(1),
  parenthetical: z.string().default(""),
});

export const SceneSchema = z.object({
  scene_id: z.string().regex(/^SC\d{2}$/),
  location: code,
  time_of_day: z.string().default("evening"),
  purpose: z.string().min(3),
  summary: z.string().min(10),
  characters: z.array(code).min(1),
  wardrobe: z.record(z.string(), code).default({}),
  beats: z.array(z.string()).min(1),
  dialogue: z.array(ScriptLineSchema).default([]),
  target_seconds: z.number().positive(),
});
export type Scene = z.infer<typeof SceneSchema>;

export const ScreenplaySchema = z.object({
  title: z.string().min(1),
  logline: z.string().min(10),
  genre: z.string().min(1),
  tone: z.string().default(""),
  premise: z.string().min(10),
  opening_hook: z.string().min(5),
  character_objectives: z.array(z.object({ character: code, objective: z.string().min(3) })).min(1),
  central_conflict: z.string().min(5),
  escalation: z.array(z.string()).min(1),
  misunderstandings: z.array(z.string()).default([]),
  plot_twist: z.string().min(5),
  emotional_resolution: z.string().min(5),
  final_punchline: z.string().min(3),
  structure: z.array(
    z.object({
      act: z.enum(["hook", "setup", "conflict", "escalation", "revelation", "payoff"]),
      scene_ids: z.array(z.string()),
    }),
  ),
  new_characters: z.array(CharacterProfileSchema).default([]),
  new_set_elements: z.array(SetElementProfileSchema).default([]),
  /** New outfits for existing characters (e.g. swimwear for a beach scene). */
  new_wardrobe: z.array(z.object({ character: code, item: WardrobeSchema })).default([]),
  scenes: z.array(SceneSchema).min(1),
});
export type Screenplay = z.infer<typeof ScreenplaySchema>;

// ---------------------------------------------------------------------------
// Storyboard
// ---------------------------------------------------------------------------

export const DialogueCueSchema = z.object({
  speaker: code,
  text: z.string().min(1),
  /** Seconds relative to the start of the generated clip. */
  start: z.number().min(0),
  end: z.number().positive(),
  delivery: z.string().default(""),
  language: z.string().default("en"),
});
export type DialogueCue = z.infer<typeof DialogueCueSchema>;

export const TransitionSchema = z.enum([
  "cut",
  "continuous",
  "match_cut",
  "dissolve",
  "fade_in",
  "fade_out",
  "whip_pan",
]);
export type Transition = z.infer<typeof TransitionSchema>;

export const GenerationModeSchema = z.enum([
  "reference",
  "first_frame",
  "first_last_frame",
  "text",
  "extend",
]);
export type GenerationMode = z.infer<typeof GenerationModeSchema>;

export const ShotSchema = z.object({
  shot_id: z.string().regex(/^SC\d{2}_SH\d{2}$/),
  scene_id: z.string().regex(/^SC\d{2}$/),
  timeline_start: z.number().min(0),
  generation_duration: z.number().int().min(2).max(30),
  edit_in: z.number().min(0).default(0),
  edit_duration: z.number().positive(),
  characters: z.array(code),
  wardrobe: z.record(z.string(), code).default({}),
  location: code,
  props: z.array(code).default([]),
  required_references: z.array(z.string()).default([]),
  action: z.string().min(5),
  expressions: z.record(z.string(), z.string()).default({}),
  emotion: z.string().min(2),
  framing: z.string().min(2),
  camera_movement: z.string().min(2),
  lighting: z.string().min(2),
  dialogue: z.array(DialogueCueSchema).default([]),
  sound_effects: z.array(z.string()).default([]),
  ambience: z.string().default(""),
  music_cue: z.string().default(""),
  opening_pose: z.string().min(2),
  ending_pose: z.string().min(2),
  transition_in: TransitionSchema.default("cut"),
  transition_out: TransitionSchema.default("cut"),
  continuity: z.array(z.string()).default([]),
  generation_mode: GenerationModeSchema.default("reference"),
  /**
   * Model-agnostic prompt body. Characters, locations and props are referenced as
   * @CODE (e.g. @CHAR_ELENA); the provider adapter maps them to [Image1]… labels
   * in the order assets are actually submitted.
   */
  prompt: z.string().min(40),
});
export type Shot = z.infer<typeof ShotSchema>;

export const StoryboardSchema = z.object({
  title: z.string().min(1),
  aspect_ratio: z.enum(["9:16", "16:9", "1:1"]).default("9:16"),
  target_duration: z.number().positive(),
  music: z.object({
    style: z.string().default(""),
    cues: z.array(z.object({ at: z.number().min(0), description: z.string() })).default([]),
  }),
  post_sfx: z
    .array(
      z.object({
        at: z.number().min(0),
        description: z.string(),
        duration: z.number().positive().default(1.5),
      }),
    )
    .default([]),
  shots: z.array(ShotSchema).min(1),
});
export type Storyboard = z.infer<typeof StoryboardSchema>;

// ---------------------------------------------------------------------------
// Quality control
// ---------------------------------------------------------------------------

export const QC_CRITERIA = [
  "character_identity",
  "face_consistency",
  "clothing_consistency",
  "body_proportions",
  "hands_and_fingers",
  "lip_sync",
  "dialogue_accuracy",
  "no_unexpected_characters",
  "camera_stability",
  "visual_artifacts",
  "scene_continuity",
  "lighting_consistency",
  "action_performed",
  "story_advancement",
] as const;
export type QcCriterion = (typeof QC_CRITERIA)[number];

export const QcReportSchema = z.object({
  scores: z.object(
    Object.fromEntries(QC_CRITERIA.map((c) => [c, z.number().min(0).max(10)])) as Record<
      QcCriterion,
      z.ZodNumber
    >,
  ),
  overall: z.number().min(0).max(10),
  issues: z.array(z.string()).default([]),
  prompt_fixes: z.array(z.string()).default([]),
  summary: z.string().default(""),
});
export type QcReport = z.infer<typeof QcReportSchema>;

// ---------------------------------------------------------------------------
// Subtitles / translation
// ---------------------------------------------------------------------------

export const TranslationSchema = z.object({
  language: z.string(),
  lines: z.array(z.object({ index: z.number().int().min(0), text: z.string() })),
});
export type Translation = z.infer<typeof TranslationSchema>;
