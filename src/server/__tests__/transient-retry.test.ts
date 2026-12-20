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
import { isTransientProviderError } from "@/server/predictions";
import { sql } from "@/server/db/client";

let h: Harness;
beforeAll(async () => {
  // The first two language-model predictions fail with Replicate's "please retry" error.
  h = await setupHarness("transient", { latencyScale: 0.3, interruptFirstLlmCalls: 2 });
}, 60_000);
afterAll(async () => h?.teardown());

describe("transient provider failures", () => {
  it("recognizes errors that ask for a retry", () => {
    expect(isTransientProviderError("Prediction interrupted; please retry (code: PA)")).toBe(true);
    expect(isTransientProviderError("E005: content filter rejected the request")).toBe(false);
  });

  it("sends the prediction again instead of failing the movie", async () => {
    const refs = await makeReferences(h.dataDir);
    const movie = await createMovie({
      mode: "story",
      storyline: "Elena lights a candle and smiles.",
      durationSeconds: 15,
      quality: "draft",
      previewBeforeRender: true,
      referenceAssetIds: refs,
      budgetUsd: 30,
    });
    const w = await runUntil(
      async () =>
        ["awaiting_approval", "completed", "failed", "paused"].includes(
          await movieStatus(movie.id),
        ),
      { timeoutMs: 240_000 },
    );
    await w.stop();
    expect(await movieStatus(movie.id)).toBe("awaiting_approval");
    const rows = await sql()<{ purpose_key: string; status: string }[]>`
      select purpose_key, status from predictions where purpose_key like '%#retry%' order by purpose_key`;
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.status === "failed")).toBe(true);
    // Each retired attempt has a succeeded successor under the original key.
    for (const r of rows) {
      const base = r.purpose_key.replace(/#retry\d+$/, "");
      const [ok] = await sql()<{ status: string }[]>`
        select status from predictions where purpose_key = ${base}`;
      expect(ok?.status).toBe("succeeded");
    }
  }, 300_000);
});
