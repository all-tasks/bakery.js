# bakery.js Documentation

This directory documents bakery.js as a small Bun-first REST API framework.

## Core Concepts

bakery.js is organized around a few primitives:

- `Bakery`: owns the Bun server and request lifecycle.
- `Context`: binds native `Request`, wrapped request/response helpers, and step control.
- `Step`: a middleware-like function executed by the onion-model step engine.
- `Router`: a radix-tree route matcher that injects matched route steps into the current step chain.

Internal project analysis and migration notes are kept in `docs.local/`.
