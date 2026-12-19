# Single Take Studios: Dark Factory Hackathon entry

Team: Single Take Studios
Track: `exposure`

This repository is a software factory built in Band Desktop, and the four stages
of the service it built.

## How to read this repository

| Path | What it is |
|---|---|
| `FACTORY.md` | The factory: seats, design choices, failure handling, time and cost |
| `mandates/` | One file per seat, named after the seat. Each starts with its harness and model |
| `stage-1/` ... `stage-4/` | The service, one complete folder per stage. Each folder holds a `Dockerfile`, `RUN.md` and source, and each carries the previous stage forward |
| `room.json` | The Band room download for the submitted run, unedited |
| `usage.json` | Tokens used per model, from `harness usage` |

All code under `stage-*/` was written by the four seats in the room. No human wrote
or edited it. Git history is as the seats made it, with nothing amended, rebased or
squashed. Commits made after the run are limited to this README, `FACTORY.md`,
`room.json` and `usage.json`.

## Run a stage

Each stage folder is self-contained. Follow its `RUN.md`.

## Status

All four stages were built, reviewed and accepted in one room, with one dispatch.
`FACTORY.md` has the times, the rejections and the known risks.
