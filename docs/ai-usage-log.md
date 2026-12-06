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
