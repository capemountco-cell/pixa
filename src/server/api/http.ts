import { ZodError } from "zod";

import { ensureMigrated } from "../db/client";
import { addSetCookie, deviceCookie, deviceSecret, newDeviceSecret, ownerIdFor } from "../device";
import { BudgetExceededError } from "../predictions";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(
    JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? Number(v) : v)),
    {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...headers,
      },
    },
  );
}

export async function readJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new HttpError(400, "Request body must be JSON");
  }
}

/** Wrap a handler: migrations, consistent error responses, no stack traces or secrets leaked. */
export interface HandlerCtx {
  request: Request;
  params: { id: string; shotId: string; _splat?: string };
  /** The calling device's owner id (see server/device.ts). */
  owner: string;
}

export function handle(
  fn: (ctx: HandlerCtx) => Promise<Response>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- router supplies a per-route ctx type
): (ctx: any) => Promise<Response> {
  return async (ctx: Omit<HandlerCtx, "owner">) => {
    // The server entry gives every request a device secret; a request that somehow
    // arrives without one gets a new one here.
    let secret = deviceSecret(ctx.request);
    let setCookie: string | null = null;
    if (!secret) {
      secret = newDeviceSecret();
      setCookie = deviceCookie(secret, ctx.request);
    }
    const res = await run({ ...ctx, owner: ownerIdFor(secret) });
    return setCookie ? addSetCookie(res, setCookie) : res;
  };
  async function run(ctx: HandlerCtx): Promise<Response> {
    try {
      await ensureMigrated();
      return await fn(ctx);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      if (e instanceof ZodError)
        return json(
          {
            error: "Invalid request",
            issues: e.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
          },
          400,
        );
      if (e instanceof BudgetExceededError) return json({ error: e.message }, 402);
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[api]", e);
      // Business-rule errors thrown by the services are safe to show; redact anything token-like.
      return json({ error: msg.replace(/r8_[A-Za-z0-9]+/g, "r8_***") }, 500);
    }
  }
}

export function notFound(what = "Not found"): never {
  throw new HttpError(404, what);
}
