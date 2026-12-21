// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { setupHarness, makeReferences, type Harness } from "@/test/server-harness";
import {
  addSetCookie,
  DEVICE_COOKIE,
  deviceSecret,
  newDeviceSecret,
  ownerIdFor,
  withDevice,
} from "@/server/device";
import { handle, json } from "@/server/api/http";
import {
  listAssets,
  listMovies,
  queueOverview,
  serveMedia,
  startMovie,
  uploadFiles,
  usage,
} from "@/server/api/studio";
import {
  canSeeAsset,
  createClaimToken,
  redeemClaimToken,
  requireMovieOwner,
} from "@/server/ownership";
import { getAsset } from "@/server/assets";
import { createMovie } from "@/server/pipeline/orchestrator";
import { sql } from "@/server/db/client";

let h: Harness;
beforeAll(async () => {
  h = await setupHarness("owners");
}, 60_000);
afterAll(async () => h?.teardown());

const A = ownerIdFor(newDeviceSecret());
const B = ownerIdFor(newDeviceSecret());

describe("device ids", () => {
  it("gives a request without a device cookie a new one, and keeps an existing one", () => {
    const first = withDevice(new Request("https://pixa.test/api/movies"));
    const secret = deviceSecret(first.request)!;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.setCookie).toContain(`${DEVICE_COOKIE}=${secret}`);
    expect(first.setCookie).toMatch(/HttpOnly/);
    expect(first.setCookie).toMatch(/SameSite=Lax/);
    expect(first.setCookie).toMatch(/Secure/);
    const again = withDevice(
      new Request("https://pixa.test/", {
        headers: { cookie: `theme=dark; ${DEVICE_COOKIE}=${secret}` },
      }),
    );
    expect(again.setCookie).toBeNull();
    expect(deviceSecret(again.request)).toBe(secret);
  });

  it("never trusts a malformed device cookie", () => {
    const r = withDevice(
      new Request("http://x/", { headers: { cookie: `${DEVICE_COOKIE}=admin` } }),
    );
    expect(r.setCookie).not.toBeNull();
    expect(r.setCookie).not.toMatch(/Secure/); // plain http
    expect(deviceSecret(r.request)).not.toBe("admin");
  });

  it("stores only a hash of the secret, different per device", () => {
    const s = newDeviceSecret();
    expect(ownerIdFor(s)).toMatch(/^dev_[0-9a-f]{40}$/);
    expect(ownerIdFor(s)).not.toContain(s);
    expect(ownerIdFor(s)).toBe(ownerIdFor(s));
    expect(A).not.toBe(B);
  });

  it("hands API handlers the caller's owner id and sets the cookie when missing", async () => {
    const seen: string[] = [];
    const h1 = handle(async ({ owner }) => {
      seen.push(owner);
      return json({ ok: true });
    });
    const secret = newDeviceSecret();
    const res = await h1({
      request: new Request("http://x/api", { headers: { cookie: `${DEVICE_COOKIE}=${secret}` } }),
      params: {},
    });
    expect(seen[0]).toBe(ownerIdFor(secret));
    expect(res.headers.get("set-cookie")).toBeNull();
    const res2 = await h1({ request: new Request("http://x/api"), params: {} });
    expect(res2.headers.get("set-cookie")).toContain(DEVICE_COOKIE);
    expect(addSetCookie(new Response("x"), "a=b").headers.get("set-cookie")).toBe("a=b");
  });
});

async function upload(owner: string, name: string): Promise<string> {
  const form = new FormData();
  form.append("role", "reference");
  const bytes = await import("node:fs/promises").then(async (fs) =>
    fs.readFile(await import("node:path").then((p) => p.join(h.dataDir, "fixtures", "char0.jpg"))),
  );
  form.append("files", new File([bytes], name, { type: "image/jpeg" }));
  const [a] = await uploadFiles(
    new Request("http://x/api/uploads", { method: "POST", body: form }),
    owner,
  );
  return a!.id;
}

describe("each device sees only its own movies and files", () => {
  it("keeps movies, uploads, media, queue and spend private to the device", async () => {
    await makeReferences(h.dataDir); // writes the fixture images
    const aPhoto = await upload(A, "a.jpg");
    const bPhoto = await upload(B, "b.jpg");
    // The same picture uploaded by two devices is two files, one each.
    expect(aPhoto).not.toBe(bPhoto);

    const cast = (photo: string) => [
      { name: "Jinx", sex: "male", looks: "grey cat", personality: "", photoAssetIds: [photo] },
    ];
    const base = {
      mode: "story",
      storyline: "x",
      durationSeconds: 15,
      quality: "draft",
      budgetUsd: 30,
    };
    const { id: aMovie } = await startMovie({ ...base, cast: cast(aPhoto) }, A);

    // B cannot build a movie from A's photo.
    await expect(startMovie({ ...base, cast: cast(aPhoto) }, B)).rejects.toThrow(/Unknown file/);

    expect((await listMovies(A)).map((m) => m.id)).toEqual([aMovie]);
    expect(await listMovies(B)).toEqual([]);
    await expect(requireMovieOwner(aMovie, A)).resolves.toBeUndefined();
    await expect(requireMovieOwner(aMovie, B)).rejects.toThrow(/not found/);

    const aAsset = (await getAsset(aPhoto))!;
    expect(await canSeeAsset(aAsset, A)).toBe(true);
    expect(await canSeeAsset(aAsset, B)).toBe(false);
    const res = await serveMedia(aPhoto, new Request("http://x/"), A);
    expect(res.status).toBe(200);
    await expect(serveMedia(aPhoto, new Request("http://x/"), B)).rejects.toThrow(/Not found/);

    // Anything A's movie makes is A's: a generated file tied to the movie.
    await sql()`insert into assets (movie_id, kind, role, filename, storage_key, mime, bytes, sha256)
      select ${aMovie}, kind, 'frame', 'f.jpg', storage_key, mime, bytes, sha256 || 'x' from assets where id = ${aPhoto}`;
    const [made] = await sql()<
      { id: string }[]
    >`select id from assets where movie_id = ${aMovie} and role = 'frame'`;
    expect(await canSeeAsset((await getAsset(made!.id))!, A)).toBe(true);
    expect(await canSeeAsset((await getAsset(made!.id))!, B)).toBe(false);

    expect((await listAssets({}, A)).map((a) => a!.id)).toEqual(
      expect.arrayContaining([aPhoto, made!.id]),
    );
    expect((await listAssets({}, B)).map((a) => a!.id)).toEqual([bPhoto]);
    expect((await queueOverview(B)).jobs).toEqual([]);
    expect((await queueOverview(A)).jobs.length).toBeGreaterThan(0);
    expect((await usage(B)).movies).toEqual([]);
  });

  it("lets a one-time claim link adopt movies made before devices", async () => {
    const old = await createMovie({
      mode: "story",
      storyline: "old",
      durationSeconds: 15,
      quality: "draft",
      budgetUsd: 30,
    });
    expect((await listMovies(B)).map((m) => m.id)).not.toContain(old.id);
    const token = await createClaimToken();
    const r = await redeemClaimToken(token, B);
    expect(r.movies).toBeGreaterThanOrEqual(1);
    expect((await listMovies(B)).map((m) => m.id)).toContain(old.id);
    await expect(redeemClaimToken(token, A)).rejects.toThrow(/not valid/);
    await expect(redeemClaimToken("nope", A)).rejects.toThrow(/not valid/);
  });
});
