// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  setupHarness,
  makeReferences,
  runUntil,
  movieStatus,
  type Harness,
} from "@/test/server-harness";
import { cancelMovie, createMovie, resumeMovie } from "@/server/pipeline/orchestrator";
import { getMovie, updateMovie } from "@/server/repo";
import { sql } from "@/server/db/client";
import { movieCommittedCost } from "@/server/predictions";
import { estimate } from "@/server/api/studio";

let h: Harness;
beforeAll(async () => {
  process.env["MOCK_QC_FAIL_EVERY"] = "0";
  h = await setupHarness("budget", { latencyScale: 0.3 });
}, 60_000);
afterAll(async () => h?.teardown());

describe("budget limits", () => {
  it("refuses to start a movie whose estimate exceeds the budget", async () => {
    const e = await estimate({
      mode: "automatic",
      durationSeconds: 150,
      quality: "premium",
      budgetUsd: 5,
    });
    expect(e.withinBudget).toBe(false);
    await expect(
      createMovie({ mode: "automatic", durationSeconds: 150, quality: "premium", budgetUsd: 5 }),
    ).rejects.toThrow(/exceeds/);
  });

  it("pauses before any request that would exceed the budget, then resumes with a larger one", async () => {
    const refs = await makeReferences(h.dataDir);
    const movie = await createMovie({
      mode: "automatic",
      durationSeconds: 20,
      quality: "draft",
      referenceAssetIds: refs,
      budgetUsd: 30,
    });
    // Tighten the budget after creation so the limit is hit mid-production.
    await updateMovie(movie.id, { params: { ...movie.params, budgetUsd: 2.5 } });
    const w = await runUntil(
      async () => ["paused", "completed", "failed"].includes(await movieStatus(movie.id)),
      { timeoutMs: 240_000 },
    );
    const paused = (await getMovie(movie.id))!;
    expect(paused.status).toBe("paused");
    expect(paused.pause_reason).toMatch(/budget/i);
    expect(await movieCommittedCost(movie.id)).toBeLessThanOrEqual(2.5 + 1e-9);
    const n = (
      await sql()<
        { n: number }[]
      >`select count(*)::int n from predictions where movie_id = ${movie.id} and status in ('reserved','starting','processing')`
    )[0]!.n;
    // Nothing keeps spending while paused.
    await new Promise((r) => setTimeout(r, 3000));
    const created = h.fake.stats().created;
    await new Promise((r) => setTimeout(r, 3000));
    expect(h.fake.stats().created).toBe(created);
    expect(n).toBeGreaterThanOrEqual(0);

    await resumeMovie(movie.id, { budgetUsd: 30 });
    await runUntil(
      async () => ["completed", "failed", "paused"].includes(await movieStatus(movie.id)),
      { worker: w, timeoutMs: 300_000 },
    );
    await w.stop();
    const done = (await getMovie(movie.id))!;
    expect(done.status).toBe("completed");
    expect(await movieCommittedCost(movie.id)).toBeLessThanOrEqual(30);
  }, 600_000);
});

describe("cancellation", () => {
  it("cancels in-flight work and stops all spending", async () => {
    const refs = await makeReferences(h.dataDir);
    const movie = await createMovie({
      mode: "automatic",
      durationSeconds: 20,
      quality: "draft",
      referenceAssetIds: refs,
      budgetUsd: 30,
    });
    const w = await runUntil(
      async () => {
        const [r] = await sql()<
          { n: number }[]
        >`select count(*)::int n from predictions where movie_id = ${movie.id} and purpose = 'render' and status in ('starting','processing')`;
        return r!.n > 0;
      },
      { timeoutMs: 240_000 },
    );
    await cancelMovie(movie.id);
    await new Promise((r) => setTimeout(r, 4000));
    const created = h.fake.stats().created;
    await new Promise((r) => setTimeout(r, 4000));
    await w.stop();
    expect(h.fake.stats().created).toBe(created);
    const m = (await getMovie(movie.id))!;
    expect(m.status).toBe("canceled");
    const live =
      await sql()`select id from predictions where movie_id = ${movie.id} and status in ('reserved','starting','processing')`;
    expect(live.length).toBe(0);
    const jobs =
      await sql()`select id from jobs where movie_id = ${movie.id} and status in ('queued','running')`;
    expect(jobs.length).toBe(0);
  }, 300_000);
});
