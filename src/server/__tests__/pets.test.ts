// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  setupHarness,
  makeReferences,
  runUntil,
  movieStatus,
  type Harness,
} from "@/test/server-harness";
import { createMovie } from "@/server/pipeline/orchestrator";
import {
  approveCast,
  approvePreview,
  castDetail,
  movieDetail,
  redrawPet,
} from "@/server/api/studio";
import { getMovie, getOrCreateDefaultUniverse, listCharacters, listShots } from "@/server/repo";
import { sql } from "@/server/db/client";
import { interleavedPhotoIds, petBrief, petCode, petCodes } from "@/server/pipeline/pets";

let h: Harness;
beforeAll(async () => {
  process.env["MOCK_QC_FAIL_EVERY"] = "0";
  h = await setupHarness("pets", { latencyScale: 0.3 });
}, 60_000);
afterAll(async () => h?.teardown());

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("pet movie helpers", () => {
  it("gives every pet a stable, distinct character code", () => {
    expect(petCode("Jinx")).toBe("CHAR_JINX");
    expect(petCode("Mr. Whiskers")).toBe("CHAR_MR_WHISKERS");
    expect(petCode("Café")).toBe("CHAR_CAFE");
    expect(petCode("🐱")).toBe("CHAR_PET");
    const pet = { sex: "male" as const, looks: "cat", personality: "", photoAssetIds: [UUID(1)] };
    expect(
      petCodes([
        { ...pet, name: "Max" },
        { ...pet, name: "max" },
      ]),
    ).toEqual(["CHAR_MAX", "CHAR_MAX_2"]);
  });

  it("shows the analyst every pet's first photo before anyone's second", () => {
    const base = { sex: "female" as const, looks: "cat", personality: "" };
    expect(
      interleavedPhotoIds([
        { ...base, name: "A", photoAssetIds: [UUID(1), UUID(2), UUID(3)] },
        { ...base, name: "B", photoAssetIds: [UUID(4)] },
      ]),
    ).toEqual([UUID(1), UUID(4), UUID(2), UUID(3)]);
  });

  it("writes the cast, the owner's idea and the house rules into the brief", () => {
    const cast = [
      {
        name: "Shadow",
        sex: "female" as const,
        looks: "dark brown mackerel tabby, green eyes",
        personality: "chubby diva",
        photoAssetIds: [UUID(1)],
      },
    ];
    const brief = petBrief(
      { storyline: "The cats steal the party food.", peopleAsLimbsOnly: true, petsTalk: true },
      cast,
      new Map([[UUID(1), "shadow.jpg"]]),
    );
    expect(brief).toContain("- Shadow (code CHAR_SHADOW, female): dark brown mackerel tabby");
    expect(brief).toContain("Photos of Shadow: shadow.jpg");
    expect(brief).toContain("The cats steal the party food.");
    expect(brief).toContain("lower legs");
    expect(brief).toContain("never glowing");
    const quiet = petBrief(
      { storyline: "x", peopleAsLimbsOnly: false, petsTalk: false },
      cast,
      new Map(),
    );
    expect(quiet).toContain("do not speak");
    expect(quiet).not.toContain("lower legs");
  });
});

describe("pet movie flow", () => {
  it("checks each pet's look before drawing the storyboard, then makes the movie", async () => {
    const refs = await makeReferences(h.dataDir);
    const movie = await createMovie({
      mode: "story",
      storyline: "During a family party the cats plan to steal the food off the table.",
      genre: "heist caper",
      durationSeconds: 30,
      quality: "draft",
      previewBeforeRender: true,
      budgetUsd: 40,
      peopleAsLimbsOnly: true,
      petsTalk: true,
      music: true,
      cast: [
        {
          name: "Jinx",
          sex: "male",
          looks: "grey British Shorthair cat, copper eyes",
          personality: "fast genius leader",
          photoAssetIds: [refs[0]!, refs[1]!],
        },
        {
          name: "Shadow",
          sex: "female",
          looks: "dark brown mackerel tabby cat, green eyes",
          personality: "chubby diva who slaps",
          photoAssetIds: [refs[2]!],
        },
      ],
    });

    // Its own universe, with the owner's idea kept and the full brief as the storyline.
    const created = (await getMovie(movie.id))!;
    expect(created.universe_id).not.toBe((await getOrCreateDefaultUniverse()).id);
    expect(created.params.concept).toContain("family party");
    expect(created.params.storyline).toContain("CHAR_JINX");
    expect(created.params.castApproved).toBe(false);

    const w = await runUntil(
      async () =>
        ["awaiting_approval", "completed", "failed", "paused"].includes(
          await movieStatus(movie.id),
        ),
      { timeoutMs: 240_000 },
    );
    expect(await movieStatus(movie.id)).toBe("awaiting_approval");

    // Stopped at the looks check: sheets drawn, no storyboard frame, no video.
    const cast = await castDetail(movie.id);
    expect(cast.awaitingApproval).toBe(true);
    expect(cast.pets.map((p) => p.name)).toEqual(["Jinx", "Shadow"]);
    const jinx = cast.pets[0]!;
    expect(jinx.characterId).toBeTruthy();
    expect(jinx.sheet.length).toBeGreaterThan(0);
    const previews = async () =>
      (
        await sql()<
          { n: number }[]
        >`select count(*)::int n from predictions where movie_id = ${movie.id} and purpose_key like '%:preview:%'`
      )[0]!.n;
    expect(await previews()).toBe(0);
    await expect(approvePreview(movie.id)).rejects.toThrow(/character sheets/);

    // Each pet's character has all of their own photos, and only theirs.
    const chars = await listCharacters(created.universe_id);
    const jc = chars.find((c) => c.code === "CHAR_JINX")!;
    const sc = chars.find((c) => c.code === "CHAR_SHADOW")!;
    expect(Object.values(jc.refs)).toEqual(expect.arrayContaining([refs[0], refs[1]]));
    expect(Object.values(jc.refs)).not.toContain(refs[2]);
    expect(Object.values(sc.refs)).toContain(refs[2]);
    expect(sc.profile.voice.gender).toBe("female");

    // The writers were told the house rules.
    const [sb] = await sql()<
      { input: Record<string, unknown> }[]
    >`select input from predictions where movie_id = ${movie.id} and purpose_key like '%:storyboard:%' order by created_at limit 1`;
    expect(JSON.stringify(sb!.input)).toContain("lower legs");

    // Redraw Jinx with a correction: new images, the note kept, back at the check.
    const before = jc.refs["front"];
    await redrawPet(movie.id, jinx.characterId!, { note: "darker grey coat" });
    await runUntil(async () => (await movieStatus(movie.id)) === "awaiting_approval", {
      worker: w,
      timeoutMs: 120_000,
    });
    const again = await castDetail(movie.id);
    expect(again.awaitingApproval).toBe(true);
    expect(again.pets[0]!.correction).toBe("darker grey coat");
    const jc2 = (await listCharacters(created.universe_id)).find((c) => c.code === "CHAR_JINX")!;
    expect(jc2.refs["front"]).toBeTruthy();
    expect(jc2.refs["front"]).not.toBe(before);
    expect(String(jc2.profile.facial_identity)).toContain("darker grey coat");

    // Approve the pets: the storyboard frames are drawn, then approve those and render.
    await approveCast(movie.id);
    await runUntil(
      async () => {
        const s = await movieStatus(movie.id);
        return (s === "awaiting_approval" && (await previews()) > 0) || s === "failed";
      },
      { worker: w, timeoutMs: 240_000 },
    );
    const d = await movieDetail(movie.id);
    expect(d.movie.isPetMovie).toBe(true);
    expect(d.shots.every((s) => s.previewUrl)).toBe(true);
    await approvePreview(movie.id);
    await runUntil(
      async () => ["completed", "failed", "paused"].includes(await movieStatus(movie.id)),
      { worker: w, timeoutMs: 300_000 },
    );
    await w.stop();
    const done = (await getMovie(movie.id))!;
    if (done.status !== "completed")
      console.error(
        JSON.stringify(
          await sql()`select level, message from events where movie_id = ${movie.id} order by id desc limit 8`,
        ),
      );
    expect(done.status).toBe("completed");
    expect(done.final_asset_id).toBeTruthy();
    expect((await listShots(movie.id)).length).toBeGreaterThan(1);

    // The score came from ElevenLabs music.
    const [music] = await sql()<
      { provider: string; status: string }[]
    >`select provider, status from predictions where movie_id = ${movie.id} and model = 'elevenlabs/music_v1'`;
    expect(music).toMatchObject({ provider: "elevenlabs", status: "succeeded" });
  }, 900_000);
});
