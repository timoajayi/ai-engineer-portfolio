import "server-only";
import { createSessionGateway, rejectSessionMethod } from "@/lib/server/session-gateway";
import { createOperatorTestAccess } from "@/lib/server/operator-test-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 25;

const operatorAccess = createOperatorTestAccess({
  readEnvironment: () => ({
    OPERATOR_CHAT_ACCESS_MODE: process.env.OPERATOR_CHAT_ACCESS_MODE,
    OPERATOR_CHAT_ACCESS_SECRET: process.env.OPERATOR_CHAT_ACCESS_SECRET,
  }),
});

const session = createSessionGateway({
  readEnvironment: () => ({
    CHAT_SESSION_ENABLED: process.env.CHAT_SESSION_ENABLED,
    APP_ORIGIN: process.env.APP_ORIGIN,
    AI_ASSISTANT_BACKEND_URL: process.env.AI_ASSISTANT_BACKEND_URL,
    AI_ASSISTANT_BACKEND_TOKEN: process.env.AI_ASSISTANT_BACKEND_TOKEN,
  }),
  fetch: (input, init) => fetch(input, init),
});

export const POST = async (request: Request) => operatorAccess.authorized(request)
  ? session(request) : operatorAccess.reject();

export const GET = rejectSessionMethod;
export const HEAD = rejectSessionMethod;
export const PUT = rejectSessionMethod;
export const PATCH = rejectSessionMethod;
export const DELETE = rejectSessionMethod;
export const OPTIONS = rejectSessionMethod;
