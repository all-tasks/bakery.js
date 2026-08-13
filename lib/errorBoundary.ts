import { HttpError } from './errors.js';

import type { Context, ErrorHandler, Step } from './types.js';

/**
 * errorBoundary - Wraps `context.next()` in try/catch and delegates any error thrown by later
 *                  steps to `handler`. This is the in-pipeline (primary) way to handle errors in
 *                  bakery.js: an error boundary is just a step, registered before the steps it
 *                  protects, using the same onion-model try/catch idiom any step can already use
 *                  around `next()` - there is no separate error-handling concept in the engine.
 *
 * @param {ErrorHandler} handler - Called with (error, context) when a later step throws.
 *                                 Responsible for shaping `context.response`.
 *
 * @returns {Step} A step to register ahead of the steps it should protect.
 */
function errorBoundary(handler: ErrorHandler): Step {
  if (typeof handler !== 'function') {
    throw new TypeError('handler must be a function');
  }

  return async function errorBoundary(context: Context) {
    try {
      await context.steps.next();
    } catch (error) {
      await handler(error, context);
    }
  };
}

/**
 * jsonErrorHandler - Default ErrorHandler: maps HttpError to its own status/message/details, and
 *                     anything else to an opaque 500 (never exposing internal error messages).
 *                     `expose` gates the whole payload, not just the message: a non-exposed error
 *                     reveals neither its message nor its `details`, so attaching diagnostic
 *                     details to a 5xx never leaks them to the client.
 */
const jsonErrorHandler: ErrorHandler = (error, context) => {
  console.error(error);

  const httpError = error instanceof HttpError ? error : undefined;
  const exposed = httpError?.expose ? httpError : undefined;
  const status = httpError?.status ?? 500;
  const message = exposed ? exposed.message : 'Internal Server Error';

  context.response.status = status;
  context.response.body = {
    error: message,
    ...(exposed?.details !== undefined ? { details: exposed.details } : {}),
  };
};

export default errorBoundary;

export { errorBoundary, jsonErrorHandler };
