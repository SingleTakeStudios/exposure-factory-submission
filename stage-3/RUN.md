# Exposure service — stage 3

Plain Node.js (no npm dependencies), single file `server.js`.

Build and start (one command):

    docker build -t exposure-s3 . && docker run --rm -e PORT=8080 -p 8080:8080 exposure-s3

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
