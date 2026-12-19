# FACTORY.md

A four-seat factory in Band Desktop. A coordinator splits and routes work, an
implementer writes it, a reviewer independently checks it, and a ui-tester checks
anything a person sees in a browser. The mandates are generic: they describe how
the seats work, and none names a problem. Pointing them at a different specification
needs no edits.

## Seats

| Seat | Owns | Never does |
|---|---|---|
| `coordinator` | Splitting a stage into scoped work items, briefing seats, tracking each item to a verdict, the final report | Writes or edits source |
| `implementer` | Writing the code in the result repository, committing in small steps, handing off a committed revision | Reviews its own work; reads test files to infer answers |
| `reviewer` | Checking the exact committed revision against the full requirements, including cases the shipped checks skip | Edits the implementation |
| `ui-tester` | Driving the interface in a real browser, checking states and layout at desktop and phone widths, rejecting with screenshots and steps | Edits the implementation |

All four run Claude Code with `claude-sonnet-5-5` on a Claude subscription. Effort:
coordinator low, implementer medium, reviewer medium, ui-tester low. Each seat's
working folder is the result repository. Each seat's Band instructions are the text of
its file in `mandates/`, loaded with `band agent instructions set`. Band's library
skills are turned off for all four.

Band also adds its own built-in briefing to every seat (messaging and tool use). It is
not ours and we cannot change it.

## Setup

1. Install Band Desktop and sign in.
2. Create four seats with `band agent create`: `claude-code-cli` transport,
   subscription auth, `local_config` context (Band refuses `bare` mode with a
   subscription login), model and effort as above, working folder set to the result
   repository, each with its own `--session` name.
3. Set each seat's instructions from its mandate file and turn skills off.
4. Start with an empty result repository containing only `mandates/` and a
   `.gitignore`. Create a room, add all four seats, and send the lead prompt to
   `@coordinator` once.

## Design choices and what they cost

- **Pasted handoffs.** The coordinator puts the complete task and requirements into each
  handoff and gives the reviewer and ui-tester the same text. They cannot inherit the
  implementer's reading of the spec. Cost: longer messages.
- **Independent review of an exact revision.** The reviewer checks out the committed
  revision itself, builds it and exercises the running service. The implementer's claims
  count for nothing without evidence.
- **Reviewer attacks what the supplied checks never ask.** Boundaries, malformed input,
  concurrency, restarts, resource limits. Cost: slower acceptance.
- **A separate ui-tester.** Added after our first full run, where almost no browser
  checking happened. It looks at the interface at a wide and a phone width.
- **Coordinator writes no code, and adds no requirements** beyond the stage's
  specification. This keeps the work spread across seats and the code traceable to the room.
- **No human input after dispatch.** Every mandate says never to ask the human for
  clarification or approval. Blockers are recorded as the stage outcome instead.
- **Short mandates.** About 20 lines each.

## How the factory catches bad work

The reviewer rejects with specifics (what failed, how to reproduce it, which requirement
it violates), and the fix returns through the room as a new commit. In the submitted run
the coordinator's final report lists these rejections, each of which changed the work:

- **Stage 2:** plan time over the 1 s per-request limit at 1000 slots.
- **Stage 3:** a rule failing on deployments with more than 8 packages, then plan timing.
- **Stage 4:** exports from stage 3 containing a stale-scan refusal failed to import.

The reviewer also ran Docker builds and restarts, brute-force fuzzing of two of the
planning rules, and an independent model of the stage-4 history (about 1,260 checks).
The ui-tester passed the dashboard in a real browser at stages 2 to 4. It left one
cosmetic phone-layout alignment issue.

## What we tried that failed

- **Band's default "Express" team.** Its lead is told to ask the user to settle
  ambiguities and to escalate disagreements, which breaks the rule against asking the
  human after dispatch. It also works on a separate branch and worktree rather than in
  the result repository. Replaced with our own mandates.
- **`bare` context mode with a subscription login.** Refused by Band. Seats run in
  `local_config`, so they load the host Claude Code setup (listed below).
- **Open-weight seats on local hardware.** Not used. The available machines were an
  RTX 4060 (8 GB VRAM), a Mac mini M4 (24 GB) and a MacBook Air, which in our judgement
  host models too small for the later stages.
- **A stronger reviewer model.** One attempt put the reviewer on Opus. The seats share
  one subscription, and that run used the whole 5-hour usage window in about two
  hours; the reviewer then stopped with a usage-limit error before it could confirm
  stage 4. We went back to Sonnet for every seat.

## What the seats load besides their mandate

The seats run in `local_config`, so they load the host Claude Code setup. For the
submitted run that was:

- **Plugin:** `band-peer@jam` (Band messaging). The `clangd-lsp` plugin was disabled.
- **Slash command:** `/jam` (installed by Band, disabled for model invocation).
- **Skills synced from claude.ai** (`~/.claude/skills/synced`, general-purpose, none
  specific to this task): built-in-browser, chrome-browser, computer-use,
  deep-research, docs, docx, google-workspace, import-memory, morning, pdf, pptx,
  skill-creator, xlsx. We could not stop Claude re-syncing this folder, so they are
  listed rather than removed.
- **Memory:** disabled; the seats' project memory folders were empty. No global
  `CLAUDE.md`.

## Measured time and cost

Submitted run, one room, one dispatch, all times from the room log (UTC):

- **Dispatch** 00:44. **Final report** 02:08. About 1 hour 25 minutes.
- Stage 1 accepted 00:49 (about 5 min), stage 2 at 00:59 (about 10 min), stage 3 at
  01:50 (about 51 min), stage 4 and the final report at 02:08 (about 18 min).
- **Tokens (`usage.json`, 4 seat sessions, all `claude-sonnet-5-5`):** 397,942 output
  tokens; 62.1 M cache-read, 0.9 M cache-write, 912 uncached input. Band showed a room
  cost of about $13.83.
- **Stages reached:** 4. On our machine the harness (`--all --mode isolated`) claims
  stage 4 on the shipped checks. That is only a small share of the full tests.
- **Human input in the room:** the single dispatch message.

## Known risks (from the coordinator's final report)

- Plan time at maximum volume with dense dependencies is about 750 ms at 2 vCPU, against
  the 1 s limit. On slower hardware it may exceed it.
- "Upgrades that fail" has no API of its own and was checked only implicitly.
- Plan quality was never compared against the starting policy in the spec.

## History of earlier attempts

This repository holds one submitted run. Earlier full runs are not submitted:

- A first run with three seats (no ui-tester) finished all four stages in about 56
  minutes in another repository. Its coordinator never posted a final report.
- A second run with four seats and an Opus reviewer is not included. It stopped at
  stage 4 when the usage limit was reached, before the reviewer confirmed the last rework.
- The README, mandates and this file were drafted with an AI assistant. All `stage-*`
  code comes from the seats.
