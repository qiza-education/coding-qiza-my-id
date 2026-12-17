import { createApiApp, type CloudflareEnv } from '../../src/backend/apiApp';

interface PagesFunctionContext {
  request: Request;
  env: CloudflareEnv;
  waitUntil: (promise: Promise<unknown>) => void;
  passThroughOnException: () => void;
}

const app = createApiApp();

export const onRequest = (context: PagesFunctionContext): Promise<Response> | Response => {
  return app.fetch(context.request, context.env, {
    waitUntil: (promise) => context.waitUntil(promise),
    passThroughOnException: () => context.passThroughOnException(),
    props: {},
  });
};
