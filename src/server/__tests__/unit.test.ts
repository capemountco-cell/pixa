// @vitest-environment node
import { describe, expect, it } from "vitest";

import { StoryboardSchema, type Shot, type Storyboard } from "@/domain/schemas";
import {
  normalizeStoryboard,
  validateStoryboard,
  type StoryboardLimits,
} from "@/server/pipeline/storyboard-validate";
import {
  alignCues,
  cuesFromTimeline,
  layoutTimeline,
  toAss,
  toSrt,
  toVtt,
} from "@/server/pipeline/subtitles";
import { signWebhook, verifyWebhookSignature } from "@/server/replicate/webhooks";
import { priceUnits, type PricingInfo } from "@/server/replicate/pricing";
import {
  describedLimit,
  validateInput,
  type InputSchema,
} from "@/server/replicate/schema-registry";
import { fixtureFor } from "@/server/replicate/fixtures";
import { humanize } from "@/lib/api";
import { withoutCameraWords } from "@/server/pipeline/preview";
import { isAudioCopyrightRejection } from "@/server/pipeline/prompts";

function shot(i: number, over: Partial<Shot> = {}): Shot {
  const id = String(i + 1).padStart(2, "0");
  return {
    shot_id: `SC01_SH${id}`,
    scene_id: "SC01",
    timeline_start: 0,
    generation_duration: 8,
    edit_in: 0.5,
    edit_duration: 7,
    characters: ["CHAR_ELENA", "CHAR_MARCO"],
    wardrobe: {},
    location: "LOC_SPA",
    props: [],
    required_references: [],
    action: "Elena raises an eyebrow at Marco.",
    expressions: {},
    emotion: "amused",
    framing: "medium close-up",
    camera_movement: "slow push-in",
    lighting: "golden candlelight",
    dialogue: [
      {
        speaker: "CHAR_ELENA",
        text: "Popcorn? At a time like this?",
        start: 1,
        end: 3,
        delivery: "",
        language: "en",
      },
    ],
    sound_effects: [],
    ambience: "",
    music_cue: "",
    opening_pose: "seated",
    ending_pose: "leaning in",
    transition_in: "cut",
    transition_out: "cut",
    continuity: [],
    generation_mode: "reference",
    prompt:
      "@CHAR_ELENA in a white satin robe raises an eyebrow at @CHAR_MARCO inside @LOC_SPA, golden candlelight.",
    ...over,
  };
}

function board(shots: Shot[], target: number): Storyboard {
  return StoryboardSchema.parse({
    title: "Test",
    target_duration: target,
    music: { style: "", cues: [] },
    shots,
  });
}

const limits = (target: number): StoryboardLimits => ({
  minDuration: 2,
  maxDuration: 15,
  targetDuration: target,
  knownCharacters: new Set(["CHAR_ELENA", "CHAR_MARCO"]),
  knownSetElements: new Set(["LOC_SPA", "PROP_POPCORN"]),
  wardrobeByCharacter: new Map([["CHAR_ELENA", new Set(["ROBE"])]]),
});

describe("storyboard validation (before any paid request)", () => {
  it("accepts a consistent storyboard after normalization", () => {
    const sb = normalizeStoryboard(board([shot(0), shot(1), shot(2)], 21), limits(21));
    const errors = validateStoryboard(sb, limits(21)).filter((i) => i.severity === "error");
    expect(errors).toEqual([]);
    expect(sb.shots.map((s) => s.timeline_start)).toEqual([0, 7, 14]);
    expect(sb.shots[0]!.wardrobe["CHAR_ELENA"]).toBe("ROBE");
    expect(sb.shots[0]!.required_references).toEqual(
      expect.arrayContaining(["CHAR_ELENA", "CHAR_MARCO", "LOC_SPA"]),
    );
  });

  it("rejects unknown characters, wrong totals, duplicate ids and missing @CODE references", () => {
    const bad = normalizeStoryboard(
      board(
        [
          shot(0, { characters: ["CHAR_GHOST"] }),
          shot(0),
          shot(2, { prompt: "A beautiful candlelit spa with no references to anything at all." }),
        ],
        60,
      ),
      limits(60),
    );
    const msgs = validateStoryboard(bad, limits(60))
      .filter((i) => i.severity === "error")
      .map((i) => i.message)
      .join("\n");
    expect(msgs).toMatch(/differs from target/);
    expect(msgs).toMatch(/Duplicate shot_id/);
    expect(msgs).toMatch(/CHAR_GHOST/);
    expect(msgs).toMatch(/@/);
  });

  it("clamps durations to the model range and fits dialogue inside the edit window without overlap", () => {
    const sb = normalizeStoryboard(
      board(
        [
          shot(0, {
            generation_duration: 25,
            edit_in: 0,
            edit_duration: 9,
            dialogue: [
              {
                speaker: "CHAR_ELENA",
                text: "One two three four five six",
                start: 0,
                end: 0.5,
                delivery: "",
                language: "en",
              },
              {
                speaker: "CHAR_MARCO",
                text: "Seven eight",
                start: 0.3,
                end: 20,
                delivery: "",
                language: "en",
              },
            ],
          }),
        ],
        9,
      ),
      limits(9),
    );
    const s = sb.shots[0]!;
    expect(s.generation_duration).toBe(15);
    const [a, b] = s.dialogue;
    expect(a!.start).toBeGreaterThanOrEqual(s.edit_in);
    expect(a!.end - a!.start).toBeGreaterThanOrEqual(6 / 3 - 0.01); // ~3 words per second
    expect(b!.start).toBeGreaterThanOrEqual(a!.end);
    expect(b!.end).toBeLessThanOrEqual(s.edit_in + s.edit_duration);
  });

  it("never chains the first shot and forces continuous shots onto the previous frame", () => {
    const sb = normalizeStoryboard(
      board(
        [
          shot(0, { transition_in: "continuous" }),
          shot(1, { transition_in: "continuous", generation_mode: "reference" }),
        ],
        14,
      ),
      limits(14),
    );
    expect(sb.shots[0]!.transition_in).toBe("cut");
    expect(sb.shots[1]!.generation_mode).toBe("first_frame");
  });
});

describe("subtitles", () => {
  const clips = layoutTimeline([
    {
      shotId: "a",
      shotKey: "SC01_SH01",
      spec: shot(0),
      clipPath: "",
      duration: 7,
      transitionIn: "cut",
    },
    {
      shotId: "b",
      shotKey: "SC01_SH02",
      spec: shot(1, {
        dialogue: [
          {
            speaker: "CHAR_MARCO",
            text: "Relax, darling.",
            start: 1,
            end: 2.5,
            delivery: "",
            language: "en",
          },
        ],
      }),
      clipPath: "",
      duration: 7,
      transitionIn: "dissolve",
    },
  ]);

  it("lays out cross-fades and maps cues inside their shot windows", () => {
    expect(clips.clips[1]!.xfade).toBeCloseTo(0.5);
    expect(clips.total).toBeCloseTo(13.5);
    const cues = cuesFromTimeline(clips.clips, "en");
    expect(cues).toHaveLength(2);
    for (const [i, c] of cues.entries()) {
      const clip = clips.clips[i]!;
      expect(c.start).toBeGreaterThanOrEqual(clip.start - 0.01);
      expect(c.end).toBeLessThanOrEqual(clip.start + clip.duration + 0.01);
      expect(c.end).toBeGreaterThan(c.start);
    }
    // Clip-relative dialogue (1s into a clip that starts 0.5s into the generation) lands at 0.5s.
    expect(cues[0]!.start).toBeCloseTo(0.5, 1);
    expect(cues[1]!.start).toBeCloseTo(6.5 + 0.5, 1);
  });

  it("snaps cues to transcribed speech when the words match", () => {
    const cues = cuesFromTimeline(clips.clips, "en");
    const { cues: aligned, aligned: n } = alignCues(
      cues,
      [{ start: 0.8, end: 2.9, text: "Popcorn? At a time like this?" }],
      "en",
    );
    expect(n).toBe(1);
    expect(aligned[0]!.start).toBeCloseTo(0.8);
    expect(aligned[0]!.end).toBeCloseTo(2.9);
    expect(aligned[1]!.start).toBe(cues[1]!.start);
  });

  it("writes valid SRT, VTT and bilingual ASS", () => {
    const cues = cuesFromTimeline(clips.clips, "en").map((c) => ({
      ...c,
      texts: { ...c.texts, it: `IT ${c.texts["en"]}` },
    }));
    const srt = toSrt(cues, "en");
    expect(srt).toMatch(/^1\n00:00:00,500 --> 00:00:02,500\nPopcorn\? At a time like this\?/);
    expect(toVtt(cues, "it")).toMatch(/^WEBVTT/);
    const ass = toAss(cues, ["en", "it"], 1080, 1920);
    expect(ass).toContain("PlayResX: 1080");
    expect(ass).toContain("IT Popcorn");
  });
});

describe("Replicate webhooks", () => {
  const secret = `whsec_${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64")}`;
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ id: "p1", status: "succeeded" });
  it("verifies genuine signatures and rejects tampering, stale and missing headers", () => {
    const sig = signWebhook(secret, "msg_1", String(now), body);
    expect(
      verifyWebhookSignature({
        secret,
        id: "msg_1",
        timestamp: String(now),
        signatureHeader: `v1,bogus ${sig}`,
        body,
      }),
    ).toBe(true);
    expect(
      verifyWebhookSignature({
        secret,
        id: "msg_1",
        timestamp: String(now),
        signatureHeader: sig,
        body: body + " ",
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature({
        secret,
        id: "msg_2",
        timestamp: String(now),
        signatureHeader: sig,
        body,
      }),
    ).toBe(false);
    const old = String(now - 3600);
    expect(
      verifyWebhookSignature({
        secret,
        id: "msg_1",
        timestamp: old,
        signatureHeader: signWebhook(secret, "msg_1", old, body),
        body,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature({
        secret,
        id: null,
        timestamp: String(now),
        signatureHeader: sig,
        body,
      }),
    ).toBe(false);
  });
});

describe("pricing", () => {
  const fx = fixtureFor("bytedance/seedance-2.5")!;
  const info: PricingInfo = {
    model: fx.model,
    billing: fx.billing as PricingInfo["billing"],
    source: "snapshot",
    retrievedAt: fx.retrieved_at,
  };
  it("prices Seedance 2.5 by resolution and input variant from the published tiers", () => {
    expect(
      priceUnits(
        info,
        { video_output_duration_seconds: 10 },
        { resolution: "720p", videoInput: false },
      ).usd,
    ).toBeCloseTo(2.312, 3);
    expect(
      priceUnits(
        info,
        { video_output_duration_seconds: 10 },
        { resolution: "480p", videoInput: false },
      ).usd,
    ).toBeCloseTo(1.028, 3);
    expect(
      priceUnits(
        info,
        { video_output_duration_seconds: 10 },
        { resolution: "720p", videoInput: true },
      ).usd,
    ).toBeCloseTo(9.676, 3);
  });
  it("prices time-based models by run time", () => {
    const w = fixtureFor("openai/whisper")!;
    const r = priceUnits(
      {
        model: w.model,
        billing: w.billing as PricingInfo["billing"],
        source: "snapshot",
        retrievedAt: "",
      },
      { predict_time_seconds: 100 },
    );
    expect(r.usd).toBeCloseTo(0.0225, 4);
  });
});

describe("schema validation (no hardcoded payloads)", () => {
  const schema = fixtureFor("bytedance/seedance-2.5")!.input_schema as InputSchema;
  it("drops unknown keys, enforces enums and described limits", () => {
    const ok = validateInput(schema, {
      prompt: "hello there",
      duration: 8,
      resolution: "720p",
      aspect_ratio: "9:16",
      bogus: 1,
    });
    expect(ok.errors).toEqual([]);
    expect(ok.input).not.toHaveProperty("bogus");
    const bad = validateInput(schema, {
      prompt: "x",
      resolution: "1080p",
      reference_images: Array.from({ length: 40 }, (_, i) => `https://x/${i}.png`),
    });
    expect(bad.errors.join("\n")).toMatch(/resolution/);
    expect(bad.errors.join("\n")).toMatch(/reference_images/);
  });
  it("parses limits from model descriptions", () => {
    expect(describedLimit("Up to 9 reference images")).toMatchObject({ maxItems: 9 });
    expect(describedLimit("Input images (max 10 images, each up to 7MB)")).toMatchObject({
      maxItems: 10,
    });
    expect(describedLimit("Each file up to 7MB")).toEqual({});
    expect(describedLimit("Up to 30")).toMatchObject({ maxItems: 30 });
    expect(describedLimit("Reference videos, combined duration max 15s")).toMatchObject({
      maxTotalSeconds: 15,
    });
  });
});

describe("display helpers", () => {
  it("humanizes @CODE references", () => {
    expect(humanize("@CHAR_ELENA lifts the @PROP_SILVER_CLOCHE")).toBe(
      "Elena lifts the silver cloche",
    );
  });
});

describe("animal characters", () => {
  it("are told apart from people and kept as animals in prompts", async () => {
    const { isHumanCharacter } = await import("@/domain/schemas");
    const { animalDirection } = await import("@/server/pipeline/prompts");
    expect(isHumanCharacter({})).toBe(true);
    expect(isHumanCharacter({ species: "Human" })).toBe(true);
    expect(isHumanCharacter({ species: "domestic cat (British Shorthair)" })).toBe(false);
    const line = animalDirection([
      { name: "Ash", profile: { species: "domestic cat (British Shorthair)" } },
      { name: "Elena", profile: { species: "human" } },
    ]);
    expect(line).toContain("Ash is a real domestic cat (British Shorthair)");
    expect(line).not.toContain("Elena");
    expect(line).toMatch(/not human/);
    expect(line).toMatch(/always safe/);
    expect(animalDirection([{ name: "Elena", profile: {} }])).toBe("");
  });
});

describe("preview prompts", () => {
  it("rewrites camera wording so the image model does not draw a camera", () => {
    const out = withoutCameraWords(
      "A pet documentary shot on a cinema camera. Static camera. The camera sits on the floor. Cinema camera lenses with shallow depth.",
    );
    expect(out).not.toMatch(/camera/i);
    expect(out).toMatch(/Static view/);
    expect(out).toMatch(/the view is from the floor/i);
  });
});

describe("provider rejections", () => {
  it("recognises a refusal of generated audio as copyrighted music", () => {
    const msg =
      "ModelError: The input or output was flagged as sensitive. (E005): The request failed because the output audio may be related to copyright restrictions.";
    expect(isAudioCopyrightRejection(msg)).toBe(true);
    expect(isAudioCopyrightRejection("The input or output was flagged as sensitive. (E005)")).toBe(
      false,
    );
  });
});
