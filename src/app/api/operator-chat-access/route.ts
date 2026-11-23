import "server-only";
import { createOperatorTestAccess } from "@/lib/server/operator-test-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 10;

const access = createOperatorTestAccess({
  readEnvironment: () => ({
    OPERATOR_CHAT_ACCESS_MODE: process.env.OPERATOR_CHAT_ACCESS_MODE,
    OPERATOR_CHAT_ACCESS_SECRET: process.env.OPERATOR_CHAT_ACCESS_SECRET,
    APP_ORIGIN: process.env.APP_ORIGIN,
    VERCEL: process.env.VERCEL,
    VERCEL_ENV: process.env.VERCEL_ENV,
    NODE_ENV: process.env.NODE_ENV,
  }),
});

function rejectMethod() {
  return new Response(null, {
    status: 405,
    headers: {
      "Allow": "POST",
      "Cache-Control": "no-store, max-age=0",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export const POST = (request: Request) => access.unlock(request);
export const GET = rejectMethod;
export const HEAD = rejectMethod;
export const PUT = rejectMethod;
export const PATCH = rejectMethod;
export const DELETE = rejectMethod;
export const OPTIONS = rejectMethod;
