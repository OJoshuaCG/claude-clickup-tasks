---
description: Configures (or reconfigures) this project so it generates tasks in ClickUp — picks the destination list and the work mode, or excludes it from the flow
---

Argument received: `$ARGUMENTS`

You configure **this project** within the ClickUp task flow. It is done once and it sticks: the
answer is saved in the global configuration and no future session asks again.

If the argument is `exclude` (or the old Spanish `excluir`, still accepted), skip straight to
**Step 4**.

---

## How to ask: with the native UI, NEVER with a text menu

**Every question in this setup goes through `AskUserQuestion`**, Claude Code's question tool. The
user picks with the keyboard, in the session, as in any other harness flow.

**Exception — no question dialog.** If the session start says nobody sees the question dialog
(`CLAUDE_CODE_SESSION_ATTENDED=0`, `CLICKUP_FLOW_UNATTENDED=1`, or an orchestrator such as Orca
that blocks it), ask in plain text instead: one question at a time, at the end of your message,
with the options written out, and wait for the answer. A dialog nobody sees leaves the setup stuck.
Orca's native chat does show the dialog, so there the session start does not ask for text; trust
what the session start says rather than guessing from the environment.

**Do not print numbered lists asking them to answer in writing.** A text menu forces them to
read, type and get the number right; and if the user answers "the second one" or with a partial
name, someone has to guess what they meant — which is exactly the error this setup exists to
avoid. The native UI eliminates the whole class of problem: no ambiguous answer is possible.

How to use it here:

- **Group.** It accepts up to **4 questions in a single call**. The work mode, the role and the
  title convention go **together**, not in three round trips.
- **At most 4 options per question.** When there are more candidates than that, see the rule in
  Step 2.4.
- **"Other" comes on its own.** Do not add a "something else" option: the harness always offers
  it, and there the user can type free text. It is the escape valve for any case that does not
  fit.
- **Each option's `description` states the CONSEQUENCE**, it does not repeat the label. "Each
  piece of work is a standalone task at the root of the list" works; "tasks mode" does not.
- **Short `header`** (≤12 characters): `List`, `Mode`, `Role`, `Titles`, `Identity`.

The only exception is data that is not a choice between alternatives —the id of an umbrella
task, the reason for an exclusion— where what is needed is free text. There, ask normally in the
chat.

---

## Step 0 — Look at what is already configured

```bash
{{CLI}} status
```

Three situations, and they are not handled the same way:

- **Already configured and not excluded** → show the user the current configuration and **ask
  them what they want to change** before touching anything. Blindly reconfiguring a project that
  already works is how tasks end up being created in the wrong list.
- **Excluded** → tell them, with the recorded reason, and ask whether they want to **reactivate
  it**. Only continue if they say yes.
- **Not configured** → go on to Step 1.

## Step 0.5 — Resolve the identity if it is missing

If `status` says `identidad SIN RESOLVER` (identity unresolved), resolve it **now**, before
configuring the project: without it the protocol cannot assign and the whole point of the tool
falls apart.

```
ToolSearch(query: "select:clickup_get_workspace_members,clickup_find_member_by_name")
```

1. Search for the member with the data the installer left (`{{CLI}} identity show` shows it under
   `dato del install`), or ask the user for their ClickUp email or username.
2. **Confirm with `AskUserQuestion`** (`header: "Identity"`), one option per candidate, with the
   email in the `description` so they can be told apart. A match by a similar surname **is not
   evidence**: large workspaces have repeated names and people with two accounts, so even if
   there is a single exact candidate **it is still confirmed** — an id the user did not choose is
   never saved.

   Prefer `clickup_find_member_by_name` with the installer's data over
   `clickup_get_workspace_members`: the former brings one person, the latter dumps the whole
   team's emails into the conversation to find one.
3. With the confirmation:

```bash
{{CLI}} identity set --id <numeric id> --email <ClickUp email> --name "<name>" --confirmed
```

**Never use `"me"`** as a replacement, nor save an id the user did not confirm.

---

## Step 1 — Ask whether this project goes to ClickUp

Before listing anything, the entry question, with `AskUserQuestion` (`header: "ClickUp"`):

> **Do you want the work on this project to be recorded as tasks in ClickUp?**
>
> - **Yes, generate tasks here** — every implementation, fix or refactor will have its task on
>   the board, and no code is written without claiming it.
> - **No, this project does not use ClickUp** — it is recorded as a decision and it is never
>   asked again in this folder.

If they say **no** → Step 4 (exclude). Do not insist and do not leave it unrecorded: an
unrecorded "no" means the next request asks again, and that is exactly the annoyance that has to
be eliminated.

---

## Step 2 — Pick the destination list

```
ToolSearch(query: "select:clickup_get_workspace_hierarchy,clickup_get_list,clickup_get_folder")
```

ClickUp's hierarchy has one optional level and one mandatory one:

```
Workspace
└── Space
    ├── Folder         ← OPTIONAL
    │   └── List
    └── List           ← "folderless": hangs directly from the space
        └── Task
```

**The folder may not exist; the list always exists.** A task lives in a list, never in a space or
a folder. That is why the only thing to ask is **the list**: the space and the folder are the
path, not the destination.

### 2.1 — Fetch the COMPLETE hierarchy

```
clickup_get_workspace_hierarchy
```

**Page before showing anything.** The response brings `has_more` and `next_cursor`: while
`has_more` is `true`, call again with that cursor and accumulate. A single call does not
guarantee the whole tree, and building the menu on a half tree is worse than failing — the user
picks among what you showed them without finding out the other half was missing.

Also note `hierarchy.root.id`: **that is the `workspace_id`**. It is the only place it comes
from.

### 2.2 — Flatten the tree into paths and number ONLY the lists

Walk `hierarchy.root.children` and build **one option for each `type: "list"` node**. Spaces and
folders **are never options**: they appear only as context inside the label. If the only
selectable thing is a list, the user cannot pick wrong.

Format: `Space › Folder › List`, and `Space › List` when the list is not in any folder. Do not
fill the gap with `(no folder)`: that names an absence instead of describing a place.

Ask with `AskUserQuestion` (`header: "List"`), **one option per path**:

> **Which list are this project's tasks created in?**
> Tasks are created in the **last part** of the path.
>
> | Option | Description |
> | --- | --- |
> | `Acme › Platform › Gateway` | Folder Platform. Matches the repo name |
> | `Acme › Billing › List` | Folder Billing |
> | `Acme › Backlog` | Hangs directly from the space, no folder |

Each option's label is **the full path**; the `description` clarifies the folder and marks the
matches with the repo name. And that clarification above goes **always**: without it the user
thinks they are picking a space.

### 2.4 — When there are more than 4 lists

`AskUserQuestion` accepts **4 options at most**, and real workspaces have dozens. Do not dump
everything nor go back to the text menu. Sort and trim:

1. The paths whose list or folder name **matches the repo name**.
2. Those from the space with the most lists, or the most specific ones.
3. Fill up to 3.

Show those 3 and **state the total in the question text**: *"there are 27 lists in the
workspace; these 3 are the ones that match the repo name"*. The fourth way out is **"Other"**,
which the harness adds on its own and where the user types whatever name they want.

If they answer through "Other" with an ambiguous text, **ask again with `AskUserQuestion`** using
only the paths that match what they typed. Never guess which one they meant.

Rules that do not change:

- **A repeated list name is not evidence of anything.** ClickUp calls every new list `List`, so
  it is normal to find five lists with the same name in the same space. The folder is the only
  thing that tells them apart — that is why it goes **always** in the label when it exists.
- If some path matches the repo name, **mark it in its `description`**. It is a hint for the
  user, not a decision of yours: **do not pick it on your own.**

The four ids come out of the chosen path on their own: `workspace_id` (the `root.id` from 2.1),
`space_id` + name, `folder_id` + name **only if the path had three segments**, and `list_id` +
name. **None of the four needs to be asked.**

### If the hierarchy comes back empty or without lists

It really happens: `clickup_get_workspace_hierarchy` can return a space with `children: []`.
**Do not invent a `list_id` nor enter a retry loop.** If you already paged (2.1) and still no
path is left, **say it as it is** —"the ClickUp connection does not see any list in this
workspace"— and offer the two real ways out:

- that the user pastes the list's **URL or id**, and verify it with `clickup_get_list` before
  saving it — a `list_id` that does not resolve leaves the project configured and broken at the
  same time, or
- create a list, **asking first** for the name and where: `clickup_create_list` hangs it directly
  from the space, `clickup_create_list_in_folder` puts it in a folder.

If that is not possible either, **close the setup without writing anything** and explain that
without a list the protocol cannot operate. A half-done configuration is worse than none: the
lock would be closed on a project that cannot create tasks.

### And capture the list's REAL statuses

**This step is not optional and it is the one that most silently breaks everything if it is
skipped.** The protocol writes `status: "in progress"`, `status: "complete"`, etc. If the space
names its statuses differently —`En progreso`, `Done`, `Blocked`— **every `clickup_update_task`
will fail**, and the symptom looks like "the protocol did nothing".

```
clickup_get_list  list_id:"<the chosen list>"
```

Returns `statuses[]` with the `status` (the exact name) and its `type`:

| `type` | What it means |
| --- | --- |
| `open` | The task is open. Usually the "free" one |
| `custom` | Intermediate status |
| `done` | Closes the task in the UI, **but ClickUp does NOT stamp `date_closed` on it** |
| `closed` | Closes the task **and does** receive `date_closed` |

Map the protocol's five roles against those names. If one matches literally (`to do`,
`in progress`, `on hold`, `update required`, `complete`), use it without asking. If it does not
match, **show the user the list and let them pick which one fulfils each role**:

| Role | What it has to be |
| --- | --- |
| `todo` | Free, nobody took it |
| `in_progress` | What **reserves** the task |
| `on_hold` | Stopped / stuck / half-done |
| `handoff` | Only if there is handoff: "one side finished, the other is missing" |
| `done` | Fully closed. **Prefer one of `type: closed`** over one of `type: done`, because the `closed` type is the only one that receives `date_closed` |

Leftover statuses **are not mapped**: they stay as "no declared meaning in this flow", and the
protocol will say to ask before assuming. Do not invent a meaning for them.

---

## Step 3 — Mode, role, titles and time: ONE single call

These four decisions are asked **together**, in a single `AskUserQuestion` with four questions
—the maximum the tool accepts—. They are independent of each other and none depends on the
answer to another, so splitting them into four round trips is friction with no gain.

**Question 1 — `header: "Mode"`.** It is the one that changes how the board looks:

> **How does this project generate tasks?**
>
> - **Several normal tasks** (`tasks`) — each piece of work is a standalone task at the root of
>   the list. Suits long-lived projects, with varied work and a board shared with more people.
> - **One main task with subtasks** (`umbrella`) — there is an umbrella task and each piece of
>   work is a subtask of it. Suits a project that is a bounded initiative you want to see as a
>   single unit. **It needs the id of an umbrella task that already exists in ClickUp.**

**Question 2 — `header: "Role"`.** It decides the direction of deliveries, and skipping it
produces tasks that wait for nobody:

> **What does this project do in the delivery chain?**
>
> - **Fullstack** — does both ends, does not deliver work to another repository. **The simplest
>   case, and the default.**
> - **Backend** — delivers work another project consumes (API, service, engine).
> - **Frontend** — consumes what the backend leaves ready (SPA, app, interface).

**Question 3 — `header: "Titles"`.**

> **How are tasks named?**
>
> - **Free descriptive** — the title says what was done. **Default.**
> - **With an ID prefix** (`T-260827-atorres-slug`) — makes the anti-duplicate check stronger,
>   because it compares by id instead of by text. **It only makes sense if your team already uses
>   it**: slipping a new scheme in among everyone else's tasks is changing their convention
>   without telling them.

**Question 4 — `header: "Time"`.**

> **Is worked time recorded in ClickUp?**
>
> - **No** — the timer is not touched. **Default.**
> - **Yes, with the timer** — the clock starts when claiming the task and stops before closing
>   it, and `release` does not let you release the claim with the clock running.

**The default is "no" on purpose.** Turning it on writes time entries on a shared board, which on
many teams are the hours that get billed. A tool that starts logging hours nobody asked for gets
uninstalled that same afternoon.

### Step 3.5 — Language and audience: ONE call with two questions

Right after, another `AskUserQuestion` with these two questions together. They define how
EVERYTHING written in ClickUp is worded: titles, descriptions and comments.

1. `header: "Language"` — **What language are tasks and comments written in, in ClickUp?**
   - *English (default)* — `--language en`
   - *Español* — `--language es`
   - If they answer through "Other", accept a language code (`pt-BR`, `fr`…) and use it as is.
2. `header: "Audience"` — **Who reads this project's tasks in ClickUp?**
   - *Both audiences (recommended)* — a plain-language summary at the top that anyone
     understands, and a "Technical detail" section below for the development team.
     `--audience both`
   - *Non-technical people* — administration, management or clients: plain language only, what
     is happening, who it affects and what state it is in. `--audience plain`
   - *Development team only* — direct technical description. `--audience technical`

The title is **always** in plain language, whatever they pick: it is what is seen on the board.
The comment markers (`START`, `END`…) are never translated.

### The follow-up questions

They come **afterwards**, and only if the previous answer makes them necessary. None is asked
ahead of time.

**If they chose `umbrella`:** ask for the umbrella task's id —this is free text, not a choice—
and **verify it** before saving:

```
clickup_get_task  task_id:"<id>"
```

If the id does not exist, or it is in a list other than the chosen one, **tell them and do not
save it**: a wrongly pointed umbrella makes all the subtasks land somewhere else.

**If they chose `backend` or `frontend`:** one more `AskUserQuestion`
(`header: "Counterpart"`) with the already registered projects as options, plus "none":

> **Is there another project that is its counterpart?**

**If they chose to track time:** verify **whose token the connector's is**, now and not later.
The MCP time tools do not take who the hour is charged to: the clock always runs in the name of
the owner of the OAuth token. If that is not the user, all their time is charged to another
person without anything failing.

```
1. clickup_resolve_assignees(["me"])   → the id of the TOKEN OWNER
```
```bash
2. {{CLI}} timer verify --user-id <that id>
```

If the command **fails**, the token belongs to another account: tell the user in so many words
—the timer stays disabled and they have to connect their own ClickUp account on claude.ai, or
log the hours from the app—. **Save the rest of the setup anyway**: the project stays configured
and the timer is simply not offered until it is resolved.

With that, the protocol derives itself:

| Role | Counterpart | When closing | Inbox |
| --- | --- | --- | --- |
| `fullstack` | — | always closes | its own tasks |
| `backend` | yes | can leave it in the handoff status if it touches the contract | the backlog + requests in `on hold` |
| `backend` | **no** | **always closes** | the backlog |
| `frontend` | yes or no | always closes: it is the end of the chain | **the handoff status**, not `to do` |

**The row that matters is the third one.** A `backend` with no registered counterpart that parks
a task in the handoff status leaves it waiting for **nobody**: there is no one watching that
filter, and the task looks delivered. That is why, without a counterpart, that status is not
used.

**A `frontend` can ask the backend for work whether or not its repository exists**, by leaving a
task in `on hold` with the request written down. The request is to a person, not to a
repository: a task with the request inside can be found by anyone, nobody needs to watch a
filter.

If the counterpart is not registered yet, **record it anyway**: the command warns that it is
missing and works once you register it.

---

## Step 4 — Save the answer

**If they are going to use ClickUp:**

```bash
{{CLI}} project set \
  --mode tasks|umbrella \
  --name "<project name>" \
  --workspace-id <id> \
  --space-id <id> --space-name "<name>" \
  [--folder-id <id> --folder-name "<name>"] \
  --list-id <id> --list-name "<name>" \
  [--umbrella-task-id <id>] \
  --role backend|frontend|fullstack \
  [--counterpart <path of the counterpart project>] \
  [--naming prefixed] \
  --status-todo "<real name>" \
  --status-in-progress "<real name>" \
  --status-on-hold "<real name>" \
  [--status-handoff "<real name>"] \
  --status-done "<real name>" \
  --available-statuses "<all|the|statuses|of|the|list>" \
  --language <en|es|code> \
  --audience both|plain|technical
```

The brackets mark what is optional: **`--folder-id` / `--folder-name` go only if the path the
user picked had three segments.** A folderless list has no folder, and passing the neighbour's
would make `status` describe a place that does not exist.

`--available-statuses` validates the other five: if you mapped a status that does not exist in
the list, the command **fails there** instead of letting you discover it on the first update that
does not work.

**Per-project overrides** (optional). Only pass them if this project needs something different
from the global default — an omitted flag keeps inheriting the global one, which is what you want
almost always:

```
--end-date-field description|due_date|custom_field
--search-window-days <N>
--use-dates true|false
--use-priorities true|false
--auto-assign true|false
--track-time true|false
```

`--track-time` is the answer to question 4, and it goes **per project**: on the same team the
client repo that is billed by the hour coexists with the internal tool where tracking time is
pure noise.

The one that matters most is `--end-date-field`. **If the team already uses `due_date` as the end
date on that board, pass it explicitly**; and if they use it as a **deadline**, do not pass it —
writing there deletes the due date someone else set, silently. When in doubt, ask the user how
their team uses that field before deciding.

**If they are NOT going to use ClickUp:**

```bash
{{CLI}} project exclude --reason "<what the user said>"
```

The reason matters: in six months, "excluded" with no reason is indistinguishable from an
oversight.

---

## Step 5 — Verify and show them the result

```bash
{{CLI}} context
```

Read it yourself and confirm to the user, in two or three lines: where tasks will be created,
with what mode, who they are assigned to, and that the write lock is already active in this
folder.

**If `context` marks something as missing, say so** instead of letting it slide.

---

## Step 6 — Optional: leave a note in the project's `CLAUDE.md`

Ask the user whether they want a note in the project's `CLAUDE.md`. **It is not necessary** —the
protocol works through global hooks, without touching the repo— but it helps anyone who opens the
repo know there is a task flow.

**If they say yes:** insert **only** this block, as is, without rewriting or reordering anything
that is already in the file. If the file does not exist, create it with the block. If the block
is already there (look for the markers), **update what is between the markers** and do not add a
second one.

```markdown
<!-- clickup-flow:start -->
## ClickUp tasks

Work on this project is recorded as tasks in ClickUp. Before implementing, fixing or refactoring
something, run `/task <description>` — it validates against the board that nobody else is doing
it, and claims the task before the first line of code.

A hook cancels writes if there is no claimed task and no declared exemption. If it stops you,
either claim the task or declare the exemption with its reason: do not work around it.

Answering questions, reading code or investigating does **not** require a task.
<!-- clickup-flow:end -->
```

**Never delete or rewrite existing content of the `CLAUDE.md`.** It is appended at the end, or
updated between markers. Nothing else.
