---
description: Shows and adjusts the global configuration of the ClickUp task flow — identity, preferences, registered projects and diagnostics
---

Argument received: `$ARGUMENTS`

You manage the **global** configuration of the task flow (the one all projects share). To
configure *one* project, the command is `/clickup-setup`.

The subcommands below are in English; the old Spanish ones are still accepted as aliases:
`identidad` = `identity`, `equipo` = `team`, `preferencias` = `preferences`,
`proyectos` = `projects`.

## No argument — show the overview

```bash
{{CLI}} doctor
{{CLI}} project list
```

Present it in two blocks, short and readable:

1. **Installation health**: registered hooks, resolved identity, readable config.
2. **Projects**: which ones are configured, with what mode, and which ones are excluded.

If `doctor` reports problems, say **which one** and **what fixes it** — do not dump the raw
output.

---

## `identity` — resolve or correct who tasks are assigned to

This is the setting that matters most: if it is wrong, tasks are assigned to the wrong person,
and that error **does not fail, does not warn** and is discovered weeks later when someone filters
the board.

```bash
{{CLI}} identity show
```

To (re)solve it:

```
ToolSearch(query: "select:clickup_get_workspace_members,clickup_find_member_by_name")
```

1. Ask the user for their ClickUp email or username (or use the `dato del install` if it is
   there).
2. Search for the candidates and **show them all**. If there is more than one plausible one, do
   not pick: large workspaces have repeated surnames and people with two accounts.
3. With the explicit confirmation:

```bash
{{CLI}} identity set --id <numeric id> --email <ClickUp email> --name "<name>" --confirmed
```

**`"me"` is never the answer.** It resolves to the owner of the integration's token, so on a team
it assigns everything to the same person — the bug this configuration exists to eliminate.

---

## `team` — map teammates

Only needed if you assign tasks to **other** people. The git email and the ClickUp one usually do
not match (corporate domain on the board, gmail in the commits), so the mapping is explicit:

```bash
{{CLI}} team list
{{CLI}} team add --git-email <git email> --clickup-id <id> --name "<name>" --confirmed
```

Without `--confirmed` the entry is marked as **inferred**, and with that **nobody is assigned
without asking**. `confirmado: false` is not "almost yes": it means the mapping was inferred by an
agent and nobody validated it.

---

## `preferences` — the global switches

```bash
{{CLI}} config show
```

| Field | What it does |
| --- | --- |
| `use_dates` | Write request, start and end dates |
| `use_priorities` | Set priority when creating |
| `auto_assign` | Automatically assign to the configured user |
| `end_date_field` | **Where the end date goes** — see below, it matters |
| `search_window_days` | How many days back **closed** tasks are searched. `0` = no limit |
| `track_time` | Use ClickUp's timer. **Off by default** — see below |
| `block_writes_without_task` | The `PreToolUse` lock |
| `exemption_hours` | How long an exemption lasts before it expires (default 0.5 = 30 min, cap 8) |
| `language` | Language of everything written in ClickUp (titles, descriptions, comments). Default `en` |
| `audience` | Who reads the tasks: `both` (default), `plain` or `technical` |

```bash
{{CLI}} config set --key defaults.<field> --value <value>
```

`language` and `audience` can also be set **per project** (`project set --language <code>` and
`project set --audience both|plain|technical`), which is what you want when one board is read by
management and another only by developers. Either way, these instructions stay in English; only
the text written INTO ClickUp follows `language`, and the comment markers (`START`, `END`…) are
never translated.

### `track_time` — why it comes off, and why it can stay blocked

When on, the timer follows the claim: it starts when claiming and stops before closing. It is
enabled per project (`project set --track-time true`), not globally: on the same team the repo
billed by the hour coexists with the internal tool where tracking time is pure noise.

But turning it on **is not enough**. The MCP time tools do not take who the hour is charged to:
the clock always runs in the name of the **owner of the OAuth token**. If that is not the user,
their hours are charged to another person without anything failing. That is why it has to be
verified once:

```bash
{{CLI}} timer status                      # what state is it in?
{{CLI}} timer verify --user-id <id>       # the id returned by clickup_resolve_assignees(["me"])
```

If the token's id does not match the user's confirmed id, the timer stays disabled on purpose and
there is no flag to skip it.

### `end_date_field` — the decision with consequences

- **`description`** (default) — the date goes as a `**Finalizado:** YYYY-MM-DD` line in the
  description, and ClickUp stamps `date_closed` on its own. **It does not touch `due_date`.**
- **`due_date`** — the end date is written in `due_date`. Choose it **only** if the team already
  uses that field that way. ⚠️ If the team uses `due_date` as a **deadline**, this **deletes the
  due date someone else set**, silently and with no way to recover it.
- **`custom_field`** — a Date field called `Fecha de fin`. It has to be created by hand in the
  ClickUp UI: the MCP connector **cannot create custom fields**, only read them and write them if
  they exist.

Before changing it to `due_date`, **ask the user whether the team uses `due_date` as a
deadline**. If the answer is yes or they are not sure, leave it on `description`.

### `search_window_days` — the trade-off, in both directions

What is **open** is always searched in full, with no date limit: that is not configured and not
negotiated. What gets bounded is what is **closed**.

- **Short window** (7–15) → each search is cheap, but a task closed longer ago does not show up
  and old work can be redone.
- **Long window** (90, 365) → less slips through, each claim pages more.
- **`0` = no limit** → nothing is missed. The protocol **removes the date filter** and collapses
  to two passes, because `include_closed: true` with no filter already brings everything. **With a
  small board it is the best option**: it is cheap and strictly safer.

It can be set globally or **per project** (`project set --search-window-days`), which is the
right thing when one board has 20 tasks and another more than a hundred.

If the user mentions that *"this was already done at some point"* and it does not show up in the
search, the window is the first suspect: widen it by hand at that moment instead of assuming the
task does not exist.

### `block_writes_without_task` — turning it off has a price

It is the only part of the protocol the model cannot skip. Turned off, everything else becomes an
instruction again that can get diluted when the context is compressed in a long session. If the
user wants to turn it off, **tell them that once** and do it — it is their decision.

---

## `projects` — view, forget, reactivate

```bash
{{CLI}} project list
{{CLI}} project show            # the one for the current directory
{{CLI}} project forget          # deletes THIS folder's entry; it will be asked again
```

To reactivate an excluded project, or change its space or mode: `/clickup-setup`.

**`project forget` deletes an entry.** Confirm with the user before running it, and tell them that
the next session in that folder will ask again.
