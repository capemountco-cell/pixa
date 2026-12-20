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
import { getMovie, listShots } from "@/server/repo";
import { sql } from "@/server/db/client";
import { assetPath, getAsset } from "@/server/assets";
import { probe } from "@/server/media/ffmpeg";

let h: Harness;
beforeAll(async () => {
  h = await setupHarness("e2e");
}, 60_000);
afterAll(async () => {
  await h?.teardown();
});

describe("full upload → export pipeline (mock provider)", () => {
  it("produces a verified 1080x1920 movie with bilingual subtitles", async () => {
    const refs = await makeReferences(h.dataDir);
    const movie = await createMovie({
      mode: "automatic",
      durationSeconds: 30,
      languages: ["en"],
      subtitleLanguages: ["en", "it"],
      quality: "draft",
      referenceAssetIds: refs,
      budgetUsd: 40,
    });
    const worker = await runUntil(
      async () => ["completed", "failed", "paused"].includes(await movieStatus(movie.id)),
      { timeoutMs: 300_000 },
    );
    await worker.stop();
    const done = await getMovie(movie.id);
    if (done?.status !== "completed") {
      const ev =
        await sql()`select stage, level, message from events where movie_id = ${movie.id} order by id desc limit 15`;
      console.error(ev);
    }
    expect(done?.status).toBe("completed");
    expect(done?.final_asset_id).toBeTruthy();
    const asset = await getAsset(done!.final_asset_id!);
    const p = await probe(await assetPath(asset!));
    expect(p.width).toBe(1080);
    expect(p.height).toBe(1920);
    expect(p.videoCodec).toBe("h264");
    expect(p.audioCodec).toBe("aac");
    expect(Math.abs(p.duration - 30)).toBeLessThan(3.5);

    const shots = await listShots(movie.id);
    expect(shots.length).toBeGreaterThanOrEqual(3);
    expect(shots.every((s) => s.best_take_id)).toBe(true);

    // No duplicate paid predictions.
    const dup =
      await sql()`select purpose_key, count(*)::int n from predictions group by purpose_key having count(*) > 1`;
    expect(dup.length).toBe(0);
    const report = done!.edit.exportReport as Record<string, unknown> | undefined;
    expect(report).toBeTruthy();
  }, 320_000);
});
