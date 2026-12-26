# Activity log

> See also: [Architecture overview](../architecture_overview.md) ·
> [Sections](../sections/index.md) ·
> [section_record](../sections/section_record.md) · [db](db.md)

The **user-activity audit trail**: one structured row per state-changing action,
appended to `matrix_activity`. It is what answers "who changed what, and when".

`src/core/api/handlers/activity_log.ts` is the whole subsystem — one function, one
sink: a matrix write. It is not the service log: what the engine prints about its own
errors goes through another module (see [Diagnostics](#diagnostics)).

## Role

An activity record is an **ordinary matrix record**, not a parallel storage path.
`logActivity(entry)` builds the typed-column payload and inserts it into
`matrix_activity` (section tipo `dd542`), through the same
[db layer](db.md) as any other write.

## Responsibilities

- **Audit write** — append one row to `matrix_activity` for a state-changing API
  action, an authentication event, or a media/time-machine operation.
- **WHAT mapping** — map the action name to its `dd42` event code. An **unmapped**
  action is skipped, never guessed with a wrong code.
- **Self-log guard** — refuse to audit an action performed on the activity
  section itself (see [the self-log guard](#the-self-log-guard)).
- **History-free sections** — refuse to audit an action on a section that keeps
  no Time Machine history (see [the self-log guard](#the-self-log-guard)).
- **Never break the action** — the write is wrapped in `try`/`catch`; a failure is
  counted and written to the service log (see [Diagnostics](#diagnostics)). An audit write must never fail the user's
  save.

!!! warning "A silent skip is a real outcome"
    `logActivity` never throws **and** returns without writing for four
    reasons: an unmapped `what`, an empty tipo, a self-log, or a history-free
    section. If you add an emitter and no row appears, check those four before
    suspecting the database — nothing is logged when a write is skipped.

## The audit model

Each action is recorded as six typed columns:

| field | component tipo | matrix column | source |
| --- | --- | --- | --- |
| IP / host | `dd544` | `string` | the resolved client host (`::1` / `127.0.0.1` → `localhost`; no client → `unknown`, never empty) |
| WHO | `dd543` | `relation` | a locator into the Users section (`dd128`) for the acting user |
| WHAT | `dd545` | `relation` | a locator into `dd42` — the event code |
| WHERE | `dd546` | `string` | the `tipo` being acted on |
| WHEN | `dd547` | `date` | the virtual-calendar instant |
| DATA | `dd551` | `misc` | the action payload (`[{lang:'lg-nolan', value: …}]`) |

### The event codes

The WHAT column stores a locator into `dd42`, whose `section_id` is the event
code. `WHAT_CODES` maps the full set:

| code | event | code | event |
| --- | --- | --- | --- |
| 1 | `LOG IN` | 9 | `UPLOAD` |
| 2 | `LOG OUT` | 10 | `DOWNLOAD` |
| 3 | `NEW` | 11 | `UPLOAD COMPLETE` |
| 4 | `DELETE` | 12 | `DELETE FILE` |
| 5 | `SAVE` | 13 | `RECOVER SECTION` |
| 6 | `LOAD EDIT` | 14 | `RECOVER COMPONENT` |
| 7 | `LOAD LIST` | 15 | `STATS` |
| 8 | `SEARCH` | 16 | `NEW VERSION` |

`DOWNLOAD` (10) is written by the export tool every time export data leaves
the server: an answered export grid, and every download of a built export file
(one row per section the export read its records from — the sections of its
search, never the section the request is labelled with; the payload names the
format the export actually used, and for a file the job, file name and record
count). Building, previewing, listing or deleting an
export writes nothing — no data left.

Three of them — `SEARCH` (8), `UPLOAD` (9) and `STATS` (15) —
have **no emitter**: nothing in the engine writes a row with those codes. They
stay in the map because `matrix_activity` holds older records that carry them,
and the read side must still resolve a code it finds in the data. Treat them as
readable-but-not-written rather than as free code points; if you add an emitter
for one, it needs its own call site, not a new map entry.

!!! note "`LOAD EDIT` and `LOAD LIST` are distinct events"
    They are codes 6 and 7, not one `LOAD`. The action name passed to
    `logActivity` is matched verbatim against `WHAT_CODES` — an action name that
    is not an exact key is skipped silently.

!!! warning "The section_id comes from the sequence, not the counter"
    The insert **omits** `section_id` and lets the
    `matrix_activity_section_id_seq` Postgres sequence allocate it. The `dd542`
    matrix counter is deliberately *not* the allocator here — do not "fix" this by
    routing the insert through the counter.

## Where it fires

The audit is written from the API dispatch path, inline within the request. There
is no deferred queue and no shutdown flush.

| action | emitted from |
| --- | --- |
| `LOG IN` | `src/core/security/auth.ts` — `login()`, on **both** outcomes; the logins a throttle lock refuses write one row per lock, at the first one ([login](login.md#every-attempt-is-audited)) |
| `LOG IN` (password reset) | `src/core/security/password_reset.ts` — every **request** for a recovery code, whatever happened (`result: 'reset_requested'`, the `cause` — `code_issued`, `no_single_active_account`, `throttled`… — and the identifier as typed; `user_id` when a code was issued), and every **refused confirm** (`result: 'reset_denied'`, the refusal code). The exception is a lock: requests refused because their source is locked write **one** row per lock (`throttled_source`), and so do throttled confirms (`throttled: true`, `locked`). Actor −666: nobody is logged in. The request row is written off the response path, so the answer and its timing stay identical whether an account matched or not |
| `SAVE` (password reset) | `src/core/security/password_reset.ts` — a **confirmed** reset: WHERE `dd133`, actor = the account itself, `action: 'password_reset'`. Never the code, never the password |
| `LOG OUT` | `src/core/api/handlers/dd_utils_api.ts` — the `quit` action, before the session is destroyed |
| `LOG OUT` (revocation) | `src/core/security/revocation.ts` — whenever an account's access is taken away (deactivated, deleted, password changed, admin demoted, password reset) **and** something was still open, a background job was still running or the revocation failed: actor = the account that lost access, `by` = who caused it (absent for a reset or a background job), `reason`, `sessions_ended`, `resets_dropped`, `jobs_stopped`, `acting_session_kept`, `failed`. Nothing open → no entry. The root operator command line writes its own entry instead |
| `NEW` | `src/core/section/record/create_record.ts` and `duplicate_record.ts` — the record's birth (the `create` and `duplicate` actions, and every other door that births a record) |
| `SAVE` | `src/core/api/handlers/dd_core_api/save.ts` — after a component save |
| `SAVE` (on the maintenance area, `dd88`) | `src/core/security/legacy_password_migration.ts` — one entry per run of the v6 password conversion, dry or executed, from the **Legacy passwords** panel and from `bun run dedalo:migrate-passwords`: `action: 'legacy_passwords.migrate'`, `via` (`panel` / `cli`), `execute` (`false` for a dry run), the converted user `section_id`s and the counts. The panel works through the accounts 25 at a time and each batch is its own entry; every entry of one run (one panel click, one command-line invocation) carries the same `run_id`, which links them. The command line prints it. Never a credential value, a hash or the v6 key values. A run that converts more than 200 accounts is split over several entries (`part` / `parts`). Like every activity entry it is best-effort: a failed write is reported in the server log and the conversion stands |
| `SAVE` / `UPLOAD COMPLETE` (AI) | `src/ai/mcp/activity.ts`, from `src/ai/mcp/registry.ts` `runTool` — the one door every AI write surface (the MCP server, its HTTP bridge, the assistant's change-plan apply) goes through: **one** entry per successful write call, never per component and never the value. `via: 'mcp'`, `tool`, the address as the call gave it (`section_tipo`, `section_id`, `field`, `lang`, `action` / `mode`) and the component it resolved to (`tipo` — a `field` may be a label); WHERE is that component, as on the human `SAVE` and `UPLOAD COMPLETE` entries (`find_or_create`, which names no single field, uses the section). A call that was refused, or answered that it wrote nothing (a save answering `ok:false`, an unlink that removed nothing, a `find_or_create` that found instead of created), writes none; like a human save, a successful call whose value was already stored still writes one. A failure to write the entry never fails the call that wrote the data: it is reported in the server log. Each write tool declares its entry (`ToolSpec.activity`); the three whose engine already writes one — create and duplicate (`NEW`), delete (`DELETE`) — declare none, and a test refuses any other write tool without a declaration |
| `DELETE` | `src/core/section/record/delete_door.ts` — after a record delete, per deleted record (the `delete` action and every other delete door) |
| `LOAD EDIT` / `LOAD LIST` | `src/core/api/handlers/dd_core_api/read.ts` — `logReadActivity`, on a section or area read |
| `UPLOAD COMPLETE` | `tools/tool_upload/server/index.ts` — after the uploaded file is processed and persisted |
| `NEW VERSION` | `tools/tool_media_versions/server/media_versions.ts` — `build_version` and `conform_headers` |
| `DELETE FILE` | `tools/tool_media_versions/server/media_versions.ts` (`delete_quality`, `delete_version`) and the posterframe deletes in `dd_component_av_api.ts` / `dd_component_3d_api.ts` |
| `RECOVER SECTION` / `RECOVER COMPONENT` | `tools/tool_time_machine/server/` — `apply_value`, and one row per reverted component in `bulk_revert.ts` |

Where an emitter lives depends on how many doors reach the work:

- A record's **birth** (`NEW`) and **deletion** (`DELETE`) are written by the engine, once,
  whatever the door: `create_record.ts`, `duplicate_record.ts` and `delete_door.ts` get the
  acting user from their caller; the client address comes from the request. A door that creates, duplicates or
  deletes records must **not** write its own entry: there would be two.
- Most of the others are written at the **door**, the API handler or tool action, which knows
  the acting user and the client host (the table names each emitter). `deletePosterframe` and its peers know neither.

The password conversion also takes its actor as an argument:
its door has two callers — a maintenance panel and a command line — and a caller
cannot run it without naming who it is. The command line has no session, so its
entry names `root` from host `cli` and adds the operating-system account
(`os_user`).

Diffusion keeps a **separate** trail: `src/core/diffusion_bridge/diffusion_delete.ts`
logs unpublish outcomes to the diffusion activity log (`dd1758`). It is not part of
the core audit trail.

### The self-log guard

An audit row is itself a record, so logging an action performed **on the
activity section** would append a row describing the appending of a row.
`logActivity` refuses when the WHERE tipo is one of `dd542` (the Activity
section) or its own components `dd543`, `dd544`, `dd545`, `dd546`, `dd547`,
`dd550`, `dd551`. It also refuses an empty tipo, which would produce a row
naming nothing.

It also refuses an action on one of the sections that keep **no Time Machine
history** — `dd655` (the search preset being edited, rewritten on every filter
change), `dd15` (the Time Machine itself) and `dd1521` (the daily activity
statistics, rebuilt from this log). It is the same set the Time Machine skips
(`TM_EXCLUDED_SECTIONS` in `src/core/concepts/section.ts`), read from one
constant. The section is the payload's `data.section_tipo` when it names one,
else the WHERE tipo (`activitySectionOf`): a SAVE's WHERE is the component, so
every SAVE emitter on a section passes the section it saved into in
`data.section_tipo` (the SAVEs on the area `dd88` — legacy password migration,
publication-host setup — save into no section and pass none).

The guard lives in `logActivity`, not at the call sites, so every emitter —
including any added later — inherits it.

## The surface

`src/core/api/handlers/activity_log.ts`:

| symbol | purpose |
| --- | --- |
| `logActivity(entry, now?)` | Append one `matrix_activity` row. Returns early — no write — when `entry.what` has no mapped `dd42` code, when the tipo is empty, when the tipo is the activity section's own, or when the action's section keeps no history. **Never throws.** |
| `activitySectionOf(entry)` | The action's section: `data.section_tipo` when set, else the WHERE tipo. What the history-free skip reads. |
| `ActivityEntry` | The input shape: `{ what, tipo, userId, host, data }`. |
| `hostFromClientIp(clientIp)` | Resolve the `dd544` host value: loopback becomes `localhost`, a missing or blank address (a background scope's `clientIp: ''`) becomes `UNKNOWN_ACTIVITY_HOST` (`unknown`). Use it rather than re-deriving the rule; `logActivity` applies it again to every entry, so no row stores an empty host. |
| `ANONYMOUS_USER_ID` | The WHO used when no one is authenticated (`-666`). |

`ActivityEntry` fields:

| field | purpose |
| --- | --- |
| `what` | The action name, mapped to a `dd42` code. |
| `tipo` | The WHERE tipo — the component tipo for a save, the section tipo for a delete or a create. |
| `userId` | The acting user (the WHO locator into `dd128`). |
| `host` | The resolved client host string — from `hostFromClientIp`. |
| `data` | The `dd551` payload: a message plus action-specific fields. |

### Auditing an unauthenticated action

Most actions run behind the auth gate, so the actor is `principal.userId`. A
**denied login** has no principal — and is exactly the event worth recording.
Those rows carry `ANONYMOUS_USER_ID` as the WHO and name the attempted account
in the payload instead:

```ts
await logActivity({
    what: 'LOG IN',
    tipo: LOGIN_ACTIVITY_TIPO,          // dd229, fixed for login events
    userId: ANONYMOUS_USER_ID,          // nobody is authenticated yet
    host: hostFromClientIp(clientIp),
    data: {
        msg: `Denied login attempted by: ${username}. ${cause}`,
        result: 'deny',
        cause,                          // 'wrong password', 'User does not exist', …
        username,
    },
});
```

A successful login writes the same shape with `result: 'allow'` and the real
`userId`. Both outcomes land in the same trail, so a burst of `deny` rows
against one account is visible in the Activity section without any extra
tooling.

## What the audit feeds

The activity rows are read back by two consumers:

- the **area dashboard** — `metricActivity` (`src/core/area/dashboard.ts`) queries
  `matrix_activity` directly with JSONB operators to build the per-day,
  per-section, per-user activity chart. See
  [area → the dashboard payload](../areas/area.md#the-dashboard-payload).
- **user statistics** — `src/core/area_maintenance/user_stats.ts` aggregates the
  rows into per-user, per-day totals for the maintenance area.

## Diagnostics

The service log has one structured writer, `emit()` (`src/core/log/emit.ts`). Each line
has a severity, a subsystem, an event and fields; every value a request can influence is
escaped, so one event is always one line.
[`DEDALO_LOG_FORMAT`](../../administration/configuration/config.md#choosing-the-log-line-format)
chooses `text` or `json`. Each event is also counted (`/api/v1/counters`). There is no
verbosity threshold and no per-user debug gate. `engineering/PRODUCTION.md` covers the log
in operation.

An audit entry that cannot be written goes through `reportDegraded()`
(`src/core/errors/swallow.ts`):

```ts
reportDegraded('activity', 'log_write_failed', error);
```

The log then shows `[activity] degraded what=log_write_failed` with the error, and the
counters `degraded_total` and `degraded_activity_log_write_failed` rise. Watch the second
one: each unit is an action with no audit entry.

## Example

```ts
import { hostFromClientIp, logActivity } from './activity_log.ts';
import { saveRequestLang } from '../../section/record/save_request_lang.ts';

// The lang the save request speaks: source.lang, else the request's data lang
// for a translatable component and lg-nolan for any other.
const requestLang = await saveRequestLang(source.tipo, source.lang);

await logActivity({
    what: 'SAVE',                 // → dd42 code 5
    tipo: source.tipo,            // the WHERE tipo
    userId: principal.userId,     // the WHO locator into dd128
    host: hostFromClientIp(context.clientIp),
    data: {
        msg: 'Saved component data',
        lang: requestLang,
        tipo: source.tipo,
    },
});
```

## Related

- [Architecture overview](../architecture_overview.md) — where the work-system
  server sits relative to data and diffusion.
- [Sections](../sections/index.md) · [section_record](../sections/section_record.md)
  — the matrix storage the activity write uses.
- [db](db.md) — the `sql` handle the audit row runs through.
- [Locator](../locator.md) — the pointer type stored in the WHO and WHAT columns.
- [area](../areas/area.md) — the dashboard that charts the activity rows.
