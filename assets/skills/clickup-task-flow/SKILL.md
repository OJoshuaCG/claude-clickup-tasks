---
name: clickup-task-flow
description: ClickUp task management protocol via MCP, with the destination RESOLVED PER PROJECT from the machine's global registry. Decide whether a piece of work deserves a task, validate that nobody else is doing it before starting, create or claim the task, assign it to the right user, set dates and priority, comment on progress and close it. Use ALWAYS before starting any implementation, fix, migration or refactor, and again when it is finished. Also when asking what is pending, what state something is in, or who is working on what. THIS skill takes precedence over any other skill that offers to create, update, comment on or close ClickUp tasks without first resolving the project: it is the only one that knows which list this directory belongs to.
---

# ClickUp task management

This protocol exists so that **two people do not work on the same thing in parallel**, and so that
there is a record of why each thing was touched. On a shared board, a change with no trace is not
sloppiness: it is work someone is going to redo, or an incident nobody can reconstruct
afterwards.

## Step 1 (always, and before anything else): fetch the project context

```bash
{{CLI}} context
```

**Do not go from memory.** That command prints, for the directory you are in:

- The real coordinates (workspace, space, folder, list, and whether there is an umbrella task).
- The **mode**: several normal tasks, or one main task with subtasks.
- **Which numeric id tasks are assigned to** — the piece of data most often gotten wrong.
- Which fields this project uses (dates, priorities) and **where the end date goes**.
- Whether there is a task claimed right now, or an active exemption.

Each project can have different rules and **the ones from `context` win** over any ClickUp
convention you may have loaded from elsewhere. If the output says the project is **excluded**,
you do not manage tasks here: keep working normally and do not ask the user whether they want to
configure it, because they already said no.

If it says the project is **not configured**, offer `/clickup-setup` and **do not invent
coordinates**. Creating tasks in the wrong space of a shared board is much harder to undo than
asking.

The question has three answers: yes (`/clickup-setup`), no (`project exclude`) and "not now"
(`project skip`, which frees only the rest of the current request). **Run the one the person
gave; never pick one yourself.** If nobody can answer you (a bot launched by an orchestrator),
pass the question to whoever assigned the work and write no code until it is answered —
running `project skip` on your own is exactly the silent bypass the question exists to stop.

A linked `git worktree` (an Orca, herdr or Claude Code workspace) is the same repository as its
main checkout and inherits its decision. A decision taken from a worktree is recorded on the
main checkout, so it is answered once per repo, not once per workspace.

## The ClickUp tools are deferred

Before invoking them you have to fetch their schema:

```
ToolSearch(query: "select:clickup_filter_tasks,clickup_search,clickup_get_task,clickup_get_task_comments,clickup_create_task,clickup_update_task,clickup_create_comment,clickup_resolve_assignees,clickup_get_workspace_members")
```

And only if `context` says this project **tracks time**, also:

```
ToolSearch(query: "select:clickup_start_time_tracking,clickup_stop_time_tracking,clickup_get_current_time_entry,clickup_add_time_entry")
```

## If ClickUp does not answer, everything STOPS. Nobody assumes it is free

The MCP connector is **per person's account**, not per repository: that it works on one machine
says nothing about the others.

If **any** call fails —connector disconnected, `Needs authentication`, timeout, server error— the
protocol **fails closed**:

1. **STOP.** Do not write code.
2. Tell the user, verbatim, that **it could not be validated against ClickUp** and that therefore
   **nobody knows whether someone else is doing that work**.
3. Suggest `claude mcp list` and reconnecting from *Settings → Connectors* on claude.ai.
4. Continuing without validation is **the user's decision, and an explicit one**. If they give it,
   state in the final summary that the work was done **without collision validation**.

**Never interpret a connector error as "there is no task, it is free".** An agent that cannot
query and moves ahead anyway produces exactly the duplicated work this protocol exists to
prevent — and on top of that with the false confidence of having checked.

## Step 0 — Does this deserve a task?

**Not everything that gets done goes on the board.** Creating a task per question fills a shared
board with noise; not creating one for a real change leaves the change without a trace.

The test, in one line:

> **Would anyone else on the team need to know this happened?**

**The starting point is NOT to create a task.** The task is the exception and has to earn it: a
small change does not deserve one even if it touches code that gets committed. To create it,
**at least one** of the conditions in the left column has to be met.

| Deserves a task (ONE is enough) | Does NOT deserve a task (even if it touches code) |
| --- | --- |
| Touches **2 or more files** in different modules | Changes **a single file** and few lines: one line, a value, a typo, an import |
| Adds or changes **behaviour, a contract or an API** that someone else consumes | A **small, contained** fix that does not change contracts or behaviour visible to others |
| Changes **schema, migration, shared configuration** or dependencies. *Shared* = versioned and consumed by other services or people, or it changes how something is deployed or behaves in production | Comments, formatting, local renames, style tweaks, typos or minor documentation fixes |
| Touches **money, authentication or permissions**, whatever the size | Answering a question, explaining code, reading to understand |
| It is a fix for something **reported or broken in production** and it is not trivial | Investigating or diagnosing **without** ending in a change |
| It is going to **be left half-done** or span several sessions | Local environment tweaks, or a change inside work that is already claimed |

Three tie-break rules:

- **Size does not rule when there is risk.** A line that changes an amount, a permission or a
  contract DOES deserve a task. A line that fixes a typo does NOT.
- **The right column wins over "2 or more files" when the change is purely style,
  formatting, comments or minor documentation.** Five files with style tweaks do not
  cross the threshold; it is enough for one of them to change behaviour, a contract or shared
  configuration for the whole set to cross it.
- **Each request is evaluated on its own.** The user asking for several small changes in a row
  does not turn them into a task: you do not create one task per request, nor an "umbrella" one
  to justify the set. A task is created only if the **set** crosses the threshold above.

**If the diagnosis ends in a change that crosses the threshold, then it does deserve one** — and
the task is created with the date the user asked for it, not the date you finished investigating.

**When in doubt about a small change, do NOT create a task**: declare the exemption with a
concrete reason and move on. Ask the user only if the change is *genuinely* on the edge of the
threshold (for example, a single file but with an effect on a contract). One task too many is
noise on a shared board; a small change without a task is still traceable in the commit.

If you decide it does **not** deserve one and you are going to write code anyway, declare it in
writing or the lock will stop you:

```bash
{{CLI}} exempt --reason "<concrete reason>"
```

The exemption covers **that reason and this session**, and nothing else. Two limits:

- **The next session does not inherit it.** If you start a session and there is an active
  exemption that another one declared, read the reason and compare it with what you were just
  asked to do. If it is the same, re-declare it with the current reason. If it is something
  else —and it almost always is— claim a task. A permission issued for one piece of work is not
  valid for the one that comes after.
- **It expires on its own** after 30 minutes (`--hours N` for a long, explicit case, capped at
  8h). A forgotten exemption would disable the lock forever and silently, which is exactly the
  failure mode the lock exists to prevent.

When the lock's message shows you a reason, **the reason is the question, not the permission**:
"is what I am about to do this?". If the answer is no, the exemption does not cover you.

And **it is not a shortcut to skip the search** — using it for that is exactly what produces
duplicates.

## Identity: these are TWO different things and it pays to be clear about it

| What for | What is used |
| --- | --- |
| **Writing in the comments** (detecting collisions) | The **git email** (`git config user.email`) |
| **Assigning the task** | The ClickUp **numeric id** that `context` prints |

**The identity in the comments is the email and nothing else.** `user.name` is not used: the
same email usually has several names in a repo's history (`Ana T.`, `atorres`, `ana-torres`, …),
so including it would make the same person working from two machines look like two people, and
the protocol would interrupt them against themselves.

**It goes written INSIDE the comment text.** All comments are posted with the account of the MCP
token, no matter who runs them, so ClickUp's "author" field is **useless for detecting
collisions**.

### 🛑 `"me"` is FORBIDDEN as an assignee

`clickup_resolve_assignees(["me"])` returns **the owner of the integration's token**, not the
person who is running. On a team that assigns **all** tasks to the same person. It is an error
that does not fail, does not warn, and is discovered weeks later when someone filters the board
by assignee.

The correct id is printed by `context`. **If `context` says the identity is not resolved, do not
assign anything**: resolve it first with `clickup_get_workspace_members` or
`clickup_find_member_by_name`, **show the candidates to the user, wait for them to confirm one**,
and only then:

```bash
{{CLI}} identity set --id <numeric id> --email <ClickUp email> --name "<name>" --confirmed
```

**A match by a similar surname is not evidence of anything.** The git email and the ClickUp one
may look nothing alike: it is normal for the board account to be on a corporate domain and the
commits to come from a gmail. With that distance, "looks similar" is not enough.

To assign work to **another** person you need their mapping, with the same criterion:

```bash
{{CLI}} team add --git-email <git email> --clickup-id <id> --name "<name>" --confirmed
```

Without `--confirmed`, the entry is marked as inferred and **nobody is assigned with it without
asking**.

## The timer: only if the project asks for it, and only if the hours are yours

Some projects track worked time. `context` tells you whether this is one of them and prints the
exact calls; if it does not say so, **do not start any timer**.

And there is an API limit you have to understand before touching it:

> **The time tools do not take who the hour is charged to.**
> `clickup_start_time_tracking` and `clickup_add_time_entry` always record **in the name of the
> owner of the OAuth token**, not of whoever runs them.

It is the same hole that makes `"me"` forbidden for assigning, but over hours — and hours, on
many teams, are what gets billed. If the token is not yours, every hour you record is charged to
someone else: the call does not fail, does not warn, and it is discovered weeks later looking at
a report.

That is why the timer **does not start until it is verified whose token it is**, once. And this
does not depend on you remembering: a `PreToolUse` hook **cancels** the call. If it stops you, do
not look for a way around it — there is no parameter that fixes this.

```
1. clickup_resolve_assignees(["me"])   → the id of the TOKEN OWNER
```
```bash
2. {{CLI}} timer verify --user-id <that id>
```

If it does not match your id, the timer stays disabled on purpose and you have to **tell the
user**: to track time they have to connect their own ClickUp account on claude.ai, or log the
hours from the app.

With attribution verified, the clock **follows the claim**: it starts when you claim and stops
before closing. Three rules that do not change:

- **Only one clock running per person.** Starting one with another running **fails**. Do not
  retry: ask, because stopping the previous one closes the time entry of another piece of work.
- **It stops BEFORE closing the task**, not after. That is why `{{CLI}} release` refuses to
  release the claim with the clock running **on that same task**: a timer forgotten on an
  already-closed task adds hours all night and nobody corrects them. The clock of ANOTHER active
  task does not block the close — it is work in progress, and asking you to interrupt it to close
  something else would be absurd.
- **If you withdraw halfway, the clock stops all the same.** `on hold` with the clock running is
  the same trap, disguised for days.

For time worked outside a session, do not invent a retroactive start: `clickup_add_time_entry`
with `start` + `duration`.

## Step 2 — Search BEFORE creating, always

`context` prints the three passes with the list and the window already resolved. What never
changes:

- **`include_closed` is off by default.** Without turning it on, a task that is already
  `complete` does not show up and an exact duplicate gets created.
- **`date_closed_from` returns ONLY closed tasks.** It never goes in the main search: it would
  make everything that is `to do`, `in progress`, `on hold` and `update required` disappear —
  exactly the work that matters.
- **What is waiting on someone is not bounded by date.** A handoff from three months ago is still
  a pending handoff.
- **Try several terms**: the module, the symptom and the technical name. A task that says
  "messages are saved without their content" does not show up searching for `text_content`.
- **Page** to the end (`has_more` / `next_cursor`).
- **Compare by meaning**, not by literal title match.

### Delegate the gathering to `clickup-ops` (if the agent exists)

The three passes generate a lot of result text that does not need to be loaded into this
context. If the `clickup-ops` agent is available, launch it with a short brief and do NOT do the
search yourself:

- Give it: the list id (from `context`), the closed window, 3 to 5 terms (module, symptom,
  technical name) and one sentence with the work to check.
- Ask it to return **all candidates** (open ones with no date limit + closed ones in the window +
  text matches), not a verdict.
- **The decision is yours, not its.** You compare the candidates by meaning and decide
  duplicate / new / on top of an existing one. A `NO_MATCH` from Haiku does not exempt you from
  looking at the list.
- If it returns `SEARCH_FAILED` or the agent does not exist: search yourself, with the three
  passes. If ClickUp does not answer either, everything STOPS (rule above). Do not assume it is
  free.
- The agent only reads. Creating, claiming, commenting and closing still belong to this thread.

### New task, or does it go on one that already exists?

**It is not decided by size** — nobody estimates the same way. It is decided with a verifiable
test:

> **Can the new work be described without changing the declared goal of the original task?**

**Yes → it goes on the same task. No → new task, linked to the original.**

| Situation | What is done |
| --- | --- |
| **Fix** for something the task delivered wrong, and it is still open | **Same task** + a comment about the fix |
| **Fix** for something `complete` **recently** (see the window in `context`) | **Same task: it is REOPENED** to `in progress` with a `REOPENED` comment |
| **Fix** for something `complete` **a long time ago** | **It is not reopened.** New task, linked |
| **Feature** that extends the task without changing its goal | **Same task**, the description is updated |
| **Feature** that changes the goal, or touches modules the original did not touch | **New task, linked** |
| Someone wants to **redo** from scratch something already `complete` | **New task, linked.** It is not a fix: it is different work on the same ground |

Why the old one is not reopened: a task from months ago drags a thread of comments that no
longer describes the state of the code, and the original `END` —which someone is going to read as
the summary of what was delivered— comes to describe something that no longer is. Linking keeps
the history without resurrecting the thread.

When a new task is warranted, the relationship is recorded:

```
clickup_add_task_link  task_id:"<the new one>"  links_to:"<the original>"
```

**When in doubt, ask before creating anything.** The human has context the protocol does not.

## A board status does NOT veto the user's work

This applies to the whole protocol and it is easy to overdo in the wrong direction.

When you find that the work is **already taken or already done**, that **cancels nothing**. The
tool exists so that nobody duplicates **by accident**, not to deny work because of a status on a
board. And the user usually has the missing context: they know the other person is away, they
know it is urgent, or they know it is actually a different task that looks similar.

**The rule:**

1. **It is raised ONCE**, with the complete information: who has it, since when, with what role,
   and the summary of the `END` if it was closed. "Someone has it" is not information.
2. **The three ways out are offered**, explicitly: *it is not the same task* (new linked task —
   the most frequent case), *it is the same and I will do it anyway*, or *I will not do it*.
3. **The user decides, and it is carried out.** If they choose to continue, you continue.
4. **It is not raised again.** Repeating the warning every turn is what makes people stop
   reading it.

The only thing that is **not** optional when the user chooses to continue on someone else's task:
adding yourself to the assignees and leaving a `PARALLEL WORK` comment with `notify_all: true`.
That is what keeps the other person from discovering the duplicated work at merge time. `context`
brings the exact format.

## Step 3 — Claim, before the first line of code

`context` prints the exact call. The two rules that break on their own if you are not careful:

**1. `assignees` takes the COMPLETE list and has no `add`/`rem`.** Sending only your id on a task
that already had two assignees **removes those two people**, silently and without warning.
Always: `clickup_get_task` → union → `clickup_update_task`. And **nobody removes anybody**, not
when closing and not when reopening.

**2. Re-verify that you won the race, ALSO when taking a task that already existed.** Two people
can see the same task in `to do` seconds apart and both put it in `in progress`: the second
update **does not fail** —the status was already that— so without this check the most common case
on the board is exactly the one that goes undetected.

After posting your `START` and before writing a line: read the comments, look for a `START` from
**another email** with no later `END` or `on hold`, and **the oldest one wins** (if they tie, the
lower comment `id`). **If you lost: STOP**, leave a `WITHDRAWN` comment, **do not touch the
status** (the task is the other person's), release the claim and tell the user who has it. When
reading other people's comments, the old Spanish markers (`INICIO`, `FIN`, `RETIRO`,
`REAPERTURA`, `BLOQUEADO`, `TRABAJO EN PARALELO`) are still recognised as equivalents of `START`,
`END`, `WITHDRAWN`, `REOPENED`, `BLOCKED` and `PARALLEL WORK`.

If you won, register the claim — it is what unlocks writing:

```bash
{{CLI}} claim --task-id <id> --title "<title>" [--role backend|frontend]
```

The same logic applies when **creating**: the window between searching and creating cannot be
closed (ClickUp has no atomic "create if not exists"), it can only be detected. Search again
after creating.

## Step 4 — Close

`context` prints the fork and **where the end date goes in this project** (it is not the same in
all of them, and writing it in the wrong field deletes other people's data). When finished:

```bash
{{CLI}} release --task-id <id>
```

**The unit of exclusion is the TASK, not the project.** Two sessions on different tasks are
parallel work and do not get in each other's way. Two on the SAME task is duplicated work, and
there `claim` refuses, says who has it and sends you to read their `START` comments. A claim with
no signs of life for more than 2 h stops counting as someone being on it. And watch out: the lock
only compares **ids** — "the same purpose" with a different id is something you have to see
yourself in Step 1, comparing by meaning.

**The id always goes.** This project can carry **several tasks claimed at once** —two sessions in
the same repo, or a single one with two fronts— and they coexist without blocking each other:
none has to be paused in `on hold` to start the other. The price is that with more than one
active, `release` without an id **does not pick any**: it fails and lists them. With only one,
the id is still optional.

**If it is abandoned halfway, it is never left in `in progress`.** It goes to `on hold` with a
comment that says **where it was left**. A task hanging in `in progress` blocks everyone else for
nothing.

**`Unverified:` is not optional** in the closing comment. It is normal for something to be left
untested; what is not acceptable is for it not to be said.

## The language of what you write in ClickUp

These instructions are in English, but **the text you write INTO ClickUp** (titles, descriptions,
comments) follows the project's `language` setting and its audience (`audience`), exactly as
`context` prints them. The comment labels (`Executor`, `Role`, `Action`, `Summary`,
`Unverified`) and markers (`START`, `END`, `PROGRESS`, `WITHDRAWN`, `REOPENED`, `BLOCKED`,
`PARALLEL WORK`) always stay in English; what goes after each label is written in the project's
language.

## Precedence over other ClickUp skills

If there is another skill installed that also claims to handle ClickUp tasks —an SDD phase, a
generic integrator, whatever— **this one wins for any ad-hoc request**, and it is not a matter of
pride: it is the only one that resolves **which list this directory belongs to**.

The first thing this protocol does is run `clickup-flow context`, which reads the machine's
global registry and returns the list, the board's real statuses, the work mode and whether the
project is registered at all. A skill without that resolution that creates tasks anyway is
**inventing coordinates**, and a task created in the wrong list of a shared board is harder to
undo than asking.

The rule, then:

- **Ad-hoc request** ("create the task", "comment on the progress", "close that", "what is
  pending?") → **this skill**, always.
- **Declared phase of a pipeline** (for example an SDD `clickup-sync` that the orchestrator
  launches explicitly) → that phase, **but it still has to run `clickup-flow context` first** and
  use the coordinates it returns. Never a `list_id` of its own.
- **Unregistered project** → nothing is created in either of them. You ask.

## Questions go through the native UI, not through text

When you have to choose between alternatives —which task to claim out of several candidates,
whether a piece of work fits in the open task or deserves a new one, what to do when someone
already took it— **ask with `AskUserQuestion`**, Claude Code's question tool, with one option per
alternative and the consequence in the description.

**Exception — no question dialog.** If the session start says nobody sees the question dialog
(`CLAUDE_CODE_SESSION_ATTENDED=0`, `CLICKUP_FLOW_UNATTENDED=1`, or an orchestrator such as Orca
that blocks it), ask in plain text instead: one question at a time, at the end of your message,
with the options written out, and wait for the answer. A dialog nobody sees leaves the setup stuck.
Orca's native chat does show the dialog, so there the session start does not ask for text; trust
what the session start says rather than guessing from the environment.

Do not print a numbered list asking them to answer in writing. It forces them to read, type and
get the number right, and an answer like "the second one" or a partial name leaves someone
guessing — which is exactly the class of error this protocol exists to eliminate. For data that
is not a choice (the reason for an exemption, the text of a comment) ask normally.

## This does not depend on you remembering

Seven hooks are run **by the harness, not by the model**. None of them can be forgotten, diluted
in a compaction, or skipped for convenience.

**1. `PreToolUse` — nothing is written without a task.**
It cancels every write if the project is registered and there is neither a claimed task nor an
active exemption. It covers `Edit`, `Write`, `MultiEdit`, `NotebookEdit` **and `Bash`**: a
heredoc, a `sed -i`, a `tee`, a `git apply` or a `python -c` that writes files are blocked just
like a `Write`. And in a project the tool has never seen, that same hook **asks** whether
tasks are managed here — it does not wait for someone to remember to offer `/clickup-setup` —
and keeps the write stopped until there is a yes, a no or an explicit "not now".

**2. `PostToolUse` — you do not supply the evidence.**
Every write call to the ClickUp MCP is recorded by reading the tool's **real result**. A claim is
not verified because you say so: it is verified because the harness saw the mutation. That is
why `release` refuses to release a task with no mutation on it. And the evidence is tied by
`task_id`: with several active tasks, a comment on one **cannot** mark another as verified.

**3. Time `PreToolUse` — no hours are charged in someone else's name.**
It cancels `clickup_start_time_tracking` and `clickup_add_time_entry` until it is proven that the
token owner is you. **It is not a protocol rule you can evaluate: the harness enforces it.** And
`clickup_stop_time_tracking` is **never** blocked — stopping a clock cannot do harm, and a lock
that stops you from turning it off is a lock that shuts you inside.

**4. Timer `PostToolUse` — knowing whether a clock was left running.**
It goes in a separate matcher from the previous one, and it is not an order: starting a clock
does **not** count as evidence that the work was recorded. If it did, turning on the timer would
be enough to open the write lock without commenting or closing anything. This record answers a
single question —is something running?— and with that `release` stops and `SessionStart` warns.

**5. `Stop` — the turn does not end leaving the board out of date.**
If there is a claimed task and no mutation recorded for it, the turn **cannot end**. After two
warnings it lets go —a hook that blocks forever hangs the session— but it leaves `sync_failed`
written, and then the write lock does not open again in that project until it is reconciled. The
failure is not lost: it is carried over.

Hooks 2, 4 and 5 **arm themselves**: as long as their corresponding `PostToolUse` has not run even
once in this installation, nothing is required and they fail open. The reason is simple — if the
matcher does not match the names of your connector's tools, demanding evidence would jam the
project accusing you of something you did right. Each matcher keeps its own count, for the same
reason: a connector can record writes correctly and have renamed the time ones.
`clickup-flow doctor` says which ones are armed.

**What still depends on you, said plainly:** the CLI **cannot write to ClickUp**. The connector is
claude.ai OAuth, there is no token on disk, and no process outside a Claude session can call it.
Creating the task, commenting on it and closing it is done by you through MCP. What changed is
that you are no longer the only source on whether you did it.

## What does NOT go to ClickUp

Credentials, `.env` content, tokens, keys, dumps of customer data, or snippets of queries with
real data. ClickUp is an external system: what is written there leaves the repo. **It also
applies to attachments.**

## The contract is REFERENCED, not attached

When a comment has to point to documentation: path + section + **commit hash**
(`git rev-parse --short HEAD`). An attachment is frozen — as soon as the doc changes, it lies, and
on the other side someone implements against an old contract.
