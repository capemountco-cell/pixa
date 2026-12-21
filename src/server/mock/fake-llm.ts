/**
 * Deterministic stand-in for the planning / vision model, used ONLY by the mock
 * provider for credit-free development and tests. It reads the machine-readable
 * <context> block the pipeline sends and emits schema-valid JSON with procedural
 * (seeded) variety. It is not used in live mode.
 */

type Ctx = Record<string, unknown>;

function rng(seed: string) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h += 0x6d2b79f5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: () => number, arr: readonly T[]): T => arr[Math.floor(r() * arr.length)]!;

const NAMES_F = ["Elena", "Vivienne", "Sofia", "Margot", "Isabella", "Celeste"];
const NAMES_M = ["Marco", "Bruno", "Teodoro", "Luca", "Augusto", "Rafael"];

function character(code: string, name: string, female: boolean, role: string, idx: number[]) {
  return {
    code,
    name,
    role,
    age_range: "30s",
    facial_identity: female
      ? `${name} has a heart-shaped face, large almond-shaped brown eyes with dramatic winged liner, arched sculpted brows, small upturned nose and full glossy mauve lips`
      : `${name} has a broad round face, rosy cheeks, small pale-blue eyes, bulbous nose and a curled ginger moustache`,
    body_proportions: female
      ? "slender hourglass figure, long neck, stylised elongated limbs, head about one-sixth of height"
      : "short, very round and heavyset, large head relative to body, small hands",
    skin_tone: female ? "warm tan" : "fair with rosy flush",
    hair: female
      ? {
          style: "sleek chin-length blunt bob with heavy straight bangs",
          color: "jet black with blue highlights",
        }
      : { style: "tight ringlet curls with laurel wreath", color: "strawberry blond" },
    eyes: female ? "warm brown" : "pale blue",
    signature_accessories: female
      ? ["diamond chandelier earrings", "diamond necklace"]
      : ["gold laurel wreath", "gold wristwatch"],
    personality: female
      ? "confident, teasing, quick-witted and secretly romantic"
      : "pompous, jealous, easily flustered but soft-hearted",
    mannerisms: female
      ? "sly sideways glances, slow knowing smiles"
      : "clasped hands, indignant huffs",
    voice: {
      description: female ? "smooth, low, amused alto" : "blustery, nasal baritone",
      gender: female ? "female" : "male",
      age: "adult",
      accent: "light Italian",
      pitch: female ? "medium-low" : "medium",
      pace: "natural",
    },
    wardrobe: female
      ? [
          {
            id: `WD_${code.replace("CHAR_", "")}_ROBE`,
            name: "White silk robe",
            description: "long white satin wrap robe with feather cuffs",
          },
          {
            id: `WD_${code.replace("CHAR_", "")}_GOWN`,
            name: "Evening gown",
            description: "midnight-blue velvet evening gown",
          },
        ]
      : [
          {
            id: `WD_${code.replace("CHAR_", "")}_SUIT`,
            name: "Navy suit",
            description: "navy wool suit with burgundy scarf",
          },
          {
            id: `WD_${code.replace("CHAR_", "")}_TOWEL`,
            name: "Spa towel",
            description: "white spa towel and slippers",
          },
        ],
    expression_notes: "big readable expressions, comedic double-takes",
    source_image_indices: idx,
  };
}

/** Pets named in a pet movie brief: "- Name (code CHAR_X, female): looks." */
function briefPets(prompt: string) {
  return [...prompt.matchAll(/^- (.+?) \(code (CHAR_[A-Z0-9_]+), (male|female)\): (.*)$/gm)].map(
    (m) => ({ name: m[1]!, code: m[2]!, female: m[3] === "female", looks: m[4]! }),
  );
}

export function fakeAnalyze(ctx: Ctx, prompt = "") {
  const existing =
    (ctx["existing_characters"] as { code: string; name: string }[] | undefined) ?? [];
  const images = Number(ctx["image_count"] ?? 0);
  const roles = ["lead", "jealous rival", "charming newcomer"];
  const pets = briefPets(prompt);
  const chars = pets.length
    ? pets.map((p, i) => ({
        ...character(p.code, p.name, p.female, roles[i % 3]!, []),
        species: "cat",
        facial_identity: p.looks,
      }))
    : existing.length
      ? existing.map((c, i) => character(c.code, c.name, i % 2 === 0, roles[i % 3]!, []))
      : [
          character("CHAR_ELENA", "Elena", true, "lead", []),
          character("CHAR_BRUNO", "Bruno", false, "jealous husband", []),
          character("CHAR_MARCO", "Marco", false, "charming masseur", []),
        ];
  for (let i = 0; i < images; i++) chars[i % chars.length]!.source_image_indices.push(i);
  const m = (
    ctx["video_measurements"] as
      { measured_average_shot_seconds?: number; measured_cuts_per_minute?: number }[] | undefined
  )?.[0];
  return {
    universe_name: String(ctx["universe"] ?? "Main Universe"),
    style: {
      visual_style:
        "Premium cinematic 3D animated feature-film look, stylised adult characters, luxurious European interiors",
      animation_style: "expressive squash-and-stretch acting with held comedic poses",
      rendering_and_materials: "silk, satin, marble, gilded wood, crystal",
      color_palette: ["#F4E3C1", "#C9A14A", "#2B2F4A", "#E8C9C0"],
      lighting: "warm golden candlelight with soft bloom, cool window accents",
      camera_language: "dramatic close-ups, slow push-ins, reaction shots",
      lens_and_depth_of_field: "50–85mm feel, shallow depth of field",
      editing_pace: {
        average_shot_seconds: m?.measured_average_shot_seconds ?? 6.5,
        cuts_per_minute: m?.measured_cuts_per_minute ?? 9,
        notes: "comedic beats held slightly long",
      },
      transitions: ["hard cut", "match cut", "dissolve for time jumps"],
      expressions_and_acting: "exaggerated but consistent faces",
      dialogue_style: "short witty lines",
      humor_and_tone: "romantic comedy, jealousy, reversals",
      sound_design: "room tone, candles crackling, footsteps on marble",
      music_style: "playful pizzicato waltz",
      story_structure_patterns: [
        "hook",
        "setup",
        "misunderstanding",
        "escalation",
        "reveal",
        "punchline",
      ],
      genres: ["romantic comedy"],
      content_guidelines: "tasteful",
    },
    characters: chars,
    set_elements: [
      {
        code: "LOC_GRAND_SPA",
        name: "Grand Spa",
        kind: "location",
        description: "candlelit marble spa with gilded mirrors and orchids",
        architecture: "Rococo",
        materials: "marble, gold leaf",
        lighting: "candlelight",
        palette: ["gold", "ivory"],
        source_image_indices: [],
      },
      {
        code: "LOC_HOTEL_SUITE",
        name: "Hotel Suite",
        kind: "location",
        description: "opulent suite with tufted bed and snowy window",
        architecture: "Belle Époque",
        materials: "velvet, silk",
        lighting: "warm lamps",
        palette: ["cream", "gold"],
        source_image_indices: [],
      },
      {
        code: "PROP_SERVICE_BELL",
        name: "Service bell",
        kind: "prop",
        description: "polished brass reception bell on a walnut base",
        architecture: "",
        materials: "brass",
        lighting: "",
        palette: ["brass"],
        source_image_indices: [],
      },
    ],
    reference_summary: `Analysed ${images} images and ${ctx["video_count"] ?? 0} videos.`,
    transcript_summary: "",
  };
}

const LINES_EN = [
  "You booked the deluxe package. Again?",
  "Relax, darling. It is only a massage.",
  "Only a massage? Look at his forearms!",
  "I can hear you whispering, you know.",
  "Ten more minutes and I am a new woman.",
  "This is a disaster of historic proportions.",
  "Surprise! Happy anniversary, my love.",
  "Wait. The masseur was your idea?",
  "Who do you think booked him for you?",
  "Next year, I am getting the massage.",
  "Popcorn? At a time like this?",
  "Best seat in the house, obviously.",
];
const LINES_IT = [
  "Hai prenotato di nuovo il pacchetto deluxe?",
  "Rilassati, tesoro. È solo un massaggio.",
  "Solo un massaggio? Guarda che braccia!",
  "Ti sento sussurrare, sai.",
  "Altri dieci minuti e rinasco.",
  "Questo è un disastro di proporzioni storiche.",
  "Sorpresa! Buon anniversario, amore mio.",
  "Aspetta. Il massaggiatore era una tua idea?",
  "Chi pensi che te l'abbia prenotato?",
  "L'anno prossimo il massaggio lo faccio io.",
];

interface CastEntry {
  code: string;
  name: string;
  wardrobe?: { id: string }[] | string[];
}

export function fakeScreenplay(ctx: Ctx, seed: string) {
  const r = rng(seed);
  const cast = ((ctx["characters"] as CastEntry[] | undefined) ?? []).slice(0, 3);
  if (cast.length === 0)
    cast.push({ code: "CHAR_ELENA", name: "Elena" }, { code: "CHAR_BRUNO", name: "Bruno" });
  const sets = ((ctx["set_elements"] as { code: string; kind: string }[] | undefined) ?? []).filter(
    (s) => s.kind === "location",
  );
  const loc = sets.length ? sets.map((s) => s.code) : ["LOC_GRAND_SPA"];
  const duration = Number(ctx["duration_seconds"] ?? 60);
  const lang = String(ctx["dialogue_language"] ?? "en");
  const pool = lang === "it" ? LINES_IT : LINES_EN;
  const storyline = String(ctx["storyline"] ?? "").trim();
  const acts = ["hook", "setup", "conflict", "escalation", "revelation", "payoff"] as const;
  const weights = [0.1, 0.2, 0.2, 0.2, 0.15, 0.15];
  const sceneCount = duration < 40 ? 3 : 6;
  const usedActs = sceneCount === 3 ? (["hook", "escalation", "payoff"] as const) : acts;
  const w = sceneCount === 3 ? [0.25, 0.45, 0.3] : weights;
  let lineIdx = Math.floor(r() * pool.length);
  const wardrobeOf = (c: CastEntry) => {
    const w0 = c.wardrobe?.[0];
    return typeof w0 === "string" ? w0 : w0?.id;
  };
  const scenes = usedActs.map((act, i) => {
    const chars =
      i === 0
        ? [cast[0]!.code]
        : cast.slice(0, Math.min(cast.length, i % 2 === 0 ? 3 : 2)).map((c) => c.code);
    const dialogue = chars.flatMap((code, k) =>
      k < 2
        ? [
            {
              speaker: code,
              line: pool[lineIdx++ % pool.length]!,
              parenthetical: pick(r, ["teasing", "outraged", "whispering", "deadpan"]),
            },
          ]
        : [],
    );
    const wardrobe: Record<string, string> = {};
    for (const code of chars) {
      const c = cast.find((x) => x.code === code);
      const wd = c ? wardrobeOf(c) : undefined;
      if (wd) wardrobe[code] = wd;
    }
    return {
      scene_id: `SC${String(i + 1).padStart(2, "0")}`,
      location: loc[i % loc.length]!,
      time_of_day: "evening",
      purpose: act,
      summary: `${act[0]!.toUpperCase() + act.slice(1)}: ${cast.map((c) => c.name).join(" and ")} ${pick(r, ["trade suspicious glances", "misread a whispered booking", "compete for the best spa slot", "hide a secret surprise"])}.`,
      characters: chars,
      wardrobe,
      beats: [`${act} beat A`, `${act} beat B`],
      dialogue,
      target_seconds: Number((duration * w[i]!).toFixed(2)),
    };
  });
  const title = storyline
    ? `The ${pick(r, ["Velvet", "Golden", "Secret", "Midnight"])} ${pick(r, ["Booking", "Surprise", "Rivalry", "Anniversary"])}`
    : `${pick(r, ["Spa", "Suite", "Candle", "Laurel"])} ${pick(r, ["Jealousy", "Mix-Up", "Gambit", "Affair of the Heart"])}`;
  return {
    title,
    logline: storyline
      ? storyline.slice(0, 200)
      : `${cast[0]!.name}'s perfect evening is upended when a misunderstanding sparks comic jealousy.`,
    genre: String(ctx["genre"] ?? "romantic comedy"),
    tone: "playful, warm",
    premise:
      storyline ||
      `A pampering evening turns into a jealous farce for ${cast.map((c) => c.name).join(", ")}.`,
    opening_hook: "A suspicious whisper behind a gilded door.",
    character_objectives: cast.map((c) => ({
      character: c.code,
      objective: pick(r, [
        "enjoy a perfect evening",
        "uncover the secret",
        "win back attention",
        "keep the surprise hidden",
      ]),
    })),
    central_conflict: "A secret surprise looks exactly like betrayal.",
    escalation: ["Overheard booking", "Disguised spying", "Door bursts open"],
    misunderstandings: ["The masseur is mistaken for a rival"],
    plot_twist: "The 'rival' was hired as an anniversary surprise.",
    emotional_resolution: "Jealousy melts into laughter and affection.",
    final_punchline: pool[lineIdx++ % pool.length]!,
    structure: usedActs.map((act, i) => ({
      act,
      scene_ids: [`SC${String(i + 1).padStart(2, "0")}`],
    })),
    new_characters: [],
    new_set_elements: [],
    scenes,
  };
}

interface SceneCtx {
  scene_id: string;
  location: string;
  characters: string[];
  wardrobe?: Record<string, string>;
  dialogue: { speaker: string; line: string; parenthetical?: string }[];
  target_seconds: number;
  summary: string;
}

export function fakeStoryboard(ctx: Ctx, seed: string) {
  const r = rng(seed);
  const sp = ctx["screenplay"] as { title: string; scenes: SceneCtx[] };
  const target = Number(ctx["target_duration_seconds"] ?? 60);
  const lim = (ctx["model_limits"] as {
    min_generation_seconds: number;
    max_generation_seconds: number;
  }) ?? { min_generation_seconds: 4, max_generation_seconds: 12 };
  const framings = [
    "close-up",
    "medium shot",
    "wide establishing shot",
    "medium close-up",
    "over-the-shoulder",
    "insert",
  ];
  const moves = ["slow push-in", "static", "gentle dolly left", "handheld drift", "slow orbit"];
  const shots: Record<string, unknown>[] = [];
  const sum = sp.scenes.reduce((a, s) => a + s.target_seconds, 0) || target;
  for (const sc of sp.scenes) {
    const sceneDur = (sc.target_seconds / sum) * target;
    const n = Math.max(1, Math.round(sceneDur / 7));
    const each = sceneDur / n;
    for (let k = 0; k < n; k++) {
      const lines = sc.dialogue.filter((_, i) => i % n === k);
      const gen = Math.max(
        lim.min_generation_seconds,
        Math.min(lim.max_generation_seconds, Math.ceil(each + 0.6)),
      );
      const editIn = Math.min(0.3, Math.max(0, gen - each - 0.05));
      const editDur = Number(Math.min(each, gen - editIn).toFixed(2));
      let t = editIn + 0.4;
      const dialogue = lines
        .map((l) => {
          const dur = Math.max(1.2, l.line.split(/\s+/).length / 2.6);
          const d = {
            speaker: l.speaker,
            text: l.line,
            start: Number(t.toFixed(2)),
            end: Number(Math.min(editIn + editDur - 0.15, t + dur).toFixed(2)),
            delivery: l.parenthetical ?? "",
            language: "en",
          };
          t += dur + 0.3;
          return d;
        })
        // Like a real writer, drop a line that would not fit at a speakable pace.
        .filter(
          (d) => d.end > d.start + 0.5 && d.text.split(/\s+/).length / (d.end - d.start) <= 3,
        );
      const chars = sc.characters.slice(0, 3);
      const idx = shots.length;
      const continuous = idx > 0 && k > 0 && r() < 0.2;
      shots.push({
        shot_id: `${sc.scene_id}_SH${String(k + 1).padStart(2, "0")}`,
        scene_id: sc.scene_id,
        timeline_start: 0,
        generation_duration: gen,
        edit_in: Number(editIn.toFixed(2)),
        edit_duration: editDur,
        characters: chars,
        wardrobe: sc.wardrobe ?? {},
        location: sc.location,
        props: [],
        required_references: [],
        action: `${chars.map((c) => "@" + c).join(" and ")} ${pick(r, ["exchange a loaded glance", "lean in conspiratorially", "freeze mid-gesture", "react with a comic double-take"])}.`,
        expressions: Object.fromEntries(
          chars.map((c) => [
            c,
            pick(r, [
              "smug half-smile",
              "wide-eyed outrage",
              "suppressed laughter",
              "dreamy contentment",
            ]),
          ]),
        ),
        emotion: pick(r, ["playful tension", "jealous suspicion", "warm surprise"]),
        framing: framings[idx % framings.length]!,
        camera_movement: moves[idx % moves.length]!,
        lighting: "warm golden key from candles camera-left, soft rim light",
        dialogue,
        sound_effects: [
          pick(r, ["candle crackle", "soft footsteps on marble", "door creak", "towel rustle"]),
        ],
        ambience: "quiet luxury spa room tone",
        music_cue: "",
        opening_pose: "characters settled in frame",
        ending_pose: "held reaction pose",
        transition_in: continuous ? "continuous" : idx > 0 && r() < 0.1 ? "dissolve" : "cut",
        transition_out: "cut",
        continuity: ["same wardrobe as previous shot"],
        generation_mode: continuous ? "first_frame" : "reference",
        prompt: `In @${sc.location}, ${chars.map((c) => "@" + c).join(" and ")} ${pick(r, ["share a charged moment under warm candlelight", "trade suspicious glances across gilded mirrors", "react to an unexpected sound behind the door"])}. ${sc.summary} Polished feature-animation acting, shallow depth of field, creamy bokeh.`,
      });
    }
  }
  if (shots.length)
    (shots[shots.length - 1] as Record<string, unknown>)["transition_out"] = "fade_out";
  return {
    title: sp.title,
    aspect_ratio: "9:16",
    target_duration: target,
    music: {
      style: "playful pizzicato waltz with warm strings",
      cues: [
        { at: 0, description: "light mischievous opening" },
        { at: target * 0.6, description: "comic tension swell" },
        { at: target * 0.85, description: "warm resolution" },
      ],
    },
    post_sfx: [
      {
        at: Number((target * 0.35).toFixed(2)),
        description: "comedic record scratch",
        duration: 1,
      },
      { at: Number((target * 0.7).toFixed(2)), description: "cartoon boing", duration: 1 },
    ],
    shots,
  };
}

export function fakeQc(ctx: Ctx) {
  const attempt = Number(ctx["attempt"] ?? 1);
  const index = Number(ctx["shot_index"] ?? 0);
  const every = Number(process.env["MOCK_QC_FAIL_EVERY"] ?? 5);
  const fail = every > 0 && attempt === 1 && index % every === every - 1;
  const base = fail ? 4 : 8.4;
  const scores: Record<string, number> = {};
  for (const k of (ctx["criteria"] as string[]) ?? []) scores[k] = base;
  if (fail) scores["character_identity"] = 3.5;
  return {
    scores,
    overall: base,
    issues: fail
      ? ["Face drifts from the canonical reference in the second half", "Extra finger on left hand"]
      : [],
    prompt_fixes: fail
      ? ["Keep the face identical to [Image1] throughout", "Hands relaxed with five fingers"]
      : [],
    summary: fail ? "Identity drift" : "Good take",
  };
}

export function fakeTranslate(ctx: Ctx) {
  const to = String(ctx["to"] ?? "it");
  const lines = (ctx["lines"] as { index: number; text: string }[]) ?? [];
  return { language: to, lines: lines.map((l) => ({ index: l.index, text: `[${to}] ${l.text}` })) };
}

export function fakeAdapt(ctx: Ctx, seed: string, prompt: string) {
  const sp = fakeScreenplay(ctx, seed) as Record<string, unknown>;
  const m = prompt.match(/"title"\s*:\s*"([^"]+)"/);
  if (m) sp["title"] = m[1];
  return sp;
}

export function fakeLlm(task: string, prompt: string, ctx: Ctx, seed: string): unknown {
  switch (task) {
    case "analyze_references":
      return fakeAnalyze(ctx, prompt);
    case "screenplay":
      return fakeScreenplay(ctx, seed);
    case "adapt_screenplay":
      return fakeAdapt(ctx, seed, prompt);
    case "storyboard":
    case "storyboard_repair":
      return fakeStoryboard(ctx, seed);
    case "qc_review":
      return fakeQc(ctx);
    case "translate_subtitles":
      return fakeTranslate(ctx);
    default:
      return {};
  }
}
