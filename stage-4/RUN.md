# Exposure service — stage 4

Plain Node.js (no npm dependencies), single file `server.js`.

Build and start (one command):

    docker build -t exposure-s4 . && docker run --rm -e PORT=8080 -p 8080:8080 exposure-s4

Reads `PORT` (default 8080). State is a write-ahead journal at `$DATA_DIR/journal.log`
(`/data` in the image); every state-changing response is fsynced before it is sent, and the
journal is replayed on start, so state and idempotency keys survive `kill -9`.

Dashboard: `http://localhost:8080/dashboard` (no token; the page asks for the ops token).

Notes:
- Ecosystems plain/wren/heron/crane with their own version parsing and order.
- `POST /_test/import` accepts stage-2 exports (`exposure-journal/2`) and stage-1 exports
  (`exposure-journal/1`); stage-1 records are replayed with stage-1 semantics so responses
  completed before the export are repeated byte for byte (packages are `plain`).
- `POST /tokens` accepts `{team_id|feed:true|scanner:true|role, token, day}`; a `team_id` next to
  `feed`/`scanner`/`role` is tolerated.
- Stage 3: releases carry `requires`; exposures carry `via`; `as_of` on `GET /exposures`, `/summary`
  and `/deployments/{id}`; plans honour requirement groups (a deployment's upgrades are validated
  together). `/_test/import` accepts stage-1, stage-2 and stage-3 exports; older records are replayed
  with their own stage's semantics so completed responses repeat exactly, and `as_of` must then be
  at least the highest day the document recorded.
- Stage 4: advisory amendments/withdrawals (`amended_day`, `withdrawn_day`, `409 withdrawn`), exploited
  `since` (`409 before_publication`), exposures derived by moment (scans up to 14 days late; older is
  `409 stale_time`), `fix_by` from the severity on the day read, `known` with `as_of` (replays the first
  accepted requests, up to the first with a day above `known`), `POST /acceptances` (accepted exposures
  are not overdue, weigh 0 and are left off plans). `/_test/import` also accepts stage-3 exports
  (`exposure-journal/3`); after it, scans before the recorded highest day are `409 stale_time` and `known`
  below that day is `422`. Export format is `exposure-journal/4`.
- Plan search uses a deterministic work budget (no clock cut-off) for stage-4 state.
