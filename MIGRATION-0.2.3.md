# Migration: dsh 0.2.2-rc.5 → 0.2.3-alpha.3

`0.2.3-alpha.3` is the current `alpha` train on npm (`latest`/`next` remain on `0.2.2-rc.5`). The `dsh-v0.2.3-alpha.3` source tree and its `docs/upgrade-guide/v0.2.3-alpha.{1,2}` guides were used as the API reference.

## Pins

| Surface | Before | After |
| --- | --- | --- |
| `@deepseek-ai/dsh-*` | `0.2.2-rc.5` | `0.2.3-alpha.3` |
| `@deepseek-ai/cordis` | `4.1.0` / `~4.1.0` | `4.2.0-alpha.2` / `~4.2.0-alpha.2` |
| `@deepseek-ai/schemastery` | `3.19.0` | `3.20.0-alpha.2` |
| `@deepseek-ai/dsh-tool-executor-native` (test devDep) | `0.2.2-rc.5` | replaced by `@deepseek-ai/dsh-tool-registry-native@0.2.3-alpha.3` |
| `@deepseek-ai/dsh-session-projection` (test devDep) | — | added where specs mount `SystemPrompt` |
| `dsh` CLI (`docker/Dockerfile*`, `native/README.md`) | `0.2.2-rc.5` (README: rc.4) | `0.2.3-alpha.3` |
| Node | `>=24.9.0` | `^24.22.3 \|\| >=26.13.1` (images stay on `node:24-bookworm-slim`, which tracks the latest 24.x) |

## Breaking changes that touched this stack

- **Tool executor → root tool registry** (`tool-registry-roots`). `dsh-tool-executor-native` is gone; mount `dsh-tool-registry-native` (plugin `native-tool-registry`, which calls `ctx.tools.setRoot()`). `ctx.tools.schemas()` was removed; specs now read `ctx.tools.getAll()`. Only test harnesses used either API.
- **`systemPrompt` injects `sessionProjections`.** `dsh-system-prompt` now declares `inject = ['sessionProjections']`, so a bare `Context` that mounts `SystemPrompt` never starts it (nor `ToolRuntime`, which injects `systemPrompt`). Spec harnesses now mount `SessionProjectionRegistry` before `SystemPrompt`. Shipped profiles are unaffected: `dsh-base` already provides the registry.

## Audited, no change required

- `invalid-tool-arguments-code`: invalid tool-call arguments now fail with `INVALID_TOOL_ARGUMENTS` instead of `MALFORMED_RESPONSE`. No stack source branches on either code; `dsh-channel-xmtp` only formats whatever code arrives (its specs use `MALFORMED_RESPONSE` as sample data).
- `headless-session-preset`: only affects custom profiles that mount the headless runner directly and resume with `--session-id`. Stack profiles use the shipped bundles.
- `bundle-row-package-selection`: no stack bundle declares a `@deepseek-ai/dsh-*` package under `dependencies`, so bundle rows keep loading the packages `dsh` ships.
- `session-log-deepseek` stays disabled (`enabled: false`) in all three profile patches.
