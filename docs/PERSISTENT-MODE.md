# Persistent Mode (`持续模式`) Architecture & Design

This document specifies Codex-style Persistent Mode across `@xioflow/kernel` (`xioflow`) and `@xioflow/xiocode` (`xiocode`).

## Goals

1. **Universal Harness-Level Persistent Mode (All Models)**:
   - Explicit goal state machine (`active`, `paused`, `resting`, `completed`, `blocked`, `failed`, `cancelled`) persisted in both `KernelSession` (`XIOCODE_GOAL` journal facts protected from eviction) and `SessionStore` (`state.json`, automatically disarmed on session load/recover for safety).
   - Multi-round continuation loop (`GoalDriver`) around the session prompt runner with budget enforcement (rounds, wall-clock deadline, USD cost), kernel `DoneContract` verification gate, 3-round no-progress / same-blocker circuit breaker, and between-round context compaction with `<active_goal>` anchoring.
   - Zero-token client resting / waiting via `sleep_wait` (kernel `await` on `timer`, `process_exit`, or `file_change` with clean `AbortSignal` cancellation) and OS idle-sleep inhibition (`IdleSleepCoordinator`).
   - Built-in capability tools (`get_goal`, `update_goal`, `sleep_wait`) and user commands (`/goal`, `/persistent`).
2. **Optional Provider-Native Persistent Reasoning (`openai-responses`)**:
   - Orthogonal opt-in (`persistentReasoning` + `persistentDeadline`) independent of `THINKING_LEVELS`.
   - Submits Responses API requests with `background: true`, `store: true`, `{ type: "clock" }` tool injection, and `reasoning.experimental.persistent` payload, then polls `GET /responses/{id}` until terminal completion while respecting `AbortSignal`.

## Layering & Boundaries

### `@xioflow/kernel` (`xioflow`)
- `src/kernel/syscalls.ts` & `src/kernel/medium-await.ts`:
  - Add `{ kind: "timer"; durationMs: number }` to `LeafAwaitCondition` (usable standalone or composed inside `any`/`all` with abort cancellation).
- `src/driver/idle-sleep.ts` & `src/domain.ts` & `src/kernel/medium.ts`:
  - Add ref-counted `IdleSleepCoordinator` (macOS `caffeinate -i -w <pid>`, graceful Linux `systemd-inhibit` / fallback no-op) exposed via `ExecutionDomain.acquireIdleSleepGuard` and `KernelMedium.acquireIdleSleepGuard`, automatically released on `close()`.
- `src/store/sqlite-compaction.ts` & `src/domain.ts`:
  - Add `preserveLatestEventTypes` and `protectedEventTypes` to `JournalCompactionOptions` so the latest durable goal snapshot (`XIOCODE_GOAL`) is never evicted by non-op count/age compaction.
- Package surface constraint: `src/index.ts` remains `<= 15` exports.

### `@xioflow/xiocode` (`xiocode`)
- `src/runtime/process/kernel-session.ts`:
  - Expose `awaitCondition(...)` and `acquireIdleSleepGuard(...)`; protect `"XIOCODE_GOAL"` in `compactJournal(...)`.
- `src/runtime/session-store.ts` & `src/runtime/session-recovery.ts`:
  - Optional `goal` snapshot on `stateV2Schema` / `StoredSession` / `SaveSessionInput`; always disarmed (`armed: false`) on restore.
- `src/runtime/goal/`:
  - `types.ts`: `GoalState`, `GoalStatus`, `GoalBudget`, `GoalConfig`, `GoalRoundSnapshot`, `GoalDriverResult`.
  - `store.ts`: `GoalStore` coordinating in-memory state, `XIOCODE_GOAL` kernel fact, and runtime events (`goal.updated`).
  - `prompts.ts`: Persistent instruction addendum, continuation prompt builder, and budget-limit reflection prompt.
  - `tools.ts`: `get_goal`, `update_goal` (tracks consecutive blocked rounds), `sleep_wait` (uses kernel `await` or fallback abortable timer).
  - `driver.ts`: `GoalDriver` orchestrating multi-round continuation, `DoneContract` verification, circuit breaker, budgets, compaction, and idle-sleep guard.
  - `register.ts`: `registerGoalCapability` registering tools, `/goal` & `/persistent` commands, and `before_agent_start` prompt addendum without mutating `DEFAULT_SYSTEM_PROMPT`.
- `src/runtime/providers/openai-responses.ts`:
  - Async background submission + `GET /responses/{id}` polling when `request.persistentReasoning` is active.
- `src/cli/config-parser.ts`, `src/cli/cli-args.ts`, `src/cli/run-agent-cli.ts`:
  - `[persistent]` config section and `--persistent`, `--goal`, `--deadline`, `--max-rounds`, `--max-cost` CLI flags.

## Safety & Verification Milestones

1. `xioflow`: `timer` await condition + unit tests (`abi-v1-exec-await.test.ts` + new timer cases).
2. `xioflow`: `IdleSleepCoordinator` + `sqlite-compaction` preservation + unit tests, `pnpm check:boundaries`, `pnpm typecheck`, `pnpm build`.
3. `xiocode`: Kernel bridge + `SessionStore` goal schema & disarm-on-recover.
4. `xiocode`: `src/runtime/goal/*` + wiring in `session.ts`, `session-lifecycle.ts`, `events/types.ts`.
5. `xiocode`: `openai-responses.ts` native persistent mode + `[persistent]` config + CLI flags + i18n/help text.
6. End-to-end verification in both repos (`xioflow`: `pnpm test`; `xiocode`: `npm run check && npm run build && ./test.sh`).
