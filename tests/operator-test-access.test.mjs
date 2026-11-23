import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { loadGatewayModules } from "./helpers/chat-gateway-loader.mjs";

const ORIGIN = "https://portfolio.example.test";
const SECRET = Buffer.alloc(32, 0x5a).toString("base64url");
const ISSUANCE = "i".repeat(43);
const CHAT_TOKEN = "c".repeat(43);
const SESSION = Buffer.alloc(32, 0x17).toString("base64url");
const IP_HEADERS = {
  "x-vercel-forwarded-for": "192.0.2.25",
  "x-forwarded-for": "192.0.2.25",
  "x-real-ip": "192.0.2.25",
};
const BASE_ENV = {
  OPERATOR_CHAT_ACCESS_MODE: "operator",
  OPERATOR_CHAT_ACCESS_SECRET: SECRET,
  APP_ORIGIN: ORIGIN,
  VERCEL: "1",
  VERCEL_ENV: "production",
  NODE_ENV: "production",
};

function access(environment = BASE_ENV, now = () => 1_800_000_000_000) {
  return loadGatewayModules({ URLSearchParams }).load("src/lib/server/operator-test-access.ts")
    .createOperatorTestAccess({ readEnvironment: () => environment, now });
}

function loginRequest(secret, headers = {}, body = undefined) {
  return new Request(`${ORIGIN}/api/operator-chat-access`, {
    method: "POST",
    headers: {
      Origin: ORIGIN,
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document",
      "Content-Type": "application/x-www-form-urlencoded",
      ...IP_HEADERS,
      ...headers,
    },
    body: body ?? new URLSearchParams({ secret }),
  });
}

function cookieRequest(value) {
  return new Request(`${ORIGIN}/api/chat`, {
    method: "POST",
    headers: { Cookie: value ? `__Host-portfolio-operator=${value}` : "" },
  });
}

async function unlockCookie(handler, secret = SECRET) {
  const response = await handler(loginRequest(secret));
  assert.equal(response.status, 303);
  return response.headers.get("set-cookie");
}

function productionEnvironment(overrides = {}) {
  return {
    ...BASE_ENV,
    CHAT_ENABLED: "true",
    CHAT_SESSION_ENABLED: "true",
    AI_ASSISTANT_BACKEND_URL: "https://backend.example.test",
    AI_ASSISTANT_BACKEND_TOKEN: ISSUANCE,
    AI_ASSISTANT_CHAT_TOKEN: CHAT_TOKEN,
    GATEWAY_ASSERTION_ISSUER: "portfolio-gateway",
    GATEWAY_ASSERTION_AUDIENCE: "portfolio-backend",
    GATEWAY_ASSERTION_KEY_ID: "gateway-key-1",
    GATEWAY_ASSERTION_KEY: Buffer.alloc(32, 7).toString("base64url"),
    GATEWAY_ASSERTION_KEY_NOT_BEFORE: "0",
    GATEWAY_ASSERTION_KEY_NOT_AFTER: "253402300799",
    GATEWAY_INGRESS_POLICY: "vercel-direct-v1",
    ...overrides,
  };
}

test("missing, expired, tampered, and duplicate operator cookies are rejected", async () => {
  let now = 1_800_000_000_000;
  const gate = access(BASE_ENV, () => now);
  assert.equal(gate.authorized(cookieRequest(null)), false);
  const setCookie = await unlockCookie(gate.unlock);
  const value = setCookie.split(";", 1)[0].split("=", 2)[1];
  assert.equal(gate.authorized(cookieRequest(value)), true);
  assert.equal(gate.authorized(cookieRequest(`${value}x`)), false);
  assert.equal(gate.authorized(new Request(`${ORIGIN}/api/chat`, {
    headers: { Cookie: `${value}; ${value}` },
  })), false);
  now += 15 * 60 * 1000 + 1;
  assert.equal(gate.authorized(cookieRequest(value)), false);
});

test("invalid credentials and wrong-origin unlock attempts fail without credential disclosure", async () => {
  const gate = access();
  const invalid = await gate.unlock(loginRequest(Buffer.alloc(32, 0x01).toString("base64url")));
  assert.equal(invalid.status, 401);
  const wrongOrigin = await gate.unlock(loginRequest(SECRET, { Origin: "https://attacker.example" }));
  assert.equal(wrongOrigin.status, 403);
  for (const response of [invalid, wrongOrigin]) {
    const body = await response.text();
    assert.ok(!body.includes(SECRET));
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});

test("repeated failed unlocks are rate-limited per canonical Vercel ingress address", async () => {
  const gate = access();
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await gate.unlock(loginRequest("A".repeat(43)))).status, 401);
  }
  assert.equal((await gate.unlock(loginRequest("A".repeat(43)))).status, 429);
});

test("successful unlock issues a short-lived authenticated cookie with strict host-only attributes", async () => {
  const gate = access();
  const response = await gate.unlock(loginRequest(SECRET));
  const setCookie = response.headers.get("set-cookie");
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/");
  assert.match(setCookie, /^__Host-portfolio-operator=v1\.1800000900\.[A-Za-z0-9_-]{43};/);
  assert.match(setCookie, /; Max-Age=900;/);
  assert.match(setCookie, /; Path=\//);
  assert.match(setCookie, /; HttpOnly/);
  assert.match(setCookie, /; Secure/);
  assert.match(setCookie, /; SameSite=Strict/);
  assert.doesNotMatch(setCookie, /; Domain=/i);
  assert.ok(!setCookie.includes(SECRET));
  assert.equal(await response.text(), "");
});

test("missing/invalid operator-secret configuration fails closed; public mode is explicit", () => {
  assert.equal(access({ ...BASE_ENV, OPERATOR_CHAT_ACCESS_SECRET: undefined })
    .authorized(cookieRequest("v1.1800000900." + "A".repeat(43))), false);
  assert.equal(access({ ...BASE_ENV, OPERATOR_CHAT_ACCESS_MODE: "typo" })
    .authorized(cookieRequest("v1.1800000900." + "A".repeat(43))), false);
  assert.equal(access({ OPERATOR_CHAT_ACCESS_MODE: "public" }).authorized(cookieRequest(null)), true);
});

test("unauthorized chat and session requests never reach FastAPI", async () => {
  let calls = 0;
  const modules = loadGatewayModules({ URLSearchParams,
    process: { env: productionEnvironment() },
    fetch: () => { calls++; throw new Error("Network forbidden in offline test"); },
  });
  const chat = modules.load("src/app/api/chat/route.ts");
  const session = modules.load("src/app/api/chat/session/route.ts");
  const chatRequest = new Request(`${ORIGIN}/api/chat`, {
    method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ message: "test" }),
  });
  const sessionRequest = new Request(`${ORIGIN}/api/chat/session`, {
    method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ proof: "offline-proof" }),
  });
  assert.equal((await chat.POST(chatRequest)).status, 503);
  assert.equal((await session.POST(sessionRequest)).status, 503);
  assert.equal(calls, 0);
});

test("operator authorization does not bypass existing chat feature flags", async () => {
  let calls = 0;
  const environment = productionEnvironment({ CHAT_ENABLED: "false", CHAT_SESSION_ENABLED: "false" });
  const modules = loadGatewayModules({ URLSearchParams,
    process: { env: environment },
    fetch: () => { calls++; throw new Error("Network forbidden in offline test"); },
  });
  const gate = modules.load("src/lib/server/operator-test-access.ts")
    .createOperatorTestAccess({ readEnvironment: () => environment });
  const cookie = (await unlockCookie(gate.unlock)).split(";", 1)[0];
  const chat = modules.load("src/app/api/chat/route.ts");
  const session = modules.load("src/app/api/chat/session/route.ts");
  const chatRequest = new Request(`${ORIGIN}/api/chat`, {
    method: "POST", headers: { Origin: ORIGIN, Cookie: cookie, "Content-Type": "application/json", ...IP_HEADERS },
    body: JSON.stringify({ message: "test" }),
  });
  const sessionRequest = new Request(`${ORIGIN}/api/chat/session`, {
    method: "POST", headers: { Origin: ORIGIN, Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ proof: "offline-proof" }),
  });
  assert.equal((await chat.POST(chatRequest)).status, 503);
  assert.equal((await session.POST(sessionRequest)).status, 503);
  assert.equal(calls, 0);
});

test("authorized operator reaches the existing session and chat gateways", async () => {
  const environment = productionEnvironment();
  const calls = [];
  const modules = loadGatewayModules({ URLSearchParams,
    process: { env: environment },
    fetch: async (...args) => {
      calls.push(args);
      if (new URL(args[0]).pathname === "/internal/verified-sessions") {
        return Response.json({ token: SESSION, expires_at: Math.floor(Date.now() / 1000) + 3600 }, { status: 201 });
      }
      return Response.json({ answer: "Offline operator test answer." });
    },
  });
  const accessRoute = modules.load("src/app/api/operator-chat-access/route.ts");
  const login = await accessRoute.POST(loginRequest(SECRET));
  const operatorCookie = login.headers.get("set-cookie").split(";", 1)[0];
  const sessionRoute = modules.load("src/app/api/chat/session/route.ts");
  const sessionResponse = await sessionRoute.POST(new Request(`${ORIGIN}/api/chat/session`, {
    method: "POST", headers: { Origin: ORIGIN, Cookie: operatorCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ proof: "offline-proof" }),
  }));
  assert.equal(sessionResponse.status, 201);
  assert.deepEqual(JSON.parse(await sessionResponse.text()), { status: "ready" });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0][0]).pathname, "/internal/verified-sessions");

  const chatRoute = modules.load("src/app/api/chat/route.ts");
  const chatResponse = await chatRoute.POST(new Request(`${ORIGIN}/api/chat`, {
    method: "POST",
    headers: {
      Origin: ORIGIN,
      Cookie: `${operatorCookie}; __Host-portfolio-chat=${SESSION}`,
      "Content-Type": "application/json",
      ...IP_HEADERS,
    },
    body: JSON.stringify({ message: "offline test" }),
  }));
  assert.equal(chatResponse.status, 200);
  assert.deepEqual(JSON.parse(await chatResponse.text()), { answer: "Offline operator test answer." });
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[1][0]).pathname, "/internal/session-chat");
  for (const [, init] of calls) {
    assert.ok(!new Headers(init.headers).has("cookie"));
    assert.ok(!new Headers(init.headers).get("authorization")?.includes(SECRET));
    assert.ok(!init.body.includes(SECRET));
  }
});
