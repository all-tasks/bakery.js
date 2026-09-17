import { createContext } from './context.js';

import { runSteps } from './steps.js';

import type { BakeryOptions, Context, Step } from './types.js';

function createFetchHandler(steps: Step[], options: BakeryOptions) {
  return async function fetch(req: Request): Promise<Response> {
    let context: Context | undefined;
    try {
      context = createContext(req);
      await runSteps([...steps], context);
      return context.response();
    } catch (error) {
      console.error(error);
      const handled = await options.onError?.(error, req, context);
      return handled ?? new Response(null, { status: 500 });
    }
  };
}

export default createFetchHandler;

export { createFetchHandler };
