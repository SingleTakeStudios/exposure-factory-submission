# Exposure service — stage 1

Plain Node.js (no npm dependencies), single file `server.js`.

Build and start (one command):

    docker build -t exposure-s1 . && docker run --rm -e PORT=8080 -p 8080:8080 exposure-s1

The service reads `PORT` (default 8080) and keeps state in a write-ahead journal at
`$DATA_DIR/journal.log` (`/data` in the image, in the container filesystem so it survives a
container restart / `kill -9`). Every state-changing response is fsynced to the journal before
it is sent; on start the journal is replayed.

Without Docker: `PORT=8080 DATA_DIR=./data node server.js` (Node 18+).

Choices: `POST /tokens` accepts `{team_id,token,day}` (team), `{feed:true,token,day}` or
`{scanner:true,token,day}`; `{role:"team"|"feed"|"scanner", ...}` is also accepted.
