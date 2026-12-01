# Release order

## For MARGARET: AI provider models (#1861 and PR 2)

Ship this UI only after, or together with, an engine that:

- advertises the `connections.default-models` capability on `GET /health`, and
- sends `discoveredModels` and `discoveredModelsSource` on every connection summary, including the
  providers that do not list their own models (Claude, Codex, and key providers whose list is not in yet).

Why the order matters:

- On an older engine, existing Claude and Codex connections arrive with `discoveredModels: null`. The UI then
  only knows the models already turned on, so a model turned off cannot be turned back on until the engine
  is updated. The UI says so, but the user is stuck until then.
- #1861 creates a connection without `models` so the engine fills its defaults. The UI checks
  `connections.default-models` first and refuses the create on an older engine. A UI without that check, in front
  of an older engine, would make it store `models: []`, a connection that offers nothing.

Rollback: rolling the engine back below `connections.default-models` while this UI stays is safe for creates (the
UI reads the capability fresh at create and refuses), but brings back the turned-off-model limit above.
