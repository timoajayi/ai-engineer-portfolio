# Vercel / Render production integration

The frontend is deployed on Vercel and the FastAPI assistant is hosted separately
on Render. A real assistant response was confirmed on 2026-12-10; the homepage and
project routes were checked again on 2026-12-11. These are point-in-time checks.
They do not establish current runtime configuration or ongoing availability.
Historical Phase 6 implementation notes elsewhere in the repository describe the
state at their respective checkpoints.

## Vercel identity

`src/app/api/chat/route.ts` uses `vercel-chat.ts` only inside Vercel's production
Node runtime. It requires the platform's server-side runtime markers and the fixed
`vercel-direct-v1` ingress policy. HTTP headers cannot supply runtime attestation.
Only `x-vercel-forwarded-for` supplies identity, and it must be one canonical IP
address. Missing or malformed values fail closed. `x-forwarded-for`, `x-real-ip`
and other forwarding aliases are not identity fallbacks; forwarding metadata is
removed before the generic chat gateway and is not forwarded to Render. IPv6 uses
the existing canonicalization.

This relies on Vercel's documented overwritten ingress headers inside a Vercel
Function, not the header name alone: [Vercel request headers](https://vercel.com/docs/headers/request-headers).
Serve the approved origin directly through Vercel. Additional proxies, Enterprise
Trusted Proxy overrides, middleware rewrites, or non-Vercel hosting require review;
they are not a way to supply a caller-selected IP. No webhook signature is assumed
for ordinary visitor requests. Preview and local Next routes stay unavailable.
The separate existing loopback HTTPS launcher is unchanged.

## Configuration names (no credentials or sample activation commands)

Vercel supplies `VERCEL`, `VERCEL_ENV`, `NODE_ENV`; do not simulate them on another host.
Existing application settings remain:

- `CHAT_ENABLED`, `CHAT_SESSION_ENABLED`, `APP_ORIGIN`
- `AI_ASSISTANT_BACKEND_URL`, `AI_ASSISTANT_BACKEND_TOKEN`, `AI_ASSISTANT_CHAT_TOKEN`
- `GATEWAY_ASSERTION_ISSUER`, `GATEWAY_ASSERTION_AUDIENCE`, `GATEWAY_ASSERTION_KEY_ID`
- `GATEWAY_ASSERTION_KEY`, `GATEWAY_ASSERTION_KEY_NOT_BEFORE`, `GATEWAY_ASSERTION_KEY_NOT_AFTER`
- `GATEWAY_INGRESS_POLICY`
- `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (public widget identifier only)

Issuer, audience, key ID, canonical base64url key, Unix-second validity bounds and
fixed ingress policy must match Render's composition. Chat and issuance bearer
credentials remain distinct, server-only, and map to their existing backend scopes.
See the backend's `docs/production-integration.md` for its configuration names.

## Operational limits and verification boundaries

Source defaults fail closed, but this document does not record production flag
values. A successful response proves the flow worked for that request, not that
all ingress-spoofing cases or operational controls have been independently
verified. Before changing the Vercel proxy/ingress configuration, credentials,
Turnstile settings, or backend ledger and emergency controls, verify those settings
through the hosting dashboards and approved operational procedures. Do not treat
browser-supplied forwarding headers as identity or as a replacement for the
signed visitor assertion.

The backend pins the configured gateway authority, verifies scoped auth and the
assertion, consumes durable replay, then delegates identity only to that approved
Vercel deployment. A compromised deployment/signing key is not solved by headers.
Render's added `x-forwarded-for` is discarded only under this composed production
policy and never used as browser identity. Other forbidden identity headers are
still rejected. HTTPS/TLS, body/response bounds, session verification, deadlines,
no retries, budgets and legacy production denial remain intact.

## Verification status

Recorded frontend checks on 2026-12-10: `npm test` (120 tests),
`npm run lint`, `npx tsc --noEmit`, and the offline cross-stack regression passed.
An isolated production build of the deployed source completed successfully with
the Webpack builder. Vercel deployment and the production routes were separately
verified. A real assistant response was confirmed on 2026-12-10. No current live
configuration values are documented here.

The offline cross-stack test uses synthetic credentials, mocked verification and
provider calls, and disposable test storage. It validates composition, not live
Vercel/Render configuration. Production readiness still depends on operational
controls outside the source tree, including correct secret scopes, durable ledger
health/backups, monitoring, emergency controls, clock behavior, and verification
of trusted ingress after any hosting or proxy change. Do not infer the state of
those controls from a successful smoke test.

For source-level gateway contracts and test commands, see
[session-chat gateway](session-chat-gateway.md) and [test instructions](../tests/README.md).
