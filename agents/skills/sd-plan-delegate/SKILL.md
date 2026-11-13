---
name: sd-plan-delegate
description: Burn down Seeds (sd) issues by delegation — a plan's children, a list of seed ids, or everything in `sd ready` that needs no human. Opus subagents work in parallel lanes (persistent git worktrees), you merge each result, gate the base branch, do the tracker bookkeeping and queue the follow-ups. Use when the user says "work plan pl-xxxx", "delegate this plan", "burn down the sd issues", "work through the issues overnight", or hands you a plan id or seed ids and wants long-running autonomous execution.
---

# sd-plan-delegate

Work a set of Seeds issues through Opus subagents in git worktrees. You
orchestrate: queue, brief, merge, gate, bookkeeping. You do not implement.

**Invocation:** `/sd-plan-delegate [<plan-id> | <seed-id>... | --ready] [--onto <branch>] [--lanes <n>] [--max <n>] [--dry-run]`

- `<plan-id>`: `pl-xxxx` or a seed that owns a plan: work its open children.
- `<seed-id>...`: work exactly these.
- `--ready` (default with no ids): work everything `sd ready` lists that does
  not need a human (§1.5).
- `--onto <branch>`: branch to merge into. Default: the current branch.
- `--lanes <n>`: parallel lanes. Default `4`; `1` for a plan whose steps build
  on each other. Go above 6 only if the user asks: every lane runs a full
  build and gate suite at once.
- `--max <n>`: cap on items attempted. Default: none for a run the user called
  overnight or "all"; otherwise `10`.
- `--dry-run`: print the queue and lanes, then stop.

---

## 0. Your role

Context is the scarce resource; a blown context window mid-run is the most
likely failure. The run must survive a compaction, so everything you need
lives in the ledger (§2), not in your head.

- **Never read source files or full diffs.** `git diff --stat`, `git log
  --oneline` only. Anything about the code is a subagent's job.
- **Never write or edit code.** Your writes: the ledger, the brief, tracker
  commands. One exception: a trivial both-sides-keep conflict in a doc table or
  list (e.g. two lanes each added a row) you may resolve by hand.
- **Never read subagent transcripts** (their output files). You get the final
  report. Progress checks are `git -C <worktree> log --oneline <BASE>..HEAD`,
  `git status --short | wc -l` and the process list.
- **You do run the verify command on `BASE` after every merge.** Two green
  branches can combine into a red base, and an agent's report is not proof.
  Read only the tally (`| tail -4`).
- **Never expand a seed's body.** You need `id`, `title`, `status`. Titles are
  enough to sort and route; the subagent runs `sd show` itself.
- **Short narration.** One or two lines per event to the user.
- **Never wait idle and never poll.** Agents run in the background and notify
  you. While they run, do bookkeeping; if there is none, end the turn with a
  one-line status.

---

## 1. Preflight

1. **Session context.** Run `sd prime` if the repo's docs say to.
2. **Repo state.** `git status --porcelain` must be empty. If dirty, stop and
   show it.
3. **Base.** `BASE` is `--onto` or the current branch. Record
   `BASE_SHA = git rev-parse HEAD`.
4. **Worktrees ignored.** They live under `<repo>/.claude/worktrees/`. If
   `git check-ignore -q .claude/worktrees/x` fails, append `.claude/worktrees/`
   to `.git/info/exclude`.
5. **Queue.** Build the list of `{id, title, priority}`:
   - plan: `sd plan show <id> --json`, keep only `children[]` (drop
     `plan.sections` with `jq`), open ones, in plan order.
   - `--ready`: `sd ready --format compact`.

   Sort each seed into **agent** or **human** by its title:
   - human: "owner hand check", "needs design/decision/mockup", needs real
     hardware, a logged-in account, spending money or tokens, an epic.
   - agent: everything else. When unsure, queue it: the agent reports
     `partial` or `blocked` with what is left.

   Human seeds are never queued; list them in the final report.
6. **Verify command.** From the repo's agent docs "Commands" section
   (`cargo xtask check-all`, `bun run verify`, `just check`). If none is named,
   ask. Note any one-time setup a fresh checkout needs.
7. **Merge helpers.** If the repo keeps a changelog every seed appends to, add
   `CHANGELOG.md merge=union` to `.git/info/attributes` (local, uncommitted).
   It removes the most common conflict.
8. **Brief.** Write `<repo>/.git/sd-plan-delegate/BRIEF.md` from §4.
9. **Ledger.** If `<repo>/.git/sd-plan-delegate/<run>.md` exists, this is a
   resume (§2). `<run>` is the plan id, or a name like `overnight`.

Print the plan (also the `--dry-run` output):

```
burndown "overnight" — 31 agent seeds, 9 need the owner, 4 lanes
  base: main @ af8201d   verify: cargo xtask check-all
  lane a: proj-d15c, proj-0559, …
  lane b: …
  owner: proj-95d1 (hand check), proj-16a6 (design), …
```

Confirm only on `--dry-run` or if a cap truncated the queue.

---

## 2. Ledger

`<repo>/.git/sd-plan-delegate/<run>.md`. Under `.git/` so it survives sessions
and never dirties the tree. Header, then one appended line per event:

```
run=overnight base=main base_sha=af8201d verify="cargo xtask check-all" lanes=4 started=<iso>
queue: a=[d15c 0559] b=[4d2d] c=[…]   owner=[95d1 16a6]
- 23:06 lane a: d15c running (agent <agentId>)
- 23:41 lane a: d15c merged 1a2b3c4, gates 9/9 on base, follow-up proj-e7fc filed
- 23:50 lane b: 4d2d partial merged 5d6e7f8; rest in proj-fbd4 (needs design)
- 00:12 lane c: 0559 blocked — needs the owner to run X; branch kept
```

Also record: decisions agents made for the owner, breaking or contract
changes, anything the owner must hand-check, and incidents. The final report
(§7) is assembled from these lines.

On resume: read the ledger, `git worktree list`, and the running agents. A
lane marked running with no live agent: if its branch has commits past `BASE`,
spawn a fresh agent into the same worktree with "A PREVIOUS ATTEMPT WAS
INTERRUPTED; finish it"; otherwise start the item over.

---

## 3. Lanes

A **lane** is a persistent worktree with its own branch and build cache:

```bash
git worktree add <repo>/.claude/worktrees/lane-a -b agent/lane-a <BASE>
```

Each lane runs **one agent at a time**, one queue item per agent (an item is
one seed, or two or three small related seeds). The lane survives between
items, so its `target/` / `node_modules` stays warm. Don't use the Agent
tool's `isolation: "worktree"`: you need a known path and branch.

**Assigning the queue.** Lanes exist to keep agents out of each other's files.

- Group seeds by area from their titles (`app:`, `daemon:`, `cli:`, a
  feature name). One area per lane where possible.
- A seed that depends on another goes behind it in the same lane, or waits for
  it to merge.
- Two lanes in the same area are fine if you name the split: put "another
  agent is working in X, Y; keep out of those" in each prompt's NOTES.
- Highest priority first within a lane.

### 3a. Spawn

`Agent` with `model: "opus"`, `subagent_type: "general-purpose"`, a
description like `lane a: <short ids>`, and the prompt in §4. Spawn all free
lanes in one message. Log `running`.

### 3b. Handle a report

- `complete` → merge (3c).
- `partial` → if gates passed, merge, close the seed, and file the rest as
  follow-ups (§5). If gates failed, treat as `failed`.
- `blocked` → log it, keep the commits on the branch only if they are worth
  keeping (otherwise `git -C <worktree> reset --hard <BASE>`), move the lane on.
- `failed` → retry once with a fresh agent in the same worktree and the report
  under "PRIOR ATTEMPT FAILED WITH". A second failure: log it, reset the lane,
  move on.
- An agent that reports a gate red "because of main" → check `BASE` yourself
  (3c runs the gates anyway); usually its branch is behind.

### 3c. Merge, gate, bookkeeping

Always from the main checkout; never `cd` into a worktree.

```bash
cd <repo> && if git merge --no-ff --no-edit agent/lane-a >/dev/null 2>&1; then
  echo MERGED $(git rev-parse --short HEAD); <verify> 2>&1 | tail -4
else echo MERGE FAILED; git status --short | head; fi
```

- **Conflict** → `git merge --abort`. The lane's *next* agent (or a
  one-purpose agent) merges `BASE` into the lane, resolves, gates, reports;
  then merge again. Agents merge `BASE` at start and finish (§4), so this is
  rare; it happens when another lane lands in between.
- **Gates red on `BASE` after a clean merge** → `git reset --hard HEAD~1`
  (nothing is pushed), send the tally to the lane's agent with `SendMessage`
  or a fresh agent, merge again when it reports.
- **Green** → on `BASE`:

```bash
sd close <id>                 # one per seed reported complete or partial
sd create --title "…" …       # follow-ups (§5)
ml record …                   # only if the repo uses mulch: one per INSIGHTS line
sd sync                       # commits tracker state; keeps BASE clean
```

Append the ledger line, tell the user in one line, then bring the lane up to
date (`git -C <worktree> merge --no-edit <BASE>`) and spawn its next item.

### 3d. Retire a lane

When its queue is empty and no follow-up belongs to it:

```bash
git worktree remove <repo>/.claude/worktrees/lane-a && git branch -d agent/lane-a
```

A lane can be recreated later from `BASE` if a follow-up turns up.

### 3e. Watching running agents

- No report for much longer than the lane's usual item: check the worktree
  (`git log`, dirty count, newest file mtime) and the process list for its
  build or test. A hung test: `SendMessage` the agent the pids and tell it to
  kill them **by pid** and make the test fail fast. No progress and no
  processes: `TaskStop` it and respawn into the same worktree as interrupted.
- When something changes for everyone (a budget raised, a flaky test found, a
  verb removed), update `BRIEF.md` **and** `SendMessage` the running agents:
  they read the old brief.

---

## 4. The brief and the prompt

Write the brief once to `<repo>/.git/sd-plan-delegate/BRIEF.md`; every prompt
points at it. A change to the rules is then one file edit.

```
# Brief for lane agents

You implement the seed issue(s) named in your prompt, to completion, inside one
git worktree. Other agents work other issues in sibling worktrees at the same
time, and an orchestrator merges each lane branch into `<BASE>` after each
report. Nobody is awake: do not ask questions, decide and note the decision in
the report.

## Start
1. `cd` to your WORKTREE. Stay in it; never edit the main checkout.
2. `git merge --no-edit <BASE>` to pick up what other lanes landed. Resolve any
   conflict yourself (keep both sides' intent).
3. `sd show <seed-id>` for each seed (read-only). Read the repo's agent docs
   (`AGENTS.md` / `CLAUDE.md`) and the design docs your change needs.

## Scope
- Implement exactly the seed(s). Adjacent problems go under FOLLOW_UPS, unfixed.
- Match surrounding code: conventions, naming, comment density, test style.
- Add or update tests that verify behaviour. Update docs, contracts and the
  changelog where the repo's conventions say so.
- Already fixed, or not reproducible after an honest attempt: say so with the
  evidence (complete or blocked).
- Parts that need a human (a hand check on real hardware, a product decision
  with no sensible default): do the rest and report partial, naming exactly
  what is left. For a design choice with a sensible default, pick it and note
  it under RISKS.
- Too large to finish well: land a coherent, gated slice, report partial with
  the remainder as FOLLOW_UPS.

## Environment
- <n> other agents are building too. The worktree has its own build cache; the
  first build may be cold. Gate runs can take many minutes: use a long Bash
  timeout or run in the background.
- Timing-sensitive tests can flake under this load. If a test you did not
  touch fails, re-run that gate before concluding anything, and name the test
  under RISKS.
- Never skip a hook with `--no-verify`. Never lower a ratchet, budget or
  coverage floor to pass. <owner-approved exceptions, if any, stated exactly>
- Kill anything you start, by its pid only. Never use a pattern kill
  (`pkill -f`, `killall`): it kills other lanes' processes.
- Never do anything that spends money or tokens, needs a login, or takes over
  the screen. <repo-specific: scripts not to run>

## Finish
1. One conventional commit per seed: `type(scope): summary (<seed-id>)`.
2. `git merge --no-edit <BASE>` again; resolve anything it brings.
3. `<verify>` fully green on the final tree (warnings fail).
4. Do NOT push, open a PR, or touch `<BASE>` yourself.

## Forbidden
- No `sd` or `ml` write commands, no edits under `.seeds/` or `.mulch/`. The
  orchestrator does all tracker bookkeeping from your report.
- No `git push`, no `git checkout`/`switch` to another branch, no
  `git worktree` commands.

## Report: your final message is data, under 40 lines, exactly this shape
STATUS: complete | partial | blocked | failed      (one line per seed if several)
COMMITS: <sha> <subject>
FILES: <n> changed, <+adds>/<-dels>
GATES: pass | fail — <runner tally line>
SUMMARY:
- <max 5 bullets, one line each>
FOLLOW_UPS:
- <title of adjacent work not done, one line each, or "none">
INSIGHTS:            (only if the repo uses mulch; "none" is fine)
- <domain> | <type> | <description>
RISKS:
- <what the owner should know or hand-check, or "none">
No diffs, file contents or command transcripts.
```

The prompt per item:

```
First read <repo>/.git/sd-plan-delegate/BRIEF.md and follow it exactly.

WORKTREE: <abs path>
BRANCH:   agent/lane-a (already checked out; target/ is warm | cold)
SEEDS:    <id> (<five-word gloss>), then <id> (…)
VERIFY:   <verify command>

CONTEXT / NOTES
- <what landed tonight that this builds on: commit shas and file names from
  earlier reports, never from reading code>
- <what other running lanes own: "keep out of X, Y">
- <order, slicing advice, known flaky tests, decisions already made>
```

NOTES is where the run's knowledge reaches the next agent. Build it from the
reports you already have.

---

## 5. Follow-ups

File every FOLLOW_UPS line on `BASE` after the merge, with enough in the title
to stand alone (what, where, why it was left). Then sort it like any seed:

- **Agent-doable** → queue it, on the lane that produced it (warm cache, and
  the next agent gets the context in NOTES). The run ends when the queue is
  empty, so this converges only if follow-ups shrink: when a lane's follow-ups
  stop getting smaller, stop queueing them and leave them for the owner.
- **Needs the owner** (design, decision, hand check) → say so in the title
  ("needs design: …", "owner decision: …") and leave it open.
- A decision an agent made on the owner's behalf that is hard to reverse gets
  its own "owner decision: … confirm" seed.

For a plan run, adopt the ones in its arc: `sd plan adopt <plan-id> <new-id>`.

---

## 6. Stopping

Stop spawning and write the final report when:

1. **Queue empty** and every lane has reported: the normal end.
2. **Cap reached** (`--max`).
3. **Broken base**: the verify command fails on `BASE` and one fix attempt did
   not clear it. Reset to the last green merge, stop.
4. **Dirty base** you did not cause: something outside the run is writing.
5. **Two lanes fail the same way in a row**: the environment is wrong.
6. **A needed exception**: an agent can only pass by moving a budget or
   ratchet. Hold that work back (revert it on the lane, keep the rest), file a
   seed, and carry on with other lanes. If the user grants it, write the
   exception into the brief exactly as granted and re-land the held work.

One lane stopping does not stop the others.

---

## 7. Final report

Lead with the state, then what the owner must act on. Build it from the ledger.

```
overnight — 31 seeds closed, main af8201d → edebad4 (212 commits), gates 9/9, nothing pushed

Breaking or contract changes:   <one line each>
Decisions made for you:         <one line each, with the seed to confirm on>
Hand checks:                    <what was never run for real: GUI, hardware, live services>
Still open (12):                <id + why: hand check / design / blocked on you>
Worth knowing:                  <files near a limit, flaky tests, incidents>
```

Then, on `BASE`:

1. `sd sync` once more; `git status --porcelain` empty.
2. `git worktree list` shows only the main checkout; name any kept branches.
3. **Ask before pushing.** Never `git push` or open a PR unless the user asked
   in this session.

---

## Notes

- **Why lanes, not a worktree per seed.** A cold build per seed dominates the
  run. A lane pays it once, and the lane's history is the context for its next
  item.
- **Why agents merge the base, not rebase.** Lanes are long-lived and merged
  with `--no-ff` many times; a rebase would rewrite commits already on `BASE`.
- **Load makes tests flake.** Many suites at once expose timing assumptions:
  shared temp paths, fixed ports, waits on a partial condition, locks
  inherited across fork/exec. Treat a flake as a seed to fix, not noise; route
  it to the lane that owns the test.
- **Sequential plans.** For a plan whose steps build on each other use
  `--lanes 1`: one lane, items in plan order, each starting from a base that
  holds the one before.
- **Claude Code only.** This needs the Agent tool with background subagents
  and `SendMessage`.
