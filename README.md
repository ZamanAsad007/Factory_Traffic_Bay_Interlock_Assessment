# Factory Floor Traffic & Bay Interlock System

Event-driven backend, deterministic safety-first signal state machine, SQLite WAL persistence, simulated PLC controller adapter, and React Operator Console for factory floor traffic intersections (supports multi-junction and custom phase configurations such as 3-arm or 4-arm bays).

## Live Deployment

- **Operator Console UI (Vercel):** https://factory-traffic-bay-interlock-asses.vercel.app/
- **Backend API (Render):** https://factory-traffic-bay-interlock-assessment.onrender.com/ (REST endpoints are mounted under `/api`, e.g. `/api/health` and `/api/junctions`; free-tier instances may take ~30–60s to wake on cold start)

## Quickstart

```bash
npm install
npm run dev
```

- **Backend API:** `http://localhost:4000` (seeds Junction A on first boot if the database is empty)
- **Operator Console UI:** `http://localhost:5173`
- **API Docs & Collection:** [docs/api/README.md](docs/api/README.md) · [factory-interlock.postman_collection.json](docs/api/factory-interlock.postman_collection.json) + [local.postman_environment.json](docs/api/local.postman_environment.json) (uses `{{baseUrl}}`, `{{junctionId}}`, and `{{operatorId}}` variables)

### Useful Scripts

| Command | Description |
|---|---|
| `npm run dev` | Run backend (`4000`) and Vite frontend (`5173`) concurrently |
| `npm test` | Run all Vitest unit, integration, concurrency, crash-recovery, and 10k-event fuzz tests |
| `npm --workspace=web run build` | Build the Operator Console production bundle |
| `npm run check:secrets` | Scan tracked files for accidental secrets or sensitive filenames |
| `npm run test:crash` | Spawn a real server process, send `SIGKILL` mid-`YELLOW`, restart, and verify `ALL_RED` recovery |
| `npm run test:stress` | Fire a concurrent burst against a running server (`BASE_URL`, `JUNCTION_ID` env overrides) |

---

## 1. Architecture & Concurrency Strategy

### Layered Separation
- **Transport Layer (`server/src/transport/http/`):** Thin Express app (`app.js`), Zod request/query schemas, error-envelope middleware (`{ error: { code, message, details } }`), and REST routes (`/api/health`, `/api/telemetry/events`, `/api/junctions`, `/api/junctions/:id/commands`, `/api/junctions/:id/history`, `/api/controller/ack`, `/api/controller/behavior`). Contains zero domain logic or raw SQL.
- **Domain Engine (`server/src/domain/`):** Pure ES modules with **no framework, database, filesystem, timer, or `Date.now()` imports**. Time (`now`), timers (`SET_TIMER`/`CANCEL_TIMER` effects), and queues are injected into `reduce(state, event, ctx)`.
  - `constants.js`, `junctionConfig.js`, `vehicleQueue.js`, `telemetryOrdering.js`, `scheduler.js`, `invariants.js`, `policies.js`, `stateMachine.js`.
- **Application Layer (`server/src/application/`):** Orchestrates per-junction actors (`junctionActor.js`), junction registry (`junctionManager.js`), telemetry validation/dedup (`telemetryService.js`), and startup crash recovery (`bootRecovery.js`).
- **Persistence & Controller Infrastructure (`server/src/infrastructure/`):** SQLite in WAL mode (`db.js`, `sqliteRepository.js`), clock/timer ports (`clock.js`, `timers.js`), and simulated PLC adapter (`simulatedController.js`).
- **Frontend Operator Console (`web/src/`):** React + Vite + `@tanstack/react-query` polling `GET /api/junctions/:id` every 1s with server-time countdown skew compensation.

### Concurrency Strategy (Per-Junction Serialized Actor)
Each junction owns a `JunctionActor` with an in-memory FIFO mailbox and a single async drain loop. Every input—HTTP telemetry, operator commands, simulated controller reports, and timer callbacks—is enqueued and processed strictly one at a time:

```
enqueue -> dequeue -> reduce(pure) -> SQLite transaction (state + queues + tracks + dedup + audit) -> run effects -> resolve
```

```mermaid
flowchart LR
    UI["Operator Console (React, 1s Poll)"] -->|REST /api| HTTP["Express Transport (Zod + Error Envelope)"]
    EXT["Telemetry / Controller Clients"] -->|POST /api| HTTP
    HTTP --> JM["JunctionManager & telemetryService"]
    JM -->|"enqueue()"| ACT["JunctionActor (Per-Junction FIFO Mailbox)"]
    TIM["Timers (STAGE / TICK / ACK_TIMEOUT)"] -->|"enqueueEvent()"| ACT
    PLC["SimulatedController (ACK / NACK / OFFLINE)"] -->|"enqueueEvent()"| ACT

    ACT -->|"1. reduce(state, event, ctx)"| DOM["Pure Domain Engine (FSM, Scheduler, Policies, Invariants)"]
    DOM -->|"new state + effects + audit"| ACT
    ACT -->|"2. Atomic SQLite WAL Tx"| DB[("SQLite WAL (state, queues, tracks, dedup, audit_log)")]
    ACT -->|"3. Run side-effects after commit"| TIM
    ACT -->|"3. Send command after commit"| PLC
```

- **Timers never mutate state directly:** timer callbacks only enqueue events (`TIMER_STAGE`, `TIMER_TICK`, `TIMER_ACK_TIMEOUT`, `TIMER_MANUAL_EXPIRY`, `TIMER_EMERGENCY_MAX_HOLD`) into the junction's actor.
- **Persist-then-act:** SQLite commits before any controller command or timer side-effect runs, ensuring persistence is always at least as new as anything sent to the controller.
- **Database backstops:** `event_id` primary key on `processed_events`, `command_id` primary key on `processed_commands`, optimistic `version` check on `junction_state`, and SQLite `BEFORE UPDATE` / `BEFORE DELETE` triggers enforcing an immutable `audit_log`.
- **Multi-instance production note:** With multiple Node processes behind a load balancer, this design would transition from in-memory actors + SQLite to PostgreSQL (`SELECT ... FOR UPDATE` row locking per junction) or consistent-hashed single-owner junction partitioning.

---

## 2. Scheduling & State Machine

```mermaid
stateDiagram-v2
    [*] --> ALL_RED: bootstrap or BOOT_RECOVERY (actualSignals = null)

    state ALL_RED {
        AR_Wait: AWAITING_ACK
        AR_Conf: CONFIRMED (starts allRedMs timer if not DEGRADED)
        [*] --> AR_Wait
        AR_Wait --> AR_Conf: CONTROLLER_REPORT ACK (all RED)
    }

    state GREEN {
        G_Wait: AWAITING_ACK
        G_Conf: CONFIRMED (starts TICK / EMERGENCY_MAX_HOLD)
        [*] --> G_Wait
        G_Wait --> G_Conf: CONTROLLER_REPORT ACK
    }

    state YELLOW {
        Y_Wait: AWAITING_ACK
        Y_Conf: CONFIRMED (starts yellowMs timer)
        [*] --> Y_Wait
        Y_Wait --> Y_Conf: CONTROLLER_REPORT ACK
    }

    ALL_RED --> GREEN: TIMER_STAGE (allRedMs elapsed, actual ALL_RED, mode != DEGRADED)
    GREEN --> YELLOW: TIMER_TICK switch, Emergency, or Manual Green
    YELLOW --> ALL_RED: TIMER_STAGE (yellowMs elapsed)

    ALL_RED --> DEGRADED: ACK_TIMEOUT / NACK / OFFLINE / DIVERGENCE / INVARIANT_VIOLATION
    GREEN --> DEGRADED: ACK_TIMEOUT / NACK / OFFLINE / DIVERGENCE / INVARIANT_VIOLATION
    YELLOW --> DEGRADED: ACK_TIMEOUT / NACK / OFFLINE / DIVERGENCE / INVARIANT_VIOLATION

    DEGRADED: mode = DEGRADED (stage = ALL_RED, all signals RED)
    DEGRADED --> ALL_RED: RETURN_TO_AUTOMATIC (controller.status != OFFLINE)
```

### Hard Safety Invariants (`invariants.js`)
Every transition returned by `reduce()` passes through `assertSafeTransition`:
1. **No conflicting greens:** Two different configured phases can never be `GREEN` simultaneously in `desiredSignals` or `actualSignals`.
2. **Mandatory clearance sequence:** `GREEN(A) -> YELLOW(A->B) -> ALL_RED(B) -> GREEN(B)`. Direct `GREEN(A) -> GREEN(B)` is rejected.
3. **Non-shortened clearance:** `YELLOW` (`>= 5000ms`) and `ALL_RED` (`>= 2000ms`) durations count from the controller's `ACK` timestamp (`stageConfirmedAt`), never from command send time.
4. **ACK-gated `GREEN`:** `GREEN` can only be entered after the controller confirms `ALL_RED` (`actualSignals` all `RED`) and `allRedMs` has elapsed.
5. **Non-negative queues:** Queues are set-backed (`VehicleQueue` keyed by `vehicleId`); clearing an unseen vehicle is a safe no-op.
6. **Intent-only commands:** Clients submit intents (`MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`), never raw signal colors.
7. **`DEGRADED` fail-safe:** Any `DEGRADED` state enforces all `desiredSignals = RED`.

In tests, invariant violations throw `InvariantViolationError`; in production (`throwOnInvariantViolation = false`), any violation forces `DEGRADED(INVARIANT_VIOLATION)` with all signals `RED`.

### Deterministic Scheduling Formula (`scheduler.js`)
While `mode === AUTOMATIC` and `stage === GREEN` (`CONFIRMED`), each phase $P$ is scored as:

$$\text{score}(P) = w_{\text{queue}} \cdot Q(P) + w_{\text{priority}} \cdot \text{Pri}(P) + w_{\text{wait}} \cdot W_{\max}(P) + S(P)$$

- $Q(P)$: number of waiting vehicles in $P$'s directions
- $\text{Pri}(P)$: sum of priority weights (`EMERGENCY=100`, `TRUCK=5`, `FORKLIFT=3`, `EMPLOYEE_VEHICLE=1`)
- $W_{\max}(P)$: seconds the oldest vehicle in $P$ has waited (using server receive time, capped at `waitCapSec = 120`)
- $S(P)$: `starvationBonus` (`500`) if $P$ is not active, $Q(P) > 0$, and $W_{\max}(P) \ge \text{starvationAfterSec}$ (`45s`); else `0`

Decision rules in `decideNext`:
1. Waiting `EMERGENCY` in another phase $\rightarrow$ immediate `YELLOW` preemption (handled by `policies.js`, ignoring `minGreenMs`).
2. `elapsedGreen < minGreenMs` (`10s`) $\rightarrow$ `STAY`.
3. No vehicles waiting in other phases $\rightarrow$ `STAY` (prevents idle flapping).
4. `elapsedGreen >= maxGreenMs` (`30s`) with demand elsewhere $\rightarrow$ `SWITCH` to highest-priority other phase.
5. Best other phase has `starvationActive` or `score(best) > score(active) + switchMargin` (`3`) $\rightarrow$ `SWITCH`.
6. Otherwise $\rightarrow$ `STAY`. Tie-breaks: higher `Wmax`, then lexicographically smaller `phase.id`.

### Emergency & Manual Arbitration (`policies.js`) & Fail-Safe
- **Mode Precedence:** `DEGRADED > EMERGENCY > MANUAL > AUTOMATIC`.
- **Emergency Preemption:** Activates while any non-suppressed `EMERGENCY` vehicle is waiting (oldest emergency first). Never skips `YELLOW` or `ALL_RED`: if another phase is `GREEN`, immediately starts `YELLOW`; if already in `YELLOW` or `ALL_RED`, retargets `nextPhase` without shortening timers. `emergencyMaxHoldMs` (`90s` after getting `GREEN`) guards against lost `VEHICLE_CLEARED` events by logging `EMERGENCY_HOLD_EXPIRED`, suppressing the stuck vehicle ID until cleared, and returning to `AUTOMATIC`. Emergencies arriving while `DEGRADED` are queued and audited (`EMERGENCY_WHILE_DEGRADED`) without changing signals.
- **Manual Override:** Single-holder lock (`MANUAL_LOCKED_BY_OTHER` -> `409` for competing operators; same operator can retarget or renew TTL up to `300s`, default `60s`). Rejected during `EMERGENCY` (`409 EMERGENCY_ACTIVE`) or `DEGRADED` (`409 DEGRADED`). An emergency arriving during `MANUAL` preempts and cancels the lock (`MANUAL_PREEMPTED_BY_EMERGENCY`). Optional `command_id` guarantees idempotent replay via `processed_commands`.
- **Desired vs. Actual Fail-Safe:** `NACK`, `OFFLINE`, `ACK_TIMEOUT` (`3000ms`), signal `DIVERGENCE`, or hardware conflicting-green reports enter `DEGRADED` (`ALL_RED` fail-safe command sent once). Late ACKs are audited as `LATE_ACK` (`LATE_ACKED` in `controller_commands`) and never auto-recover. Recovery via `RETURN_TO_AUTOMATIC` is allowed only if `controller.status !== OFFLINE` and restarts through `ALL_RED` + ACK gate.

---

## 3. Crash Recovery Protocol

Implemented in `server/src/application/bootRecovery.js` and `BOOT_RECOVERY` in `stateMachine.js`:
1. On startup, `JunctionManager.hydrateFromRepo()` loads `junctions`, `junction_state`, `queue_entries`, and `vehicle_tracks` from SQLite.
2. **Distrust hardware state:** `actual_signals` is reset to `null`, `controller.status` is set to `UNKNOWN`, and any `PENDING` entries in `controller_commands` are marked `ABANDONED`.
3. Audits `CRASH_RECOVERY_STARTED` with `{ lastStage, lastMode, nextMode, nextPhase }`.
4. **Force `ALL_RED`:** Issues a fresh `ALL_RED` controller command with `ACK_TIMEOUT`, waits for `ACK` + `allRedMs`, and only then transitions to `GREEN` through the normal ACK-gated path.
5. **Mode reconciliation:** Former `MANUAL` locks are released (`MANUAL_CLEARED_ON_RECOVERY`); `EMERGENCY` is recomputed from persisted `queue_entries`; `DEGRADED` stays `DEGRADED` until an operator explicitly recovers.
6. Waiting vehicles and their original `arrived_at` timestamps survive restarts. If no `ACK` arrives during recovery, the junction enters `DEGRADED(ACK_TIMEOUT)`.

---

## 4. Assumptions / Questions / Requirement Issues

- **A1 ("Conflicting greens"):** Modeled at the *phase* level (e.g., `NS = {NORTH, SOUTH}` vs `EW = {EAST, WEST}`), where `NORTH` and `SOUTH` may be `GREEN` together. Stricter policies (single direction at a time) can be expressed purely via junction phase config without code changes.
- **A2 (Telemetry payload fields):** Added required `event_type` (`VEHICLE_ARRIVED | VEHICLE_CLEARED`), `junction_id`, and `direction` alongside `event_id`, `vehicle_id`, `vehicle_type`, `sequence_no`, and `timestamp`.
- **A3 (`sequence_no` scope):** Monotonic per `(junction_id, vehicle_id)` so out-of-order `CLEARED(seq 2)` before `ARRIVED(seq 1)` converges safely without blocking unrelated vehicles.
- **A4 (Unknown `VEHICLE_CLEARED`):** Treated as a no-op on the queue while recording `last_seq`, preventing late `ARRIVED` events from resurrecting cleared vehicles and keeping queues $\ge 0$.
- **A5 (Clearance timing basis):** `yellowMs` and `allRedMs` begin when the controller `ACK`s the stage command rather than on send, guaranteeing full physical clearance even under controller latency.
- **A6 (Emergency vs. manual):** Emergency preemption cancels the active manual lock (`MANUAL_PREEMPTED_BY_EMERGENCY`) instead of suspending and auto-resuming it, prioritizing safety clarity.
- **A7 (Clock skew):** Client `timestamp` is stored in `audit_log.details`, while server receive time drives queue wait durations and scheduling.
- **A8 (Fail-safe state):** `ALL_RED` is the fail-safe signal state rather than flashing red/amber.
- **A9 (Operator identity):** Authentication/RBAC is out of scope, so `operator_id` is accepted as a trusted string.
- **A10 (Transport):** REST API + 1s polling implemented; MQTT ingestion is omitted as optional/bonus.

---

## 5. Implementation Status & Next Steps

| Area | Status | Notes |
|---|---|---|
| Pure Domain Engine (FSM, Invariants, Scheduler, Policies, Ordering) | **Completed** | Framework-agnostic ES modules with full JSDoc typedefs |
| SQLite WAL Persistence & Immutable Audit Log | **Completed** | Append-only triggers, atomic transactions, cursor pagination |
| Per-Junction Actor, Non-Blocking Timers & Boot Recovery | **Completed** | 200-event race test, real `SIGKILL` crash test, 10k-event fuzz test |
| Simulated Controller & Desired-vs-Actual Fail-Safe | **Completed** | `AUTO`/`MANUAL_ACK`, `NACK`, `OFFLINE`, `ACK_TIMEOUT`, `LATE_ACK`, divergence |
| REST API & Seeded Default Junction | **Completed** | Zod validation, error envelope, Supertest integration tests |
| React Operator Console | **Completed** | 1s polling, offline banner, desired/actual SVG, simulation + stress test, filterable audit table, junction switcher & creation form |
| Automated Test Suite | **Completed** | 10 test files, 47 passing Vitest suites (incl. 10k-event seeded fuzz test) |
| SSE Stream / MQTT Adapter / Prometheus `/metrics` | **Not Implemented** | Stretch items; polling at 1s + REST ingestion cover core requirements |
| Manual Suspend-and-Resume After Emergency | **Not Implemented** | Emergency cancels manual lock per A6 |
| Operator Authentication / RBAC | **Not Implemented** | Out of scope per A9 |

**Next Steps (Production Hardening):** Add JWT/OIDC operator authentication, PostgreSQL repository adapter with row locking for multi-instance deployments, and optional MQTT/SSE adapters.

---

## 6. AI / Tool Usage

AI coding assistance was used throughout implementation for scaffolding, code generation, test authoring, and documentation, with every phase verified by local Vitest suites, Vite production builds, real `SIGKILL` crash tests, and secret scans. A phase-by-phase log is maintained in [docs/ai-usage-log.md](docs/ai-usage-log.md).
