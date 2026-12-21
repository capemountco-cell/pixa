import { createHash, randomBytes } from "node:crypto";

/**
 * Anonymous per-device ownership. Every browser gets a random 256-bit secret in an
 * HttpOnly cookie on its first request; movies, uploads and media belong to the
 * device that made them. The database stores only a hash of the secret, so a copy
 * of the database cannot be turned back into anyone's cookie.
 */

export const DEVICE_COOKIE = "pixa_device";
const TWO_YEARS = 60 * 60 * 24 * 730;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

export function newDeviceSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** The device secret in a request's cookies, if it has a well-formed one. */
export function deviceSecret(request: Request): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== DEVICE_COOKIE) continue;
    const v = part.slice(i + 1).trim();
    if (SECRET_RE.test(v)) return v; // a malformed value is skipped, not trusted
  }
  return null;
}

/** The owner id stored in the database for a device secret. */
export function ownerIdFor(secret: string): string {
  return `dev_${createHash("sha256").update(secret).digest("hex").slice(0, 40)}`;
}

function isHttps(request: Request): boolean {
  if (request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https") return true;
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function deviceCookie(secret: string, request: Request): string {
  return [
    `${DEVICE_COOKIE}=${secret}`,
    "Path=/",
    `Max-Age=${TWO_YEARS}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(isHttps(request) ? ["Secure"] : []),
  ].join("; ");
}

/**
 * Make sure a request carries a device secret. A request without one gets a fresh
 * secret added to its own cookie header, so the handlers serving it already see it,
 * and the returned Set-Cookie value stores it in the browser.
 */
export function withDevice(request: Request): { request: Request; setCookie: string | null } {
  if (deviceSecret(request)) return { request, setCookie: null };
  const secret = newDeviceSecret();
  const headers = new Headers(request.headers);
  const prior = headers.get("cookie");
  headers.set(
    "cookie",
    prior ? `${prior}; ${DEVICE_COOKIE}=${secret}` : `${DEVICE_COOKIE}=${secret}`,
  );
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    signal: request.signal,
    redirect: request.redirect,
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
    init.duplex = "half";
  }
  return { request: new Request(request.url, init), setCookie: deviceCookie(secret, request) };
}

/** Add a Set-Cookie header to a response, copying it when its headers are immutable. */
export function addSetCookie(response: Response, setCookie: string): Response {
  try {
    response.headers.append("set-cookie", setCookie);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.append("set-cookie", setCookie);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}
