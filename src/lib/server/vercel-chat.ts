import "server-only";
import {
  createChatGateway, logChatGatewayFailure,
  MAX_CHAT_REQUEST_HEADER_BYTES, MAX_CHAT_REQUEST_HEADER_COUNT,
} from "./chat-gateway";
import { canonicalVisitorIP } from "./gateway-assertions";
import { TrustedVisitorIdentityProvider, VisitorIdentityContext } from "./visitor-identity";

export const VERCEL_INGRESS_POLICY = "vercel-direct-v1";
type Dependencies = Omit<Parameters<typeof createChatGateway>[0], "identityProvider"> & {
  readRuntime: () => { VERCEL?: string; VERCEL_ENV?: string; NODE_ENV?: string };
};

/** Valid only inside a directly served Vercel production Function. Runtime
 * attestation comes from server environment, NEVER an HTTP header. Vercel's
 * documented overwritten ingress header supplies the IP; there is no fallback.
 * https://vercel.com/docs/headers/request-headers#x-vercel-forwarded-for
 */
export function createVercelChatGateway(dependencies: Dependencies) {
  return async (request: Request): Promise<Response> => {
    const environment = dependencies.readEnvironment();
    const unavailable = createChatGateway({ ...dependencies, readEnvironment: () => environment });
    if (request.method !== "POST" || environment.CHAT_ENABLED !== "true") return unavailable(request);
    const runtime = dependencies.readRuntime();
    if (runtime.VERCEL !== "1" || runtime.VERCEL_ENV !== "production" || runtime.NODE_ENV !== "production" ||
      environment.GATEWAY_INGRESS_POLICY !== VERCEL_INGRESS_POLICY) {
      logChatGatewayFailure("vercel_runtime_or_policy_unavailable", undefined, dependencies.logFailure);
      return Response.json({ detail: "The AI assistant is temporarily unavailable." }, {
        status: 503, headers: { "Cache-Control": "no-store" },
      });
    }
    try {
      // Preserve the generic gateway's original ingress bounds, including the
      // transport headers that are about to be removed.
      let bytes = 0, count = 0;
      for (const [name, value] of request.headers) { bytes += name.length + value.length; count++; }
      if (count > MAX_CHAT_REQUEST_HEADER_COUNT) {
        logIngressFailure("request_header_count_exceeded", dependencies);
        return unavailableResponse();
      }
      if (bytes > MAX_CHAT_REQUEST_HEADER_BYTES) {
        logIngressFailure("request_header_bytes_exceeded", dependencies);
        return unavailableResponse();
      }
      const raw = request.headers.get("x-vercel-forwarded-for");
      if (raw === null) {
        logIngressFailure("trusted_identity_missing", dependencies);
        return unavailableResponse();
      }
      if (raw.length === 0 || raw !== raw.trim()) {
        logIngressFailure("trusted_identity_invalid", dependencies);
        return unavailableResponse();
      }
      let address: string;
      try {
        address = canonicalVisitorIP(raw);
      } catch {
        logIngressFailure("trusted_identity_invalid", dependencies);
        return unavailableResponse();
      }
      const headers = new Headers(request.headers);
      // Do not pass proxy metadata to the generic gateway or use Forwarded as
      // identity. It may be emitted by the platform but has no authority here.
      for (const name of ["x-vercel-forwarded-for", "x-forwarded-for", "x-real-ip", "forwarded"]) headers.delete(name);
      class VercelIdentity extends TrustedVisitorIdentityProvider {
        constructor() { super(VERCEL_INGRESS_POLICY); }
        protected async resolveEvidence(context: VisitorIdentityContext) {
          return { visitorIP: address, ingressPolicy: VERCEL_INGRESS_POLICY,
            requestId: context.requestId, evidenceId: context.requestId };
        }
      }
      return createChatGateway({ ...dependencies, readEnvironment: () => environment,
        identityProvider: new VercelIdentity() })(new Request(request, { headers }));
    } catch {
      logIngressFailure("ingress_request_processing_failed", dependencies);
      return unavailableResponse();
    }
  };
}

function logIngressFailure(
  subreasonCode: NonNullable<Parameters<typeof logChatGatewayFailure>[3]>,
  dependencies: Dependencies,
) {
  logChatGatewayFailure("vercel_ingress_identity_unavailable", undefined, dependencies.logFailure, subreasonCode);
}

function unavailableResponse() {
  return Response.json({ detail: "The AI assistant is temporarily unavailable." }, {
    status: 503, headers: { "Cache-Control": "no-store" },
  });
}
