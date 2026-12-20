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
import { getMovie, listShots, listTakes } from "@/server/repo";
import { sql } from "@/server/db/client";

let h: Harness;
beforeAll(async () => {
  // Every 2nd shot fails QC on its first take; every 3rd distinct render fails at the provider.
  process.env["MOCK_QC_FAIL_EVERY"] = "2";
  h = await setupHarness("regen", { failFirstRenderEvery: 3 });
}, 60_000);
afterAll(async () => h?.teardown());

describe("failed-scene regeneration", () => {
  it("regenerates only failing shots, keeps the best take and finishes the movie", async () => {
    const refs = await makeReferences(h.dataDir);
    const movie = await createMovie({
      mode: "story",
      storyline: "Elena plans an anniversary dessert; Marco suspects a rival.",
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
    const m = (await getMovie(movie.id))!;
    if (m.status !== "completed")
      console.error(
        await sql()`select level, message from events where movie_id = ${movie.id} order by id desc limit 15`,
      );
    expect(m.status).toBe("completed");

    const shots = await listShots(movie.id);
    const retried = shots.filter((s) => s.attempts > 1);
    const firstTry = shots.filter((s) => s.attempts === 1);
    expect(retried.length).toBeGreaterThan(0);
    expect(firstTry.length).toBeGreaterThan(0); // the whole movie was not regenerated
    for (const s of retried) {
      const takes = await listTakes(s.id);
      const best = takes.find((t) => t.id === s.best_take_id)!;
      expect(best).toBeTruthy();
      const scored = takes.filter((t) => t.score !== null);
      expect(best.score).toBe(Math.max(...scored.map((t) => t.score!)));
      expect(s.attempts).toBeLessThanOrEqual(1 + 2); // max retries respected
    }
    const failedRenders =
      await sql()`select count(*)::int n from predictions where purpose = 'render' and status = 'failed'`;
    expect(Number(failedRenders[0]!["n"])).toBeGreaterThan(0);
  }, 400_000);
});
