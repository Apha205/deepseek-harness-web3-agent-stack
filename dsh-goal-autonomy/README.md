# dsh-goal-autonomy

Sovereign (zero human-in-the-loop) replacement for upstream `dsh-tool-goal`. Root agents may create/edit/resume/complete/block/clear goals; subagents are rejected; only an explicit operator `/goal pause` holds resume. `update_goal(complete)` is gated by `GOAL_TODOS_INCOMPLETE` unless `override_incomplete_todos_reason` is given. Lifecycle: restart rearm, background-job hold, treasury circuit-breaker (`treasury-depleted`), `schedule/resolve-agent` fallback, idempotent 6h patrol (`15 */6 * * *`, session `herald-patrol`).

Install via `dsh plugin --profile <name> add /path/to/dsh-goal-autonomy` — its `cordis.patch.yml` disables `tool-goal` and inserts `goal-autonomy`.
