# Framework source

This directory is reserved for the implementation. Introduce components as they become runnable, following the [roadmap](../docs/roadmap.md). The names below are proposed boundaries, not existing packages or a commitment to one language.

- **Core:** compile machine definitions and calculate a settled snapshot, ordered intents and trace. No network, filesystem, wall clock or application effects.
- **Runtime:** drive the core locally, manage actor lifetimes and interpret intents. Replay and simulation must work without access to production adapters.
- **Host:** serialize work per root, own durable storage, index machine collections, enforce access and publish committed changes.
- **Clients:** implement the [protocol](../specs/protocol.md) using shared contract fixtures, without requiring a copy of the interpreter.
- **Inspector:** consume the same public contracts as other clients. The [current sketch](../examples/inspector.html) is a standalone example, not the production UI.

Start with the pure core and [booking fixture](../examples/booking.machine.json). Keep third-party comparison code in `research/`, out of the dependency graph of these components.
