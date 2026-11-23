import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { canonicalVisitorIP } from "./gateway-assertions";

export const OPERATOR_ACCESS_COOKIE = "__Host-portfolio-operator";
const COOKIE_TTL_SECONDS = 15 * 60;
const MAX_FORM_BYTES = 1024;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILURES = 5;
const MAX_RATE_KEYS = 1024;
const ACCESS_DENIED = { detail: "The AI Portfolio Assistant is temporarily unavailable." };

type Environment = {
  OPERATOR_CHAT_ACCESS_MODE?: string;
  OPERATOR_CHAT_ACCESS_SECRET?: string;
  APP_ORIGIN?: string;
  VERCEL?: string;
  VERCEL_ENV?: string;
  NODE_ENV?: string;
};

type Dependencies = {
  readEnvironment: () => Environment;
  now?: () => number;
};

type Policy = { mode: "operator" | "public"; secret?: Buffer };
type FailureBucket = { startedAt: number; failures: number; touchedAt: number };

function policy(environment: Environment): Policy | null {
  const mode = environment.OPERATOR_CHAT_ACCESS_MODE ?? "operator";
  if (mode === "public") return { mode };
  if (mode !== "operator") return null;
  const value = environment.OPERATOR_CHAT_ACCESS_SECRET;
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  try {
    const secret = Buffer.from(value, "base64url");
    if (secret.length !== 32 || secret.toString("base64url") !== value) return null;
    return { mode, secret };
  } catch {
    return null;
  }
}

function operatorCookieValue(secret: Buffer, expires: number) {
  const payload = `v1.${expires}`;
  const signature = createHmac("sha256", secret)
    .update("portfolio-operator-chat-cookie-v1\0", "utf8")
    .update(payload, "ascii")
    .digest("base64url");
  return `${payload}.${signature}`;
}

function requestCookie(request: Request): string | null {
  const header = request.headers.get("cookie");
  if (!header || header.length > 4096) return null;
  const matches = header.split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(`${OPERATOR_ACCESS_COOKIE}=`));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(OPERATOR_ACCESS_COOKIE.length + 1);
  return value.length <= 128 ? value : null;
}

function validCookie(value: string | null, secret: Buffer, nowSeconds: number): boolean {
  if (!value) return false;
  const match = /^(v1)\.(0|[1-9][0-9]{0,11})\.([A-Za-z0-9_-]{43})$/.exec(value);
  let supplied = Buffer.alloc(32);
  let syntacticallyValid = false;
  if (match) {
    const expires = Number(match[2]);
    const decoded = Buffer.from(match[3], "base64url");
    syntacticallyValid = Number.isSafeInteger(expires) && expires > nowSeconds &&
      expires <= nowSeconds + COOKIE_TTL_SECONDS && decoded.length === 32 &&
      decoded.toString("base64url") === match[3];
    if (decoded.length === 32) supplied = decoded;
  }
  const expectedValue = match ? operatorCookieValue(secret, Number(match[2])).split(".")[2] : "";
  const expected = Buffer.from(expectedValue, "base64url");
  const equal = timingSafeEqual(supplied, expected.length === 32 ? expected : Buffer.alloc(32));
  return syntacticallyValid && equal;
}

function strictOrigin(value: string | undefined): string | null {
  if (!value || /[\s\\?#]/.test(value) || !/^https:\/\/[^/?#\s\\]+\/?$/.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function sameOriginForm(request: Request, environment: Environment): boolean {
  const expected = strictOrigin(environment.APP_ORIGIN);
  let actual: URL;
  try { actual = new URL(request.url); } catch { return false; }
  if (!expected || actual.protocol !== "https:" || actual.origin !== expected ||
    actual.pathname !== "/api/operator-chat-access" || actual.search || actual.hash ||
    request.headers.get("origin") !== expected) return false;
  const site = request.headers.get("sec-fetch-site");
  const mode = request.headers.get("sec-fetch-mode");
  const destination = request.headers.get("sec-fetch-dest");
  return (site === null || site === "same-origin") &&
    (mode === null || mode === "navigate" || mode === "same-origin") &&
    (destination === null || destination === "document" || destination === "empty");
}

function rateLimitKey(request: Request, environment: Environment, secret: Buffer): string | null {
  if (environment.VERCEL !== "1" || environment.VERCEL_ENV !== "production" ||
    environment.NODE_ENV !== "production") return null;
  const raw = request.headers.get("x-vercel-forwarded-for");
  if (!raw || raw !== raw.trim()) return null;
  try {
    const address = canonicalVisitorIP(raw);
    for (const name of ["x-forwarded-for", "x-real-ip"]) {
      const alias = request.headers.get(name);
      if (alias !== null && (alias !== alias.trim() || canonicalVisitorIP(alias) !== address)) return null;
    }
    return createHmac("sha256", secret).update("operator-access-rate-v1\0", "utf8")
      .update(address, "ascii").digest("hex");
  } catch {
    return null;
  }
}

async function readBoundedBody(request: Request): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^(0|[1-9][0-9]{0,4})$/.test(declared) || Number(declared) > MAX_FORM_BYTES)) {
    throw new Error();
  }
  const reader = request.body?.getReader();
  if (!reader) throw new Error();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error()), 5000);
  });
  try {
    while (true) {
      const part = await Promise.race([reader.read(), timeout]);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_FORM_BYTES) throw new Error();
      chunks.push(part.value);
    }
    if (declared !== null && size !== Number(declared)) throw new Error();
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
    return result;
  } catch {
    void reader.cancel().catch(() => {});
    throw new Error();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    reader.releaseLock();
  }
}

function securityHeaders(extra: HeadersInit = {}): Headers {
  const headers = new Headers(extra);
  headers.set("Cache-Control", "no-store");
  headers.set("Pragma", "no-cache");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}

function failure(status: number, detail: string): Response {
  return Response.json({ detail }, { status, headers: securityHeaders() });
}

export function createOperatorTestAccess(dependencies: Dependencies) {
  const failures = new Map<string, FailureBucket>();
  const now = dependencies.now ?? Date.now;

  function authorized(request: Request): boolean {
    const current = policy(dependencies.readEnvironment());
    if (current?.mode === "public") return true;
    if (!current?.secret) return false;
    const milliseconds = now();
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) return false;
    return validCookie(requestCookie(request), current.secret, Math.floor(milliseconds / 1000));
  }

  async function unlock(request: Request): Promise<Response> {
    const environment = dependencies.readEnvironment();
    const current = policy(environment);
    if (current?.mode !== "operator") return failure(404, "Not found.");
    if (!current.secret) return failure(503, "Operator access is unavailable.");
    if (request.method !== "POST" || !sameOriginForm(request, environment)) {
      return failure(403, "Request not permitted.");
    }
    if (request.url.includes("?") || !/^application\/x-www-form-urlencoded(?:\s*;|$)/i
      .test(request.headers.get("content-type") ?? "") ||
      ![null, "identity"].includes(request.headers.get("content-encoding"))) {
      return failure(400, "Invalid operator request.");
    }
    const key = rateLimitKey(request, environment, current.secret);
    const milliseconds = now();
    if (!key || !Number.isSafeInteger(milliseconds) || milliseconds < 0) {
      return failure(503, "Operator access is unavailable.");
    }
    const previous = failures.get(key);
    const active = previous && milliseconds - previous.startedAt < FAILURE_WINDOW_MS ? previous : null;
    if (active && active.failures >= MAX_FAILURES) {
      return failure(429, "Too many attempts. Try again later.");
    }
    let secretValue = "";
    try {
      const bytes = await readBoundedBody(request);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const form = new URLSearchParams(text);
      if ([...form.keys()].some((name) => name !== "secret") || form.getAll("secret").length !== 1) {
        return failure(400, "Invalid operator request.");
      }
      secretValue = form.get("secret") ?? "";
    } catch {
      return failure(400, "Invalid operator request.");
    }

    let candidate = Buffer.alloc(32);
    let validFormat = false;
    if (/^[A-Za-z0-9_-]{43}$/.test(secretValue)) {
      const decoded = Buffer.from(secretValue, "base64url");
      validFormat = decoded.length === 32 && decoded.toString("base64url") === secretValue;
      if (decoded.length === 32) candidate = decoded;
    }
    const matches = timingSafeEqual(candidate, current.secret);
    secretValue = "";
    if (!validFormat || !matches) {
      if (!active) {
        if (failures.size >= MAX_RATE_KEYS) failures.delete(failures.keys().next().value!);
        failures.set(key, { startedAt: milliseconds, failures: 1, touchedAt: milliseconds });
      } else {
        active.failures += 1;
        active.touchedAt = milliseconds;
        failures.set(key, active);
      }
      for (const [entry, bucket] of failures) {
        if (milliseconds - bucket.startedAt >= FAILURE_WINDOW_MS) failures.delete(entry);
      }
      return failure(401, "Operator authorization failed.");
    }
    failures.delete(key);
    const expires = Math.floor(milliseconds / 1000) + COOKIE_TTL_SECONDS;
    const value = operatorCookieValue(current.secret, expires);
    const cookie = `${OPERATOR_ACCESS_COOKIE}=${value}; Max-Age=${COOKIE_TTL_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Strict`;
    return new Response(null, { status: 303, headers: securityHeaders({ Location: "/", "Set-Cookie": cookie }) });
  }

  return {
    authorized,
    unlock,
    reject: () => failure(503, ACCESS_DENIED.detail),
  };
}
