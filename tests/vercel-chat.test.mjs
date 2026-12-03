import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadGatewayModules } from './helpers/chat-gateway-loader.mjs';

const environment = {
  VERCEL: '1', VERCEL_ENV: 'production', NODE_ENV: 'production', CHAT_ENABLED: 'true',
  OPERATOR_CHAT_ACCESS_MODE: 'public',
  APP_ORIGIN: 'https://portfolio.example.test', AI_ASSISTANT_BACKEND_URL: 'https://backend.example.test',
  AI_ASSISTANT_CHAT_TOKEN: 'c'.repeat(43), AI_ASSISTANT_BACKEND_TOKEN: 'i'.repeat(43),
  GATEWAY_ASSERTION_ISSUER: 'portfolio-gateway', GATEWAY_ASSERTION_AUDIENCE: 'portfolio-backend',
  GATEWAY_ASSERTION_KEY_ID: 'gateway-key-1', GATEWAY_ASSERTION_KEY: Buffer.alloc(32, 7).toString('base64url'),
  GATEWAY_ASSERTION_KEY_NOT_BEFORE: '0', GATEWAY_ASSERTION_KEY_NOT_AFTER: '253402300799',
  GATEWAY_INGRESS_POLICY: 'vercel-direct-v1',
};
function harness(overrides = {}) {
  const calls = [];
  const logs = [];
  const { POST } = loadGatewayModules({ process: { env: { ...environment, ...overrides } },
    console: { error: (line) => logs.push(JSON.parse(line)) }, fetch: async (...args) => {
    calls.push(args); return Response.json({ answer: 'Offline answer.' });
  } }).load('src/app/api/chat/route.ts');
  return { handle: POST, calls, logs };
}
function request(headers = {}) {
  return new Request(environment.APP_ORIGIN + '/api/chat', { method: 'POST',
    headers: { Origin: environment.APP_ORIGIN, 'Content-Type': 'application/json',
      Cookie: '__Host-portfolio-chat=' + Buffer.alloc(32, 11).toString('base64url'),
      'x-vercel-forwarded-for': '192.0.2.42', 'x-forwarded-for': '192.0.2.42', 'x-real-ip': '192.0.2.42', ...headers },
    body: JSON.stringify({ message: 'BundesHost?' }) });
}
async function requestAtHeaderBoundary(count, bytes) {
  const base = request(); const headers = new Headers(base.headers);
  let index = 0;
  while ([...headers].length < count) headers.set(`x-boundary-${String(index++).padStart(2, '0')}`, 'x');
  const headerBytes = () => [...headers].reduce((sum, [name, value]) => sum + name.length + value.length, 0);
  const paddingName = [...headers.keys()].filter(name => name.startsWith('x-boundary-')).at(-1);
  assert.ok(paddingName);
  headers.set(paddingName, headers.get(paddingName) + 'x'.repeat(bytes - headerBytes()));
  assert.equal([...headers].length, count);
  assert.equal(headerBytes(), bytes);
  return new Request(base.url, { method: 'POST', headers, body: await base.text() });
}
test('actual production route signs only the dedicated Vercel ingress identity', async () => {
  const h = harness(); const result = await h.handle(request());
  assert.equal(result.status, 200); assert.equal(h.calls.length, 1);
  const [url, init] = h.calls[0];
  assert.equal(new URL(url).pathname, '/internal/session-chat');
  const headers = new Headers(init.headers);
  assert.deepEqual([...headers.keys()].sort(), ['accept-encoding','authorization','content-type','x-portfolio-gateway-assertion','x-portfolio-session']);
  const payload = JSON.parse(Buffer.from(headers.get('x-portfolio-gateway-assertion').split('.')[1], 'base64url'));
  assert.equal(payload.visitor_ip, '192.0.2.42'); assert.equal(payload.ip_source, 'vercel-direct-v1');
});
test('Vercel runtime attestation cannot be provided by HTTP headers or previews/local mode', async () => {
  for (const [overrides, expectedReason] of [
    [{ VERCEL: undefined }, 'vercel_runtime_or_policy_unavailable'],
    [{ VERCEL: 'true' }, 'vercel_runtime_or_policy_unavailable'],
    [{ VERCEL_ENV: 'preview' }, 'vercel_runtime_or_policy_unavailable'],
    [{ NODE_ENV: 'development' }, 'vercel_runtime_or_policy_unavailable'],
    [{ GATEWAY_INGRESS_POLICY: 'unapproved' }, 'vercel_runtime_or_policy_unavailable'],
    [{ CHAT_ENABLED: undefined }, 'chat_disabled'],
  ]) {
    const h = harness(overrides);
    assert.equal((await h.handle(request({ vercel: '1', 'vercel-env': 'production' }))).status, 503);
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.logs, [{ event: 'chat_gateway_failure', reason_code: expectedReason }]);
  }
});
test('missing and invalid trusted identities fail closed with static diagnostic subreasons', async () => {
  for (const value of ['', 'unknown', '192.0.2.42, 198.51.100.2', '::1%zone', '192.0.2.1:123', '01.2.3.4']) {
    const h = harness(); assert.equal((await h.handle(request({ 'x-vercel-forwarded-for': value }))).status, 503);
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.logs, [{ event: 'chat_gateway_failure', reason_code: 'vercel_ingress_identity_unavailable',
      subreason_code: 'trusted_identity_invalid' }]);
  }
  const missing = request(); missing.headers.delete('x-vercel-forwarded-for');
  const h = harness(); assert.equal((await h.handle(missing)).status, 503); assert.equal(h.calls.length, 0);
  assert.deepEqual(h.logs, [{ event: 'chat_gateway_failure', reason_code: 'vercel_ingress_identity_unavailable',
    subreason_code: 'trusted_identity_missing' }]);
});
test('conflicting forwarding aliases are ignored and stripped before downstream processing', async () => {
  const h = harness();
  const result = await h.handle(request({ 'x-forwarded-for': '198.51.100.99', 'x-real-ip': '203.0.113.77',
    forwarded: 'for=203.0.113.88' }));
  assert.equal(result.status, 200); assert.equal(h.calls.length, 1);
  const headers = new Headers(h.calls[0][1].headers);
  for (const name of ['x-vercel-forwarded-for', 'x-forwarded-for', 'x-real-ip', 'forwarded']) {
    assert.equal(headers.has(name), false);
  }
  const payload = JSON.parse(Buffer.from(headers.get('x-portfolio-gateway-assertion').split('.')[1], 'base64url'));
  assert.equal(payload.visitor_ip, '192.0.2.42');
});
test('IPv6 is canonicalized and unsupported browser identity/authorization remains rejected', async () => {
  const h = harness();
  assert.equal((await h.handle(request(Object.fromEntries(['x-vercel-forwarded-for','x-forwarded-for','x-real-ip']
    .map(name => [name, '2001:0db8:0:0::1']))))).status, 200);
  const payload = JSON.parse(Buffer.from(new Headers(h.calls[0][1].headers).get('x-portfolio-gateway-assertion').split('.')[1], 'base64url'));
  assert.equal(payload.visitor_ip, '2001:db8::1');
  for (const name of ['authorization','x-portfolio-client-ip','cf-connecting-ip']) {
    const h = harness(); assert.equal((await h.handle(request({ [name]: 'spoofed' }))).status, 403);
    assert.equal(h.calls.length, 0);
  }
});

test('operator access rejection logs a local sanitized 503 reason code', async () => {
  const h = harness({ OPERATOR_CHAT_ACCESS_MODE: 'invalid' });
  assert.equal((await h.handle(request())).status, 503);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.logs, [{ event: 'chat_gateway_failure', reason_code: 'operator_access_denied' }]);
});
test('production adapter keeps origin, session, configuration and disabled guards', async () => {
  for (const headers of [{ Origin: 'https://other.example' }, { Cookie: '' }]) {
    const h = harness(); assert.notEqual((await h.handle(request(headers))).status, 200); assert.equal(h.calls.length, 0);
  }
  for (const key of ['AI_ASSISTANT_CHAT_TOKEN','GATEWAY_ASSERTION_KEY','APP_ORIGIN']) {
    const h = harness({ [key]: undefined }); assert.equal((await h.handle(request())).status, 503); assert.equal(h.calls.length, 0);
  }
});

test('Vercel adapter enforces bounded header count and byte limits with distinct value-free reasons', async () => {
  const cases = [
    [64, 8192, 200, undefined],
    [65, 8192, 503, 'request_header_count_exceeded'],
    [40, 16384, 200, undefined],
    [40, 16385, 503, 'request_header_bytes_exceeded'],
  ];
  for (const [count, bytes, status, subreason] of cases) {
    const h = harness(); const response = await h.handle(await requestAtHeaderBoundary(count, bytes));
    assert.equal(response.status, status);
    assert.equal(h.calls.length, status === 200 ? 1 : 0);
    if (subreason) {
      assert.deepEqual(h.logs, [{ event: 'chat_gateway_failure', reason_code: 'vercel_ingress_identity_unavailable',
        subreason_code: subreason }]);
      assert.doesNotMatch(JSON.stringify(h.logs), /192\.0\.2\.42|x-boundary|x-vercel-forwarded-for|Cookie|Bearer/i);
    } else assert.deepEqual(h.logs, []);
  }
});
