import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";

import { setConfigForTests } from "@/server/config";
import { closeDb, db } from "@/server/db/client";
import { startFakeReplicate, type FakeReplicate } from "@/server/mock/fake-replicate";
import { resetReplicateForTests } from "@/server/replicate/client";
import { clearPricingMemo } from "@/server/replicate/pricing";
import { clearSchemaMemo } from "@/server/replicate/schema-registry";
import { resetStorageForTests } from "@/server/storage";
import { createAssetFromFile } from "@/server/assets";
import { ffmpeg } from "@/server/media/ffmpeg";
import { saveSettings } from "@/server/settings";
import { startWorker, type WorkerHandle } from "@/server/worker";
import { getMovie } from "@/server/repo";

export const TEST_DB_ADMIN =
  process.env["TEST_DATABASE_ADMIN_URL"] ?? "postgres://postgres@127.0.0.1:5433/postgres";

export interface Harness {
  dataDir: string;
  fake: FakeReplicate;
  dbName: string;
  teardown: () => Promise<void>;
}

/** Fresh database + data dir + fake Replicate for one test file. */
export async function setupHarness(
  name: string,
  fakeOpts: {
    failFirstRenderEvery?: number;
    latencyScale?: number;
    interruptFirstLlmCalls?: number;
  } = {},
): Promise<Harness> {
  const dbName = `pixa_t_${name}_${process.pid}`.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  const admin = postgres(TEST_DB_ADMIN, { max: 1, onnotice: () => {} });
  await admin.unsafe(`drop database if exists ${dbName} with (force)`);
  await admin.unsafe(`create database ${dbName}`);
  await admin.end();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), `pixa-${name}-`));
  const fake = await startFakeReplicate({
    port: 0,
    dataDir,
    latencyScale: fakeOpts.latencyScale ?? 0.05,
    failFirstRenderEvery: fakeOpts.failFirstRenderEvery ?? 0,
    interruptFirstLlmCalls: fakeOpts.interruptFirstLlmCalls ?? 0,
  });
  await closeDb();
  setConfigForTests({
    databaseUrl: TEST_DB_ADMIN.replace(/\/[^/]+$/, `/${dbName}`),
    dataDir,
    providerMode: "mock",
    replicateApiBase: fake.url,
    replicateApiToken: "mock-token",
    publicBaseUrl: undefined,
    replicateWebhookSecret: fake.secret,
  });
  resetReplicateForTests();
  resetStorageForTests();
  clearSchemaMemo();
  clearPricingMemo();
  process.env["PIXA_X264_PRESET"] = "ultrafast";
  process.env["PIXA_LOG_STDOUT"] = process.env["PIXA_LOG_STDOUT"] ?? "0";
  await db();
  // Pipeline tests run straight through; the preview gate has its own test.
  await saveSettings({
    production: { renderConcurrency: 3, maxRetriesPerShot: 2, previewBeforeRender: false },
  });
  return {
    dataDir,
    fake,
    dbName,
    teardown: async () => {
      await fake.close();
      await closeDb();
      await fs.rm(dataDir, { recursive: true, force: true });
      const a = postgres(TEST_DB_ADMIN, { max: 1, onnotice: () => {} });
      await a.unsafe(`drop database if exists ${dbName} with (force)`);
      await a.end();
    },
  };
}

/** Synthetic reference material (no user assets are committed to the repo). */
export async function makeReferences(dataDir: string): Promise<string[]> {
  const dir = path.join(dataDir, "fixtures");
  await fs.mkdir(dir, { recursive: true });
  const ids: string[] = [];
  const colors = ["0xC9A14A", "0x2B2F4A", "0xE8C9C0"];
  for (const [i, c] of colors.entries()) {
    const f = path.join(dir, `char${i}.jpg`);
    await ffmpeg([
      "-f",
      "lavfi",
      "-i",
      `color=c=${c}:s=720x1280`,
      "-vf",
      `drawbox=x=200:y=300:w=320:h=420:color=white@0.6:t=fill`,
      "-frames:v",
      "1",
      f,
    ]);
    ids.push(
      (
        await createAssetFromFile({
          filePath: f,
          filename: `character-${i}.jpg`,
          role: "reference",
        })
      ).id,
    );
  }
  // A reference "movie": three hard cuts with a dialogue-like tone.
  const v = path.join(dir, "reference.mp4");
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=360x640:d=2",
    "-f",
    "lavfi",
    "-i",
    "color=c=green:s=360x640:d=2",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=360x640:d=2",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc='between(t,0.5,1.8)*0.4*sin(2*PI*220*t)+between(t,3,4.5)*0.4*sin(2*PI*300*t)':s=48000:d=6",
    "-filter_complex",
    "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
    "-map",
    "[v]",
    "-map",
    "3:a",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    v,
  ]);
  ids.push(
    (await createAssetFromFile({ filePath: v, filename: "reference-movie.mp4", role: "reference" }))
      .id,
  );
  const md = path.join(dir, "framework.md");
  await fs.writeFile(
    md,
    "# Production framework\n\nHook in 3 seconds. Misunderstanding, escalation, twist, punchline.\n",
  );
  ids.push(
    (
      await createAssetFromFile({
        filePath: md,
        filename: "Seedance_Animated_Short_Film_Generator.md",
        role: "reference",
      })
    ).id,
  );
  return ids;
}

export async function runUntil(
  predicate: () => Promise<boolean>,
  opts: { timeoutMs?: number; workerId?: string; worker?: WorkerHandle } = {},
): Promise<WorkerHandle> {
  const worker =
    opts.worker ??
    (await startWorker({ workerId: opts.workerId ?? "test-worker", pollMs: 100, leaseMs: 4000 }));
  const deadline = Date.now() + (opts.timeoutMs ?? 240_000);
  while (Date.now() < deadline) {
    if (await predicate()) return worker;
    await new Promise((r) => setTimeout(r, 250));
  }
  await worker.stop();
  throw new Error("Timed out waiting for condition");
}

export async function movieStatus(id: string): Promise<string> {
  return (await getMovie(id))?.status ?? "missing";
}
