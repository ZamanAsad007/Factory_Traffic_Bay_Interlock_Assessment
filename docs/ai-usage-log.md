# AI Usage Log

This file records AI assistance used across development phases for transparency in `README.md`.

## Phase 0 (`chore/project-scaffold-and-secret-guards`)
- Initialized npm workspaces (`server`, `web`) and root scripts.
- Configured `.gitignore`, `.env.example`, `scripts/guard-secrets.sh`, and `.githooks/pre-commit` + `.githooks/pre-push`.
- Verified secret-blocking and branch-deletion-blocking hooks locally.

## Phase 1 (`feat/domain-state-machine-and-safety-invariants`)
- Added pure domain constants and junction config validation (`server/src/domain/constants.js`, `server/src/domain/junctionConfig.js`).
- Implemented clearance-cycle reducer (`server/src/domain/stateMachine.js`) and safety invariant checkers (`server/src/domain/invariants.js`).
- Added unit tests covering config validation, clearance cycles, conflicting greens, and forbidden direct transitions.

## Phase 2 (`feat/phase-scoring-and-starvation-protection`)
- Added set-backed `VehicleQueue` model with priority weights and wait-time stats (`server/src/domain/vehicleQueue.js`).
- Implemented deterministic phase scoring, hysteresis, min/max green, and starvation protection (`server/src/domain/scheduler.js`), integrated into `stateMachine.js`.
- Added scheduler determinism, hysteresis, idle-junction, and starvation tests (`server/test/domain/scheduler.test.js`).

## Phase 3 (`feat/sqlite-persistence-and-immutable-audit-log`)
- Added SQLite WAL connection and migration runner (`server/src/infrastructure/db.js`).
- Created schema (`001_initial_schema.sql`) and append-only audit log triggers (`002_audit_triggers.sql`).
- Implemented transactional `SqliteRepository` (`server/src/infrastructure/sqliteRepository.js`) and persistence/rollback tests.

## Phase 4 (`feat/idempotent-telemetry-ingestion`)
- Added pure sequence ordering rules (`server/src/domain/telemetryOrdering.js`).
- Added Zod telemetry payload validation schema (`server/src/transport/http/schemas/telemetrySchema.js`) and application errors (`server/src/application/errors.js`).
- Implemented `TelemetryService` (`server/src/application/telemetryService.js`) with event_id deduplication, out-of-order stale rejection, and queue floor tests.

## Phase 5 (`feat/junction-actor-and-non-blocking-timers`)
- Implemented per-junction serialized `JunctionActor` (`server/src/application/junctionActor.js`) and `JunctionManager` with SQLite boot hydration (`server/src/application/junctionManager.js`).
- Added `SystemClock`/`FakeClock` (`server/src/infrastructure/clock.js`) and `RealTimerScheduler`/`FakeTimerScheduler` (`server/src/infrastructure/timers.js`).
- Added 200-concurrent-event race test and fake-timer stage/hydration tests (`server/test/application/concurrencyAndTimers.test.js`).

## Phase 6 (`feat/controller-adapter-desired-vs-actual-failsafe`)
- Implemented `SimulatedController` with `AUTO` and `MANUAL_ACK` modes, delayed responses, and one-shot armed responses (`server/src/infrastructure/simulatedController.js`).
- Added desired vs. actual tracking, command lifecycle (`TIMED_OUT`, `LATE_ACKED`), `DEGRADED` entry rules (`NACK`, `OFFLINE`, `DIVERGENCE`, `ACK_TIMEOUT`, `INVARIANT_VIOLATION`), and ALL_RED actual-state gating for GREEN.
- Added comprehensive controller fail-safe and late-ACK tests (`server/test/application/controllerFailSafe.test.js`).

## Phase 7 (`feat/emergency-preemption-and-manual-override-policy`)
- Implemented emergency preemption, multi-emergency oldest-first ordering, emergency hold expiry (`emergencyMaxHoldMs`), and `EMERGENCY_WHILE_DEGRADED` auditing (`server/src/domain/policies.js`).
- Implemented manual green override with single-holder lock, TTL expiry, `RETURN_TO_AUTOMATIC`, `DEGRADED` recovery, emergency-over-manual preemption, and idempotent `command_id` persistence (`003_processed_commands.sql`, `commandSchema.js`).
- Added policy test suite (`server/test/application/policies.test.js`) covering all Section 5.7 rules.


## Phase 8 (`feat/rest-api-junction-management-and-history`)
- Implemented Express REST API (`app.js`, routes for health, telemetry, junctions, commands, filterable history, and controller simulator, plus error envelope and Zod query/body schemas).
- Added runtime wiring, default Junction A seeding on empty DB, and graceful shutdown (`runtime.js`, `seedDefaultJunction.js`, `index.js`).
- Added Supertest integration tests covering happy and error paths for every endpoint (`server/test/api/restApi.test.js`).


## Phase 9 (`feat/operator-console-live-intersection-view`)
- Scaffolded React + Vite + `@tanstack/react-query` Operator Console (`web/`).
- Implemented `useJunctionPolling` with 1s snapshot polling, server-time offset countdowns, and automatic offline/recovery error banner (`ErrorBanner.jsx`).
- Built `IntersectionSvg.jsx` displaying desired vs. actual signals with mismatch highlighting, `StatusBar.jsx` (mode badge, controller status, stage countdown), and `QueuePanel.jsx`.


## Phase 10 (`feat/operator-console-simulation-panel-and-stress-test`)
- Added vehicle arrival/clearance and emergency dispatch controls (`SimulationPanel.jsx`, `useConsoleMutations.js`).
- Added manual override controls, controller simulator (`AUTO`/`MANUAL_ACK`, `ACK`, `NACK`, `OFFLINE`, 4s delayed ACK, divergence simulation), and 1-click 5-event `Promise.allSettled` Concurrent Stress Test.
- Added pending mutation states and disabled button guards during clearances, `AWAITING_ACK`, `EMERGENCY`, and `DEGRADED`.


## Phase 11 (`feat/operator-console-audit-history-and-junction-switcher`)
- Added server-side filterable `AuditHistoryTable.jsx` (event type, direction, mode, limit, cursor pagination, loading skeletons).
- Added `JunctionSwitcher.jsx` and `CreateJunctionModal.jsx` (multi-phase builder, 3-arm preset, timing config) allowing creation and live switching of junctions.
- Enhanced `ErrorBanner.jsx`, `CreateJunctionModal.jsx`, and `OperatorConsole.jsx` to surface rejected commands, Zod validation details, and loading skeletons clearly.


## Phase 12 (`feat/crash-recovery-boot-protocol-and-fuzz-verification`)
- Implemented `BOOT_RECOVERY` reducer path (`stateMachine.js`), `bootRecovery.js`, and automatic `hydrateFromRepo` recovery forcing `ALL_RED` + ACK gate while abandoning `PENDING` commands and clearing `MANUAL` locks (`Section 5.12`).
- Added crash-recovery tests (`crashRecovery.test.js`) simulating mid-YELLOW, mid-ALL_RED, DEGRADED, and silent-controller restarts.
- Added seeded 10,000-event invariant fuzz test (`invariantsFuzz.test.js`) and helper CLI scripts (`scripts/stress-test.mjs`, `scripts/simulate-crash.mjs`).


## Phase 13 (`docs/readme-api-collection-and-handoff`)
- Added Postman API collection (`docs/api/factory-interlock.postman_collection.json`) and local environment (`docs/api/local.postman_environment.json`) using `{{baseUrl}}` and `{{junctionId}}` variables only.
- Wrote `README.md` covering all six mandatory sections (Architecture & Concurrency Strategy, Scheduling & State Machine, Crash Recovery Protocol, Assumptions / Questions / Requirement Issues, Implementation Status & Next Steps, and AI / Tool Usage).
- Executed full verification checklist (`npm test`, Vite production build, live `SIGKILL` crash test, secret scan, and remote branch/tag audit).
