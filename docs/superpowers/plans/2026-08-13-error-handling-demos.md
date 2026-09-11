# Error-handling demos Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Provide three runnable demos and a Chinese guide that make each bakery.js error-handling layer easy to choose and verify.

**Architecture:** Each demo starts its own `Bakery` server, makes a local request, then logs the observable HTTP result. The examples progress from an in-pipeline JSON boundary, to a project-specific boundary, to the final `onError` fallback; the guide maps scenarios to the appropriate demo.

**Tech Stack:** Bun, bakery.js, JavaScript ESM, Markdown.

## Global Constraints

- Keep each demo self-contained at `demos/<number>.errors.<scenario>/index.js`.
- Use `HttpError`, `errorBoundary`, and `jsonErrorHandler` only through the package entry point.
- Use distinct localhost ports; each demo remains listening after its self-check so users can repeat the request manually.
- Keep explanatory documentation in Chinese under `docs.local/`.

---

### Task 1: JSON error-boundary demo

**Files:**
- Create: `demos/11.errors.json-boundary/index.js`

**Interfaces:**
- Consumes: `Bakery`, `HttpError`, `errorBoundary`, `jsonErrorHandler` from `#bakery`.
- Produces: a process that demonstrates an exposed 422 JSON error and a non-exposed 500 JSON error.

- [ ] **Step 1: Add the demo**

```js
const bakery = new Bakery({ port });
bakery.addSteps(errorBoundary(jsonErrorHandler), async function validate() {
  throw new HttpError(422, 'email is required', { details: { field: 'email' } });
});
```

- [ ] **Step 2: Run the demo**

Run: `timeout 10s bun demos/11.errors.json-boundary/index.js`

Expected: output shows a 422 payload containing `error` and `details`, followed by a 500 payload containing only `Internal Server Error`.

### Task 2: Custom error-boundary demo

**Files:**
- Create: `demos/12.errors.custom-boundary/index.js`

**Interfaces:**
- Consumes: `Bakery`, `HttpError`, `errorBoundary` from `#bakery`.
- Produces: a process that translates a domain-specific error into the application response contract.

- [ ] **Step 1: Add the demo**

```js
bakery.addSteps(
  errorBoundary((error, context) => {
    context.response.status = error instanceof HttpError ? error.status : 500;
    context.response.body = { code: 'ORDER_NOT_FOUND', requestId: context.requestId };
  }),
  async function loadOrder() {
    throw new HttpError(404, 'order does not exist');
  },
);
```

- [ ] **Step 2: Run the demo**

Run: `timeout 10s bun demos/12.errors.custom-boundary/index.js`

Expected: output shows the custom 404 response shape without exposing the thrown message.

### Task 3: Global fallback demo

**Files:**
- Create: `demos/13.errors.global-fallback/index.js`

**Interfaces:**
- Consumes: `Bakery` from `#bakery` and `onError(error, req)` from `BakeryOptions`.
- Produces: a process proving that an error which escapes the step chain can be replaced with a `Response`.

- [ ] **Step 1: Add the demo**

```js
const bakery = new Bakery({
  port,
  onError(error, req) {
    return Response.json({ error: 'Service temporarily unavailable', path: new URL(req.url).pathname }, { status: 503 });
  },
});
```

- [ ] **Step 2: Run the demo**

Run: `timeout 10s bun demos/13.errors.global-fallback/index.js`

Expected: output shows the fallback callback and its 503 JSON response.

### Task 4: Usage guide

**Files:**
- Create: `docs.local/error-handling.md`

**Interfaces:**
- Consumes: the three runnable demo paths and the public error APIs.
- Produces: a scenario-led reference explaining selection, order, error exposure, and exact run commands.

- [ ] **Step 1: Add the guide**

Include a selection table, the processing order `errorBoundary` → `onError` → empty 500, security rules for `HttpError.expose`, and commands for all three demos.

- [ ] **Step 2: Verify content and code quality**

Run: `timeout 10s bun demos/11.errors.json-boundary/index.js; timeout 10s bun demos/12.errors.custom-boundary/index.js; timeout 10s bun demos/13.errors.global-fallback/index.js; bun run biome:check demos/11.errors.json-boundary demos/12.errors.custom-boundary demos/13.errors.global-fallback`

Expected: each demo logs its request result before the timeout stops its listening server, and Biome reports no diagnostics.
