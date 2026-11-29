---
description: Decides whether the work deserves a task, validates it against ClickUp so nobody duplicates work, and claims or closes it following the project's protocol
---

Argument received: `$ARGUMENTS`

**Mandatory step before any mode** — fetch the resolved protocol for THIS project:

```bash
{{CLI}} context
```

If it says the project is **not configured**, offer `/clickup-setup` and stop here. If it says it
is **excluded**, tell the user and stop: tasks are not managed in this folder.

Then load the `clickup-task-flow` skill and run the mode that applies.

These instructions are in English, but everything you write INTO ClickUp (titles, descriptions,
comments) follows the project's `language` and `audience` settings as `context` prints them.

## Modes

| Argument | Mode | What you do |
| --- | --- | --- |
| `<description of the work>` | **CLAIM** | Decide whether it deserves a task, search for it, and take it or create it |
| `<ClickUp id>` | **CLAIM** | Go straight to that task and take it |
| `end <id>` / `end <id> <notes>` | **CLOSE** | Close that task. **With more than one active, the id is mandatory** |
| `pause <reason>` | **PAUSE** | Leave it in `on hold` saying where it was left |
| `blocked <id> <reason>` | **BLOCK WITH REQUEST** | `on hold` + a concrete request to the other role, with notification |
| `new <description>` | **CLAIM** | Same as claiming: work born in this repo |
| `handoff` | **PENDING FOR THE OTHER ROLE** | List what is waiting for work from the other side |
| `blocks` | **RETURNED / STUCK** | List `on hold` tasks with a concrete request inside |
| `status` (or empty) | **QUERY** | What is in progress, who has it and what is free |

**The old Spanish subcommands are still accepted as aliases**: `fin` = `end`, `pausa` = `pause`,
`bloqueo` = `blocked`, `nueva` = `new`, `bloqueos` = `blocks`, `estado` = `status`. Treat them
exactly like their English equivalents.

---

## The underlying rule: the unit is the TASK, not the project

> **Two sessions on different tasks are parallel work and never get in each other's way.**
> **Two sessions on the same task is duplicated work, and that does stop.**

That is why `claim` refuses in only one case: that same task is already held by another session
that is still showing signs of life (less than 2 h since its last activity). Then the command
tells you who has it, sends you to read their `START` comments, and the decision is the user's —
not yours.

**And the lock only knows about ids.** The real criterion is "the same task *or the same
purpose*", and two different tasks with the same scope are indistinguishable to it. That is
covered by Step 1: search before creating, **comparing by meaning**. Do not delegate that to the
lock.

## Several tasks at once: it is allowed, and none has to be paused

**This project allows N tasks claimed at the same time**, whether from one session or from
several working in the same repository. They coexist: none blocks the other, none has to be left
in `on hold` to start the next one, and each one is closed on its own.

In exchange, **when there is more than one, the id stops being optional in everything that
mutates a task**. `/task end` without an id does not close "the last one": it fails and lists the
active ones. That is deliberate — a default there would close the wrong task and the command
would tell you it went fine, which is the worst possible outcome.

With **only one** active there is no ambiguity and the id is still optional.

---

## CLAIM mode

**0. If ClickUp does not answer, STOP.** Connector down, `Needs authentication`, timeout or
error = **it could not be validated**. Tell the user and do not write code. **Never** interpret a
connector error as "it is free".

**1. Does it deserve a task?** Apply Step 0 of the skill: *would anyone else on the team need to
know this happened?* Answering questions, reading code or investigating **without** ending in a
change does **not** deserve one — say so, declare the exemption with
`{{CLI}} exempt --reason "…"` and carry on with the work without touching the board. When in
doubt, ask.

**2. Identity.** The two that `context` prints: the **git email** for the comment text, and the
**numeric id** for assigning. If the id is not resolved, resolve it first
(`clickup_get_workspace_members`), **confirm it with the user**, and save it with
`{{CLI}} identity set`. **Never `"me"`.**

**3. Request date.** If this project uses dates: determine **when the user asked for this
work**, which is not today if it comes from an earlier conversation. It goes in the description
(`**Solicitado:**`), because `date_created` is stamped by the server and cannot be set through the
API. If you cannot determine it, **ask** — do not make it up or use today's by default.

**4. Search before creating.** The three exact passes are in the output of `context`. Compare by
**meaning**, not by literal title, and try several terms.

**5. Depending on what you find**, follow the table that `context` printed. The two cases most
often gotten wrong:

- **`in progress`** → someone has it. Read the latest `START` (who, since when, what role) and
  follow the **"If the work is already taken"** section of `context`: it is raised **once**, with
  the three ways out, and **the user decides**. A status on a board does not veto anyone's work.
- **`complete`** → it was already done. Show the summary of the `END`, who closed it and when,
  and offer the same three ways out. Here "it is the same task" means **reopening** with a
  `REOPENED` comment.

When reading other people's comments, the old Spanish markers (`INICIO`, `FIN`, `RETIRO`,
`REAPERTURA`, `BLOQUEADO`, `TRABAJO EN PARALELO`) are still recognised as equivalents of `START`,
`END`, `WITHDRAWN`, `REOPENED`, `BLOCKED` and `PARALLEL WORK`. When writing, always use the
English ones.

**6. Claim it** with the call `context` printed (status + start date + union of assignees, in
**a single** call), post the `START` comment, **re-verify that you won the race**, and register
the claim:

```bash
{{CLI}} claim --task-id <id> --title "<title>"
```

**7. If `context` says this project tracks time**, start the timer with the call it prints. If it
says attribution is unresolved, **do not start it** and tell the user why: the clock runs in the
name of the token owner, not of whoever runs it.

**8. Only now** start working. Confirm to the user that it is reserved, with the id and the URL.

> **`--title` is the task's NAME, not the summary of what you are going to do.** If you write the
> scope there ("fix the webhook timeout") when the task is called something else, another session
> that reads that claim will see a mismatch against the board and may conclude the state is
> corrupt. It has happened. For tasks you create, the harness files the real name on its own and
> warns when they differ; for pre-existing ones it cannot, so there it depends on you.

---

## CLOSE mode

1. Fetch the task and check that it is in `in progress`. If it is in another status, **say so**
   instead of forcing it: closing something nobody claimed usually means the claim step was
   skipped. **If there is a timer running on THIS task, stop it HERE**, before touching the
   status — `release` will not let you release the claim with its own clock running, and for good
   reasons. The clock of another active task does not block this close: it is work in progress
   that should not be interrupted.
2. If the project has handoff, **the mandatory question**: does this need work from the other
   role? It is not enough that *you* did not touch it — you have to be able to state that
   **nothing the other side already consumes changed** (routes, response shape, error codes,
   required fields). **If in doubt, it goes to handoff.**
3. Close with the status and the end date **in the field `context` says** — do not guess it; in
   some projects writing to `due_date` deletes the due date someone else set.
4. `END` comment, with a complete and honest `Unverified:`.
5. If you joined a task someone else worked on, **add yourself to the assignees by union** —
   never replace the list.
6. Release the claim **saying which task you are closing**:

```bash
{{CLI}} release --task-id <id>
```

The id is not decorative. With several active tasks —normal when there are two sessions in the
same repo, or a single one carrying two fronts— releasing without saying which would close one
that was still in progress and leave the other open with nobody on it. That is why the command
**refuses** instead of guessing.

**Never set `reviewed`** unless `context` declares it as a status used in this project.

---

## PAUSE mode

`status: "on hold"` + a comment that says **where it was left** and what is missing. **No end
date**: the task did not finish. The assignees **are not touched** — whoever left it half-done is
who knows where it was left. **The timer stops all the same**: a paused task with the clock
running adds hours for days.

Then, `{{CLI}} release --task-id <id>`.

A task is never left hanging in `in progress`: it blocks everyone else for nothing.

---

## BLOCK WITH REQUEST mode (`blocked <id> <reason>`)

Different from `pause`, and the difference matters: `pause` says *"it was left half-done on my
side"*. This says *"I cannot continue because something is missing from the other side, and here
is the concrete request"*. There is someone on the other side who has to find out.

It works in both directions:

- **The other role delivered and it does not do what was promised** (the endpoint returns another
  shape, a field is missing, the error code is not the documented one, the route does not exist).
- **You need something from the other role to be able to continue** (an endpoint, a field, a
  behaviour).

**1. Verify the block before declaring it.** Reproduce what fails. There are three honest ways
out and the last two are often skipped:

- **The block is real** → go on to step 2.
- **The other side DOES deliver and you misread the contract** → **do not ask them to change
  anything.** Leave a comment with the evidence (the correct request and its response) and carry
  on with your work. Asking for a change to accommodate a wrong reading is how what already worked
  in production gets broken.
- **The contract was written wrong but the code is right** → **the document** is fixed, not the
  code.

**2. Status and comment, with notification:**

```
clickup_update_task   task_id:"<id>"  status:"<the 'stopped' status that context prints>"
clickup_create_comment  entity_id:"<id>"  notify_all:true  comment_text:<the block below>
```

**`notify_all: true` is not optional here.** A task stopped in silence is a task nobody is going
to pick up again.

**3. Do NOT send it back to the handoff status.** That status means "the other role is missing":
sending it back there leaves it in the filter of whoever already finished, and whoever has to fix
it never finds out. That is why it goes to the *stopped* status.

**4. No end date, and do not remove anybody from the assignees.** The task did not finish, and
whoever worked on it is who knows where it was left.

```
**Executor:** <git email>
**Role:** <your role>
**Action:** BLOCKED — <task name>
**What I expected:** <what was promised, quoting the handoff comment and its date>
**What I found:** <the real response, status code, payload shape>
**How I reproduce it:** <concrete request — WITHOUT credentials or real data>
**What I need:** <concrete. Not "fix it">
**Where I left off:** <which part of your work is already done and is still valid>
**Blocks:** <the task left waiting, with its id — or "nothing, carry on">
```

The labels `Executor`, `Role` and `Action` and the `BLOCKED` marker always stay in English; the
text after each label (and the other field names) is written in the project's language.

The two fields most often omitted and most costly:

- **`Where I left off`** tells the other side **what it must not break**. If there is half an
  implementation done, any change that goes beyond what is needed to unblock throws it away.
- **`What I need`** has to be concrete. A badly written request produces work that is useless,
  which is worse than not having done it.

Then: `{{CLI}} release --task-id <id>`. And tell the user the task is stopped waiting for the
other role.

---

## PENDING FOR THE OTHER ROLE mode (`handoff`)

Only applies if `context` says this project uses handoff.

```
clickup_filter_tasks  list_ids:["<the list from context>"]  statuses:["update required"]  subtasks:true
```

For each one, read the handoff comment and present: id and title, **breaking changes first**
(they break what is already in production), new or changed endpoints, the reference to the
contract with its commit, and what the other side has to do.

Mark separately:
- Those in `update required` **without** a handoff comment: it is a badly done close, and you
  have to **ask whoever left it there for the context**, not guess it by reading the code.
- **Invalidated** handoffs: a task that went back to `in progress` disappears from this filter,
  but the other side needs to know it is coming back to them.

---

## BLOCKS mode (`blocks`)

Tasks in `on hold` whose last comment is a concrete request. **They do not show up in any filter
people look at out of habit** —they are not in `to do`, nor `in progress`, nor `update required`—
and on the other side there is usually an implementation stopped and waiting.

```
clickup_filter_tasks  list_ids:["<the list from context>"]  statuses:["on hold"]  subtasks:true
```

Read the last comment of each one and present what is needed, what for, and what was left
waiting. Order them by age of the request. If the request is **incomplete** —it does not say
what it needs or what for—, do not guess it: ask whoever left it for the context. A badly written
request produces work that is useless, which is worse than not having done it.

---

## QUERY mode (`status`)

Run the search passes from `context` (everything open, the closed ones in the window), page to
the end and present grouped by status:

- What is `in progress` and **who has it** (from the `START` comment).
- What is waiting for the other role.
- What is `on hold` and why.
- **Suspected duplicates**: two tasks with the same scope, with their `date_created`.
- Any in `reviewed`, as an anomaly.

And three things you have to look for explicitly because nobody looks at them:

1. **`in progress` with a `START` older than 3 days** → candidates for an abandoned task: someone
   claimed it and neither closed nor paused it, so it is blocking everyone else for nothing.
   **Do not release them on your own** — list them with who has them and since when, and let the
   user decide.
2. **Two `START` comments from different emails with no `END` in between** → it is a collision
   that already happened and that nobody detected. Report it with both emails and their
   timestamps.
3. **Tasks with no assignee** → if the board is filtered by assignee, they are invisible.

It is a shared board and it can be large: group and do not dump a hundred tasks.

---

## Rules that are not negotiable in any mode

- **`context` first.** The coordinates and fields come from there, not from your memory or from
  another repo.
- **Search before creating**, with several terms and `include_closed` turned on.
- **A collision is raised ONCE and the user decides.** If they choose to continue anyway, it is
  carried out — adding yourself to the assignees and leaving a `PARALLEL WORK` comment with
  `notify_all`, so the other person finds out now and not at merge time.
- **`in progress` goes BEFORE writing code**, not after.
- **The identity in the comments is the EMAIL**, inside the text. For assigning, the **numeric
  id**. **`"me"` is forbidden**: it resolves to the token owner and assigns everything to the
  same person.
- **`assignees` is read, merged and written.** Sending only your id silently removes the others.
- **The timer runs in the name of the token owner**, not of whoever runs it, and the time tools
  take no assignee. Without `timer verify` none is started.
- **Re-verify after claiming and after creating.** The collision is not prevented, it is
  detected.
- **If ClickUp fails, everything stops.** A connector error never means "it is free".
- **No credentials, `.env` or customer data** in comments or attachments.
- **The lock is real**: without a claim or an active exemption, the write is cancelled. If it
  stops you, do not look for a way around it — either you claim the task, or you declare the
  exemption with its reason.
