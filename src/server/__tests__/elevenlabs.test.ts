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
import { elevenSpeech, ensureElevenVoice } from "@/server/ai/voices";
import { getMovie, getOrCreateDefaultUniverse, listCharacters, listShots } from "@/server/repo";
import { sql } from "@/server/db/client";

let h: Harness;
beforeAll(async () => {
  process.env["MOCK_QC_FAIL_EVERY"] = "0";
  // Room for exactly one saved voice: the second character must fall back to the library.
  process.env["MOCK_ELEVENLABS_VOICE_LIMIT"] = "1";
  h = await setupHarness("eleven", { latencyScale: 0.3 });
}, 60_000);
afterAll(async () => {
  delete process.env["MOCK_ELEVENLABS_VOICE_LIMIT"];
  await h?.teardown();
});

describe("ElevenLabs voices", () => {
  it("voices every line with lasting per-character voices and lip-syncs them", async () => {
    const refs = await makeReferences(h.dataDir);
    const movie = await createMovie({
      mode: "story",
      storyline: "Elena and Marco argue over who booked the last spa appointment.",
      durationSeconds: 30,
      quality: "draft",
      referenceAssetIds: refs,
      budgetUsd: 40,
    });
    const w = await runUntil(
      async () => ["completed", "failed", "paused"].includes(await movieStatus(movie.id)),
      { timeoutMs: 360_000 },
    );
    await w.stop();
    expect((await getMovie(movie.id))!.status).toBe("completed");

    // Each speaking character got an ElevenLabs voice: one designed, the rest from the library.
    const universe = await getOrCreateDefaultUniverse();
    const shots = await listShots(movie.id);
    const speakers = new Set(shots.flatMap((s) => s.spec.dialogue.map((d) => d.speaker)));
    const chars = (await listCharacters(universe.id)).filter((c) => speakers.has(c.code));
    expect(chars.length).toBeGreaterThan(0);
    expect(chars.every((c) => c.profile.voice.elevenlabs_voice_id)).toBe(true);
    const ids = chars.map((c) => c.profile.voice.elevenlabs_voice_id!);
    expect(new Set(ids).size).toBe(ids.length); // no two characters share a voice
    expect(ids.filter((v) => v.startsWith("mock-voice-")).length).toBe(1);
    expect(h.fake.stats().elevenlabs["save"]).toBeGreaterThanOrEqual(1);

    // Every dialogue line went through ElevenLabs and is in the ledger with a cost.
    const lines = shots.reduce((a, s) => a + s.spec.dialogue.length, 0);
    const speech = await sql()<
      { purpose_key: string; provider: string; status: string; confirmed_cost: number }[]
    >`select purpose_key, provider, status, confirmed_cost from predictions where movie_id = ${movie.id} and purpose = 'speech' and purpose_key like 'shot:%'`;
    expect(speech.length).toBeGreaterThanOrEqual(lines);
    expect(speech.every((r) => r.provider === "elevenlabs" && r.status === "succeeded")).toBe(true);
    expect(speech.every((r) => r.confirmed_cost > 0)).toBe(true);

    // Shots with dialogue were rendered from the recorded dialogue track (lip-sync).
    const renders = await sql()<
      { shot_id: string; input: Record<string, unknown> }[]
    >`select shot_id, input from predictions where movie_id = ${movie.id} and purpose = 'render'`;
    const talking = new Set(shots.filter((s) => s.spec.dialogue.length).map((s) => s.id));
    const talkingRenders = renders.filter((r) => talking.has(r.shot_id));
    expect(talkingRenders.length).toBeGreaterThan(0);
    expect(
      talkingRenders.every(
        (r) =>
          Array.isArray(r.input["reference_audios"]) &&
          String(r.input["prompt"]).includes("the recorded dialogue for this shot"),
      ),
    ).toBe(true);
  }, 600_000);

  it("never pays twice for the same line, and reuses a character's voice", async () => {
    const universe = await getOrCreateDefaultUniverse();
    const [c] = (await listCharacters(universe.id)).filter(
      (x) => x.profile.voice.elevenlabs_voice_id,
    );
    const before = h.fake.stats().elevenlabs["tts"] ?? 0;
    const opts = {
      model: "elevenlabs/eleven_multilingual_v2",
      voiceId: c!.profile.voice.elevenlabs_voice_id!,
      text: "Ciao, tesoro. Questa sera è perfetta.",
      role: "dialogue",
      purposeKey: "test:line:1",
      universeId: universe.id,
    };
    const a = await elevenSpeech(opts);
    const b = await elevenSpeech(opts);
    expect(b.id).toBe(a.id);
    expect((h.fake.stats().elevenlabs["tts"] ?? 0) - before).toBe(1);

    const designs = h.fake.stats().elevenlabs["design"] ?? 0;
    const again = await ensureElevenVoice(c!, {
      movieId: (await sql()<{ id: string }[]>`select id from movies limit 1`)[0]!.id,
      universeId: universe.id,
      taken: new Set(),
    });
    expect(again.voiceId).toBe(c!.profile.voice.elevenlabs_voice_id);
    expect(h.fake.stats().elevenlabs["design"] ?? 0).toBe(designs);
  });
});
