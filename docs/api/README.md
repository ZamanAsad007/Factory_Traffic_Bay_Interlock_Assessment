# Factory Traffic & Bay Interlock — REST API Documentation

Complete HTTP API reference for the **Factory Floor Traffic & Bay Interlock System**.

- **Default Local Base URL:** `http://localhost:4000`
- **Live Render Base URL:** `https://factory-traffic-bay-interlock-assessment.onrender.com`
- **Content Type:** `application/json` (body size limit: `100kb`)
- **CORS:** Allows `GET`, `POST`, `OPTIONS` from `CORS_ORIGIN` (default `http://localhost:5173`)
- **Postman Collection:** [factory-interlock.postman_collection.json](./factory-interlock.postman_collection.json)
- **Postman Environment:** [local.postman_environment.json](./local.postman_environment.json)

---

## Postman Quickstart

1. Open Postman and click **Import**.
2. Import both [factory-interlock.postman_collection.json](./factory-interlock.postman_collection.json) and [local.postman_environment.json](./local.postman_environment.json).
3. Select the **Factory Interlock Local** environment (`baseUrl = http://localhost:4000`, `junctionId = A`, `operatorId = operator-1`).
4. Start the backend (`npm run dev` or `npm --workspace=server start`) and run **1. Health & Junctions -> Health Check**.

---

## Standard Error Envelope

All `4xx` and `5xx` responses follow a consistent JSON envelope:

```json
{
  "error": {
    "code": "MANUAL_LOCKED_BY_OTHER",
    "message": "Junction \"A\" is currently locked by operator \"operator-1\"",
    "details": {
      "holder": "operator-1",
      "expires_at": "2026-12-07T04:10:00.000Z"
    }
  }
}
```

### Error Codes

| HTTP Status | `error.code` | Cause |
|---|---|---|
| `400` | `INVALID_JSON` | Malformed JSON body |
| `400` | `VALIDATION_ERROR` | Zod schema failure or unconfigured direction for junction |
| `400` | `INVALID_JUNCTION_CONFIG` | Invalid `phases`, `timings` (e.g. `yellowMs < 5000`, `allRedMs < 2000`, `ackTimeoutMs >= yellowMs`), or `scoring` |
| `404` | `NOT_FOUND` | Unknown `junction_id` |
| `404` | `ROUTE_NOT_FOUND` | Unmatched API path |
| `409` | `JUNCTION_EXISTS` | `POST /api/junctions` with an existing `id` |
| `409` | `MANUAL_LOCKED_BY_OTHER` | Another operator holds the active manual lock |
| `409` | `EMERGENCY_ACTIVE` | Manual override or return-to-auto blocked while an emergency is active |
| `409` | `DEGRADED` | `MANUAL_GREEN_REQUEST` rejected while junction is `DEGRADED` |
| `409` | `CONTROLLER_OFFLINE` | `RETURN_TO_AUTOMATIC` rejected while `controller.status === "OFFLINE"` |
| `409` | `COMMAND_ID_CONFLICT` | Same `command_id` reused on a different junction |
| `413` | `PAYLOAD_TOO_LARGE` | Request body exceeds `100kb` |
| `500` | `INTERNAL_ERROR` | Unexpected internal error |

---

## Endpoints

### 1. Health

#### `GET /api/health`
Returns server liveness and authoritative server UTC timestamp.

**Response `200 OK`**
```json
{
  "status": "ok",
  "server_time": "2026-12-07T04:00:00.000Z"
}
```

---

### 2. Junctions

#### `GET /api/junctions`
Lists live snapshots for all registered junctions.

**Response `200 OK`**
```json
{
  "items": [
    {
      "id": "A",
      "name": "Junction A",
      "version": 3,
      "mode": "AUTOMATIC",
      "stage": "GREEN",
      "stage_status": "CONFIRMED",
      "active_phase": "NS",
      "next_phase": null,
      "phases": [
        { "id": "NS", "directions": ["NORTH", "SOUTH"] },
        { "id": "EW", "directions": ["EAST", "WEST"] }
      ],
      "desired_signals": {
        "NORTH": "GREEN",
        "SOUTH": "GREEN",
        "EAST": "RED",
        "WEST": "RED"
      },
      "actual_signals": {
        "NORTH": "GREEN",
        "SOUTH": "GREEN",
        "EAST": "RED",
        "WEST": "RED"
      },
      "controller": {
        "status": "ONLINE",
        "pending_command_id": null,
        "last_ack_at": "2026-12-07T04:00:00.150Z"
      },
      "queues": {
        "NORTH": [],
        "SOUTH": [],
        "EAST": [],
        "WEST": []
      },
      "queue_counts": {
        "NORTH": 0,
        "SOUTH": 0,
        "EAST": 0,
        "WEST": 0
      },
      "manual": null,
      "emergency": null,
      "degraded_reason": null,
      "stage_deadline_at": null,
      "server_time": "2026-12-07T04:00:05.000Z",
      "stage_confirmed_at": "2026-12-07T04:00:00.150Z",
      "is_green": true
    }
  ]
}
```

#### `GET /api/junctions/:id`
Fetches the live snapshot for a single junction.

- **Path Param:** `id` (e.g. `A`)
- **Responses:** `200 OK` (snapshot object shown above) | `404 NOT_FOUND`

#### `POST /api/junctions`
Creates and registers a new junction dynamically. Starts safely in `ALL_RED` (`AWAITING_ACK`) targeting the first configured phase.

**Request Body**
| Field | Type | Required | Notes |
|---|---|---|---|
| `id` | `string` | Yes | `^[A-Za-z0-9_-]{1,64}$` |
| `name` | `string` | Yes | Non-empty display name |
| `phases` | `Array<{ id, directions }>` | No | At least 2 phases; defaults to `NS` + `EW`. Allowed directions: `NORTH`, `SOUTH`, `EAST`, `WEST` (each direction may appear in at most one phase) |
| `timings` | `object` | No | Optional overrides: `yellowMs` (`>= 5000`), `allRedMs` (`>= 2000`), `ackTimeoutMs` (`> 0` and `< yellowMs`), `minGreenMs` (`>= 0`), `maxGreenMs` (`>= minGreenMs`), `tickMs` (`> 0`), `manualDefaultTtlMs` (`> 0`), `manualMaxTtlMs` (`>= manualDefaultTtlMs`), `emergencyMaxHoldMs` (`> 0`) |
| `scoring` | `object` | No | Optional overrides: `wQueue`, `wPriority`, `wWaitPerSec`, `waitCapSec` (`> 0`), `switchMargin`, `starvationAfterSec`, `starvationBonus` (all `>= 0`) |

**Example Request (3-Arm T-Junction)**
```json
{
  "id": "B",
  "name": "Bay B (3-Arm)",
  "phases": [
    { "id": "NS", "directions": ["NORTH", "SOUTH"] },
    { "id": "E", "directions": ["EAST"] }
  ]
}
```

**Responses:** `201 Created` (initial junction snapshot) | `400 INVALID_JUNCTION_CONFIG` | `409 JUNCTION_EXISTS`

---

### 3. Telemetry Ingestion

#### `POST /api/telemetry/events`
Ingests a vehicle arrival or clearance event. Deduplicated by `event_id` and ordered per `(junction_id, vehicle_id)` using `sequence_no`.

**Request Body**
| Field | Type | Required | Constraints |
|---|---|---|---|
| `event_id` | `string` | Yes | `1..128` chars (idempotency key) |
| `event_type` | `string` | Yes | `VEHICLE_ARRIVED` \| `VEHICLE_CLEARED` |
| `junction_id` | `string` | Yes | `1..64` chars; must exist |
| `direction` | `string` | Yes | `NORTH` \| `SOUTH` \| `EAST` \| `WEST` (must be configured on the junction) |
| `vehicle_id` | `string` | Yes | `1..128` chars |
| `vehicle_type` | `string` | Yes | `EMERGENCY` \| `TRUCK` \| `FORKLIFT` \| `EMPLOYEE_VEHICLE` |
| `sequence_no` | `integer` | Yes | `>= 0` |
| `timestamp` | `string` | Yes | Valid ISO-8601 timestamp |

**Example Request**
```json
{
  "event_id": "evt-001",
  "event_type": "VEHICLE_ARRIVED",
  "junction_id": "A",
  "direction": "EAST",
  "vehicle_id": "FK-102",
  "vehicle_type": "FORKLIFT",
  "sequence_no": 1,
  "timestamp": "2026-12-07T04:00:00.000Z"
}
```

**Responses**
- `202 Accepted` — Event applied:
  ```json
  { "status": "APPLIED", "event_id": "evt-001" }
  ```
- `200 OK` — Duplicate `event_id`:
  ```json
  {
    "status": "DUPLICATE",
    "event_id": "evt-001",
    "original_outcome": { "status": "APPLIED" }
  }
  ```
- `200 OK` — Stale `sequence_no` (`sequence_no <= last_seq` for that vehicle):
  ```json
  { "status": "STALE_IGNORED", "event_id": "evt-002" }
  ```
- `400 VALIDATION_ERROR` | `404 NOT_FOUND`

---

### 4. Operator Commands

#### `POST /api/junctions/:id/commands`
Submits an operator intent command (clients never write raw signal colors).

**Variant A: `MANUAL_GREEN_REQUEST`**
```json
{
  "type": "MANUAL_GREEN_REQUEST",
  "direction": "EAST",
  "duration_sec": 60,
  "operator_id": "operator-1",
  "command_id": "cmd-001"
}
```
| Field | Type | Required | Constraints |
|---|---|---|---|
| `type` | `string` | Yes | `"MANUAL_GREEN_REQUEST"` |
| `direction` | `string` | Yes | `NORTH` \| `SOUTH` \| `EAST` \| `WEST` (configured on junction) |
| `duration_sec` | `number` | No | `> 0` and `<= 300` (defaults to `60`) |
| `operator_id` | `string` | Yes | `1..128` chars |
| `command_id` | `string` | No | `1..128` chars (idempotency key across retries) |

**Variant B: `RETURN_TO_AUTOMATIC`**
```json
{
  "type": "RETURN_TO_AUTOMATIC",
  "operator_id": "operator-1",
  "command_id": "cmd-002"
}
```
- Releases the operator's `MANUAL` lock, or recovers from `DEGRADED` if `controller.status !== "OFFLINE"` (re-entering `ALL_RED` + ACK gate).

**Response `202 Accepted`**
```json
{
  "outcome": {
    "accepted": true,
    "status": "APPLIED"
  },
  "snapshot": { "...": "full junction snapshot" }
}
```
Replaying the same `command_id` on the same junction returns `outcome.idempotent_replay: true` (or replays the original `409`/`400` error if it was rejected).

**Error Responses:** `400 VALIDATION_ERROR` | `404 NOT_FOUND` | `409 MANUAL_LOCKED_BY_OTHER` / `EMERGENCY_ACTIVE` / `DEGRADED` / `CONTROLLER_OFFLINE` / `COMMAND_ID_CONFLICT`

---

### 5. Audit History

#### `GET /api/junctions/:id/history`
Queries the immutable (append-only) SQLite audit log with optional filters and keyset cursor pagination (`ORDER BY id DESC`).

**Query Parameters**
| Param | Type | Required | Constraints |
|---|---|---|---|
| `type` | `string` | No | Exact audit event type (e.g. `VEHICLE_ARRIVED`, `STAGE_CHANGED`, `DEGRADED_ENTERED`) |
| `direction` | `string` | No | `NORTH` \| `SOUTH` \| `EAST` \| `WEST` |
| `mode` | `string` | No | `AUTOMATIC` \| `MANUAL` \| `EMERGENCY` \| `DEGRADED` |
| `from` | `string \| number` | No | Epoch ms or ISO-8601 timestamp (`ts >= from`) |
| `to` | `string \| number` | No | Epoch ms or ISO-8601 timestamp (`ts <= to`) |
| `limit` | `integer` | No | `1..500` (default `50`) |
| `cursor` | `integer` | No | Positive integer `id` from previous `next_cursor` (`id < cursor`) |

**Response `200 OK`**
```json
{
  "items": [
    {
      "id": 42,
      "ts": "2026-12-07T04:00:05.000Z",
      "ts_ms": 1796616005000,
      "junction_id": "A",
      "type": "STAGE_CHANGED",
      "direction": null,
      "mode": "AUTOMATIC",
      "actor": "system",
      "details": {
        "fromStage": "ALL_RED",
        "toStage": "GREEN",
        "activePhase": "NS"
      }
    }
  ],
  "next_cursor": 41
}
```

---

### 6. Simulated Controller

#### `POST /api/controller/behavior`
Configures whether the simulated PLC controller automatically ACKs commands or holds them for manual `POST /api/controller/ack` testing.

**Request Body**
```json
{
  "junction_id": "A",
  "behavior": "MANUAL_ACK"
}
```
- `behavior`: `"AUTO"` (default; auto-ACKs after ~150ms) \| `"MANUAL_ACK"` (holds pending command until `/api/controller/ack` is called)

**Response `200 OK`**
```json
{
  "junction_id": "A",
  "behavior": "MANUAL_ACK"
}
```

#### `POST /api/controller/ack`
Submits an immediate/delayed controller report (`ACK`, `NACK`, `OFFLINE`, or divergent `reported_signals`) for the current pending command, or **arms** a one-shot response for the next command if no command is currently pending.

**Request Body**
| Field | Type | Required | Constraints |
|---|---|---|---|
| `junction_id` | `string` | Yes | Existing junction ID |
| `result` | `string` | Yes | `ACK` \| `NACK` \| `OFFLINE` |
| `delay_ms` | `integer` | No | `0..120000` (e.g. `> 3000` triggers `ACK_TIMEOUT` followed by `LATE_ACK`) |
| `command_id` | `string` | No | Explicit target command ID; defaults to current pending command |
| `reported_signals` | `Record<Direction, Signal>` | No | Optional map of `NORTH`/`SOUTH`/`EAST`/`WEST` -> `GREEN`/`YELLOW`/`RED` to test signal divergence or conflicting-green detection |

**Response `202 Accepted` (when pending or `command_id` provided)**
```json
{
  "status": "DISPATCHED",
  "junction_id": "A",
  "command_id": "cmd-A-v5",
  "result": "ACK",
  "delay_ms": 0
}
```

**Response `202 Accepted` (when no command is pending — armed for next command)**
```json
{
  "status": "ARMED",
  "junction_id": "A",
  "armed": {
    "result": "NACK"
  }
}
```

---

## End-to-End `curl` Walkthroughs

### Simulate Fail-Safe Divergence & Recovery
```bash
# 1. Force a divergence report on the next command (NORTH=GREEN when desired is RED)
curl -s -X POST http://localhost:4000/api/controller/ack \
  -H "Content-Type: application/json" \
  -d '{"junction_id":"A","result":"ACK","reported_signals":{"NORTH":"GREEN","SOUTH":"GREEN","EAST":"GREEN","WEST":"RED"}}'

# 2. Trigger a manual request so a controller command is emitted and hits the armed report
curl -s -X POST http://localhost:4000/api/junctions/A/commands \
  -H "Content-Type: application/json" \
  -d '{"type":"MANUAL_GREEN_REQUEST","direction":"EAST","operator_id":"operator-1"}'

# 3. Verify mode is DEGRADED with all desired_signals RED
curl -s http://localhost:4000/api/junctions/A

# 4. Recover back to AUTOMATIC (re-enters ALL_RED + ACK gate)
curl -s -X POST http://localhost:4000/api/junctions/A/commands \
  -H "Content-Type: application/json" \
  -d '{"type":"RETURN_TO_AUTOMATIC","operator_id":"operator-1"}'
```
