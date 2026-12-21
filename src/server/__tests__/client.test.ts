import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeReplicate, type FakeReplicate } from "@/server/mock/fake-replicate";
import { ReplicateClient, resetCommunityVersionCache } from "@/server/replicate/client";

describe("ReplicateClient model endpoints", () => {
  let fake: FakeReplicate;
  let client: ReplicateClient;

  beforeAll(async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pixa-client-"));
    fake = await startFakeReplicate({ port: 0, dataDir: dir, latencyScale: 0 });
    client = new ReplicateClient(fake.url, "test-token");
    resetCommunityVersionCache();
  });
  afterAll(async () => {
    await fake.close();
  });

  it("creates official-model predictions through the model endpoint", async () => {
    const p = await client.createPrediction("bytedance/seedance-2.5", {
      prompt: "a candle",
      duration: 4,
    });
    expect(p.id).toBeTruthy();
  });

  it("falls back to the version endpoint for community models, once per model", async () => {
    const before = fake.stats().created;
    const p1 = await client.createPrediction("openai/whisper", { audio: "https://x/a.wav" });
    const p2 = await client.createPrediction("openai/whisper", { audio: "https://x/b.wav" });
    expect(p1.id).not.toEqual(p2.id);
    expect(p1.version).toMatch(/^mock-/);
    // The rejected official-endpoint call must not have created a (paid) prediction.
    expect(fake.stats().created - before).toBe(2);
  });
});
