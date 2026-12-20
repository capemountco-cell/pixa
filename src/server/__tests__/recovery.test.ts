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
import { startWorker } from "@/server/worker";

let h: Harness;
beforeAll(async () => {
  process.env["MOCK_QC_FAIL_EVERY"] = "0";
  h = await setupHarness("recovery", { latencyScale: 0.4 });
}, 60_000);
afterAll(async () => h?.teardown());

describe("restart recovery", () => {
  it("resumes after a worker dies mid-render without duplicating paid predictions", async () => {
    const refs = await makeReferences(h.dataDir);
    const movie = await createMovie({
      mode: "automatic",
      durationSeconds: 20,
      quality: "draft",
      referenceAssetIds: refs,
      budgetUsd: 30,
    });

    // Worker A runs until video renders are in flight at the provider, then "crashes".
    const a = await startWorker({ workerId: "worker-a", pollMs: 100, leaseMs: 4000 });
    const deadline = Date.now() + 180_000;
    for (;;) {
      const [r] = await sql()<
        { n: number }[]
      >`select count(*)::int n from predictions where purpose = 'render' and status in ('starting','processing') and replicate_id is not null`;
      if (r!.n > 0) break;
      if (Date.now() > deadline) {
        console.error(
          JSON.stringify(
            await sql()`select level, message from events where movie_id = ${movie.id} order by id desc limit 10`,
          ),
        );
        throw new Error("renders never started");
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    await a.stop(); // leases stay held until they expire, exactly like a crashed process
    const inFlight = await sql()<
      { purpose_key: string; replicate_id: string }[]
    >`select purpose_key, replicate_id from predictions where status in ('starting','processing')`;
    expect(inFlight.length).toBeGreaterThan(0);
    const createdAtCrash = h.fake.stats().created;

    // Worker B (a fresh process in production) picks the expired leases up and finishes.
    const b = await runUntil(
      async () => ["completed", "failed", "paused"].includes(await movieStatus(movie.id)),
      { workerId: "worker-b", timeoutMs: 300_000 },
    );
    await b.stop();
    expect((await getMovie(movie.id))!.status).toBe("completed");

    // The in-flight predictions were adopted, not resubmitted.
    for (const p of inFlight) {
      const [row] = await sql()<
        { replicate_id: string; status: string }[]
      >`select replicate_id, status from predictions where purpose_key = ${p.purpose_key}`;
      expect(row!.replicate_id).toBe(p.replicate_id);
      expect(row!.status).toBe("succeeded");
    }
    const n = (
      await sql()<
        { n: number }[]
      >`select count(*)::int n from predictions where replicate_id is not null`
    )[0]!.n;
    expect(h.fake.stats().created).toBe(n); // one provider prediction per ledger row, ever
    expect(h.fake.stats().created).toBeGreaterThan(createdAtCrash);
    const shots = await listShots(movie.id);
    expect(shots.every((s) => s.best_take_id)).toBe(true);
  }, 360_000);
});
