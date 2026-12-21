import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";

import { getConfig } from "./config";

/**
 * Durable object storage. The default driver stores objects under PIXA_DATA_DIR
 * (mount a persistent volume there in production). Keys are immutable: an object
 * is never overwritten, so a key can be cached and served forever.
 */
export interface ObjectStorage {
  put(key: string, data: Buffer | Uint8Array): Promise<void>;
  putFile(key: string, sourcePath: string): Promise<void>;
  /** Absolute local path for tools such as FFmpeg. */
  localPath(key: string): Promise<string>;
  exists(key: string): Promise<boolean>;
  size(key: string): Promise<number>;
  stream(key: string, range?: { start: number; end: number }): Readable;
  remove(key: string): Promise<void>;
}

class LocalStorage implements ObjectStorage {
  constructor(private root: string) {}

  private abs(key: string): string {
    const p = path.resolve(this.root, "objects", key);
    if (!p.startsWith(path.resolve(this.root, "objects") + path.sep)) {
      throw new Error(`Invalid storage key: ${key}`);
    }
    return p;
  }

  async put(key: string, data: Buffer | Uint8Array): Promise<void> {
    const p = this.abs(key);
    await fs.mkdir(path.dirname(p), { recursive: true });
    const tmp = `${p}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, p);
  }

  async putFile(key: string, sourcePath: string): Promise<void> {
    const p = this.abs(key);
    await fs.mkdir(path.dirname(p), { recursive: true });
    const tmp = `${p}.${randomUUID()}.tmp`;
    await fs.copyFile(sourcePath, tmp);
    await fs.rename(tmp, p);
  }

  async localPath(key: string): Promise<string> {
    return this.abs(key);
  }

  async exists(key: string): Promise<boolean> {
    try {
      await fs.access(this.abs(key));
      return true;
    } catch {
      return false;
    }
  }

  async size(key: string): Promise<number> {
    return (await fs.stat(this.abs(key))).size;
  }

  stream(key: string, range?: { start: number; end: number }): Readable {
    return createReadStream(this.abs(key), range ? { start: range.start, end: range.end } : {});
  }

  async remove(key: string): Promise<void> {
    await fs.rm(this.abs(key), { force: true });
  }
}

let storageInstance: ObjectStorage | undefined;

export function storage(): ObjectStorage {
  if (!storageInstance) storageInstance = new LocalStorage(getConfig().dataDir);
  return storageInstance;
}

export function resetStorageForTests(): void {
  storageInstance = undefined;
}

/** Scratch directory for intermediate render files; cleaned by callers. */
export async function workDir(...parts: string[]): Promise<string> {
  const dir = path.join(getConfig().dataDir, "work", ...parts);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export async function sha256File(p: string): Promise<string> {
  const h = createHash("sha256");
  await pipeline(createReadStream(p), h);
  return h.digest("hex");
}

export function sha256(data: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Download a URL straight to a local file (used for temporary provider outputs). */
export async function downloadToFile(
  url: string,
  dest: string,
  headers: Record<string, string> = {},
): Promise<void> {
  if (url.startsWith("data:")) {
    const comma = url.indexOf(",");
    const meta = url.slice(5, comma);
    const payload = url.slice(comma + 1);
    const buf = meta.endsWith(";base64")
      ? Buffer.from(payload, "base64")
      : Buffer.from(decodeURIComponent(payload));
    await fs.writeFile(dest, buf);
    return;
  }
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { headers });
      if (!res.ok || !res.body) throw new Error(`Download failed ${res.status} for ${url}`);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.part`;
      const fh = await fs.open(tmp, "w");
      try {
        await pipeline(Readable.fromWeb(res.body as never), fh.createWriteStream());
      } finally {
        await fh.close().catch(() => {});
      }
      await fs.rename(tmp, dest);
      return;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
  throw lastErr;
}
