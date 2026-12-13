# WC-2026-12-06-pubhost-audit-rotation — the publication host's audit trail is rotated, sealed and hash-chained by root

- **Date:** 2026-12-06 (owner ruling 2026-12-06 #5; lane W8).
- Code: `publication/host_agent/src/audit_chain.ts` (rotate, seal, prune, verify),
  `src/audit_rotate_main.ts` (root entry), `src/exec.ts` `auditAttrExec` (chattr door),
  `src/provision/render/audit_rotate.ts` (kinds `audit_rotate_unit`, `audit_rotate_timer`),
  `src/provision/layout.ts` / `schema.ts` (`audit_retention_months`), readers `src/audit.ts`
  `readAudit` and `src/provision/init/pair.ts` `trailContact`.
- Related: engineering/PUBLICATION_HOST_SPEC.md §1 item 6.

## Shape before

`<state_root>/audit/audit.jsonl` (agent 0600, chattr +a) grew forever. Readers treated it as the
whole history.

## Shape after

**On the host.** `provision apply` writes two new root:root 0644 units beside the agent's, and
enables and starts the timer: `<agent unit>-audit-rotate.service`, a root oneshot running
`<bun_bin> --no-env-file --no-install <agent_dir>/src/audit_rotate_main.ts rotate --audit-dir
<audit> [--delete-after-months N]`, and `.timer`, `OnCalendar=hourly`, `Persistent=true`. A fresh
apply writes 2 more files and adds `enable`/`start` of the timer to the tail.

**In `audit/`:**
- `segments/audit.<6-digit seq>.jsonl.gz` — a sealed segment, root 0400, chattr +i. Its first
  (gzipped) line is `{"audit_chain":"seal","seq","prev":{"name","sha256"}|null,"sealed_at","bytes","lines"}`;
  the agent's lines follow byte for byte. `prev.sha256` is the sha256 of the previous sealed FILE.
- `chain.head` — `{"seq","name","sha256","sealed_at"}`, root 0444: the newest sealed segment.
- `segments/audit.<seq>.pruned.json` — only under a declared retention:
  `{"seq","name","sha256","sealed_at","pruned_at","reason"}`.
- the live `audit.jsonl`, after a rotation, starts with
  `{"audit_chain":"start","seq","started","after"}`.

**Readers.** `readAudit` skips every `{"audit_chain":` line. init's `trailContact` returns the new
kind `rotated` when the walk reaches a START line newer than `since`: the pairing item says "not
known" (why `rotated`), and the final screen gets the new `PairingState` `{ rotatedAudit }`.
It is never `none`.

**Declaration.** New optional key `audit_retention_months` (12–1200). Absent means keep every
segment (the default). The draft schema carries it too.

**Due.** The trail is due at 64 MiB, or one calendar month (day clamped) after its START line, or
after its first entry. A file holding only its START line is never due.

## Gates

`publication/host_agent/tests/audit_chain.test.ts` (14):
- the real rotate drill;
- 400 appends from another process during a rotation, none lost;
- the swap window, deterministic: a mid-swap append lands in the old file, and a late append
  through an fd opened before the rename is waited for;
- crash recovery;
- retention with tombstones;
- tampers, each red: an edited middle segment, a truncated newest segment, a deleted or
  renumbered segment, a stray beyond the head, a live START that does not continue the head;
- reader `rotated`;
- entry args, the chattr door, the unit text.

Plan, apply, cli and examples lists were updated (the committed examples were re-rendered;
`instance.site_el10` declares `audit_retention_months: 120`).

Mutants red:
- no +a on the new live file;
- prev always null;
- head not compared;
- prune without a tombstone;
- no quiesce;
- rename (gap) instead of link;
- an idle trail seals an empty segment;
- month overflow;
- reader without `rotated`;
- link problems dropped.

Not drilled here: chattr on a real ext4/xfs host as root, which needs the EL VM drill.
`systemd_floors.ts` (new rows `OnCalendar` 197, `Persistent` 212) is an EL drill input, so the
EL drill record must be re-run (`bun run test:pubhost:init:el -- --record`).

## Addendum 2026-12-06 — review of becc9cc4c6 (S2 #1–#8, S3 #9–#18)

Shape changes on the host:
- **The fence is a lock, not a timer.** `src/audit_append.ts` `appendTrailLine`: every agent
  append opens by path, takes a SHARED flock, re-checks that its descriptor still names the
  path's inode (else reopens), writes and closes. The rotator takes an EXCLUSIVE flock on the
  live file (bounded: 120 settles, then refuses) and, holding it, stamps the next file's START
  line (#15), unsets +a, links aside, renames, sets +a. The seal reads the sealing file under an
  exclusive lock again.
- **`chain.head` gains `content_sha256`** (sha256 of the sealed content). Recovery: a leftover
  `.sealing.jsonl` whose sha256 equals it is only unlinked (never sealed twice); any other is
  sealed. Every root file write fsyncs its directory before the leftover goes (#14).
- **Every run re-asserts `chattr +a`** on the live file, due or not.
- **`verifyChain`** reports a prev-link break at the segment that has it and continues from that
  segment's actual sha256 (no cascade into the next one). A missing segment still cascades.
- **The rotate unit** gains `TimeoutStartSec=15min`, `RestrictAddressFamilies=AF_UNIX`,
  `IPAddressDeny=any` (new floor rows `TimeoutStartSec` 1, `IPAddressDeny` 235). The examples
  were re-rendered.
- **`audit_rotate_main.ts`** exports `runRotation(argv, deps)` (uid, io, lock owner, out, err);
  `main` is root's binding of it.
- spec §9.3 names `auditAttrExec()` as a closed set.

Gates:
- `tests/audit_chain.test.ts` (26). These are SEAMS in another process, not timers:
  - an append parked holding its shared lock across the swap is waited for and sealed;
  - an append that opened before the swap and locks after it lands in the new file.
- NO LINE LOST: the writer is under way before the rotation, and lines land on both sides.
- Crash at each step (`locked`, `append-off`, `linked`, `renamed`, `swapped`, `segment`, `sealed`,
  `head`): one segment, sealed once, +a re-asserted, idempotent third run.
- A middle segment re-gzipped VALIDLY gives exactly the prev mismatch; a CRC break is pinned
  separately.
- `runRotation`: 2, 0, a held lock, tampered → 1 with BROKEN lines. Non-root `main` is
  `test.if`.
- `tests/init_run.test.ts`: the `rotated` pairing verdict plus its older-START control.
- `tests/provision_selinux.test.ts`: a census proving every unit renderer under render/ is an EL
  drill input.
- `tests/spec_privileges.test.ts`: `auditAttrExec` keys and its one user.

Mutants red:
- swap unlocked; swap+seal unlocked;
- append unlocked; no inode re-check;
- no idempotent seal;
- no +a re-assert; no +a after the rename;
- prev cascade; prev unchecked;
- init without `rotated` (the pairing gate);
- census entry dropped.

EL: `EL_DRILL_INPUTS` gains `src/audit_chain.ts`, `src/audit_rotate_main.ts` and
`render/audit_rotate.ts`. The new required EL leg `audit-rotate`:
- fills the trail past 64 MiB;
- starts the service with systemd and expects `Result=success`;
- checks that the segment is root 0400 with lsattr `i` and that root's append is refused;
- checks that the new live file is the agent's 0600 with lsattr `a`, that truncation is refused,
  and that it starts with the START line;
- runs the root verify and expects intact.

AVCs fall to `no-avc`, which runs after it. The EL record is red until the beta-checkpoint
re-record.

## Addendum 2026-12-06 (2) — review of f625296fa1 (S2 #1/#2, S3 #4–#8)

- **Recovery never renames a stale ready file over the live trail (#6).** A crash between the link
  and the rename is UNDONE. The stale `.next.jsonl` and the `.sealing.jsonl` link are removed, +a
  is re-asserted, and the run rotates afresh under the lock. The new START is dated after every
  entry it seals, including entries the agent appended after the crash.
- `audit()` takes a gates-only `AppendSeams` third parameter, passed through to
  `appendTrailLine`. `AppendSeams.waitMs` bounds the lock wait for the refusal gate.
  `MAX_REOPENS` is exported.

Gates (`tests/audit_chain.test.ts`, 30):
- The fence and NO LINE LOST children now write through `audit()` from `src/audit.ts`, the
  production door, not the helper behind it (#1/#2).
- THE FENCE releases the parked append from inside the rotator's lock wait and waits for its
  done file. It no longer depends on a time budget (#8).
- The three refusal branches each have a leg (#7):
  - an append that never releases makes the rotation refuse and touch nothing (only the +a
    re-assert runs);
  - an append past its lock wait rejects and writes nothing;
  - an append rotated under it `MAX_REOPENS` times rejects, and no inode holds its line.
- A crash at `linked`, then an append, then the next run: one segment, the appended entry
  sealed, START later than every sealed entry (#6).
- Census "the one trail writer": no agent-side module but `audit_append.ts` opens the trail for
  writing. `audit_chain.ts` is the root rotator. `instance/roots.ts` is allowed only while it
  writes no bytes (open-and-close probes). Comments are ignored. Planted controls: audit.ts on
  `appendFile`, a second writer, a probe that writes.
- `tests/provision_selinux.test.ts` derives the EL census from what is RENDERED (#4): the kinds
  under `/etc/systemd/` in `rendered.index`, and the module that exports each registered
  renderer object anywhere under `src/provision/`. Each such module must be an input.
  `src/audit_append.ts` joins `EL_DRILL_INPUTS`.
- `tests/spec_privileges.test.ts`: the `auditAttrExec` census matches the identifier anywhere
  (aliased imports included) or a namespace import of exec (#5), with planted controls.

Mutants red:
- audit.ts on `appendFile` (4 red);
- the stale ready file renamed;
- the rotator lock falling through;
- a write after the reopen cap;
- the append lock wait unbounded;
- a unit renderer dropped from the inputs.

## Addendum 2026-12-06 (3) — review of 047266ae2d (S3 #1–#4)

No wire or reader-visible shape changes. The gates-only paths are now enforced.

- `audit()`'s seams (#1) follow the `pinned_path.ts` `gatePin` precedent.
  - `appendTrailLine` honours seams only when `gateSeams` (in `src/audit_append.ts`) registered them in a WeakSet and froze them.
  - Any other non-empty seams throw before the open: `audit: gates-only seams (…) reached appendTrailLine from a caller that is not a gate — refused`. Through `audit()` the error is logged and no line is written.
- The EL census (#2) now also follows what the owners RUN.
  - It takes every `src/provision/render/` module reached through the systemd owners' value imports, transitively (`Bun.Transpiler.scanImports`).
  - Each such module must be in `EL_DRILL_INPUTS`, which holds `systemd_floors.ts`.
  - The one exemption is `render/types.ts`, with its reason; a stale exemption is red.
- The `auditAttrExec` census (#3) also counts these as reaching the exec module:
  - `import()` or `require()` of it, including template-literal specifiers;
  - `export * from` it.
- The trail-writer census (#4):
  - The `provision/` skip is gone. `provision/apply.ts` is a named writer: it creates the file once, empty, and seals it. That reason is held by `tests/provision_plan` "the token and the audit log are never rewritten", whose presence is asserted.
  - The write patterns are calls: the write, copy, rename, link and truncate families, `createWriteStream`, `.writer(`, `Bun.write`, `O_TRUNC`, and an `open` whose flag string writes (`w`, `a`, `r+`, `wx`, `as+`).
  - A probe may not truncate.
  - Stale writer and probe entries are red.

Gates:
- `tests/audit_chain.test.ts` (32 tests):
  - the forged, copied and `waitMs`-only seams are refused, both directly and through `audit()`, with nothing written;
  - `{}`, no seams, and registered seams are honoured;
  - the `gateSeams` import census has 8 planted forms and 2 controls;
  - the trail census has 13 planted forms and 3 controls.
- `tests/provision_selinux.test.ts`: two planted controls, `systemd_floors.ts` dropped and a new render helper.
- `tests/spec_privileges.test.ts`: 5 new planted forms and 1 control.

Mutants red (8):
- the seams check removed;
- the seams not registered (5 red);
- `audit.ts` importing `gateSeams`;
- the floors dropped from the inputs;
- a dynamic `import('../exec')`;
- `require('../exec')`;
- a `writeFileSync` and a `createWriteStream` on the trail under `provision/`.

NEEDS: the EL re-record, because `src/audit_append.ts` (an input) changed. The parent owns it at the beta checkpoint.

## Addendum 2026-12-11 — RCY-101 (delta re-audit, C7b): the set-aside inode is sealed as captured

Shape changes on the host (`src/audit_chain.ts`):
- **The capture.** Under the exclusive lock and while the live inode is still `+a`, root reads its
  bytes and writes `<audit>/.sealing.capture.json` (`{bytes, sha256}`, root 0400) BEFORE `-a` for
  the link and the rename. New `ChainStep` `captured` (between `locked` and `append-off`).
- **The seize.** After the rename, still under the lock: `.sealing.jsonl` becomes `root:root 0400`
  (`ChainIo.seize`, a new required member; root's `chown` + `chmod` in `ROOT_IO`) and `+a` again.
  The seal unsets `+a` on it only to unlink it, then drops the capture.
- **The proof.** The seal refuses (throws; the file stays root's and append-only as evidence; every
  later run refuses again) unless the sealing file BEGINS with exactly the captured bytes. Bytes past
  the capture (a writer that bypassed the append lock) are sealed too, with a journal WARNING; the
  seal header gains optional `captured_bytes` (absent for a sealing file left by an older agent).
- **Recovery** seizes and `+a`s any leftover `.sealing.jsonl` BEFORE it reads it; a capture with no
  sealing file (a crash between the capture and the link) is dropped; the half-swap undo drops it too.

Why: `-a` must come off for `link`/`rename` (Linux refuses both on an append-only inode). In that
instant an agent descriptor could clear `O_APPEND`, and the old inode stayed the agent's (0600,
open-by-path writable) until the seal — so the agent account could rewrite or truncate a whole
month before root chain-hashed it, and `verifyChain` said intact.

Gates: `tests/audit_chain.test.ts` — the sealing file truncated by path, rewritten by path, and
rewritten in place through a descriptor opened before the rotation, each in the `renamed` window →
refused, no head, no segment, file kept, seize + `+a` recorded BEFORE the swap ends; bytes appended
past the capture → sealed with `captured_bytes`, warned; a crash at `renamed` then a forgery → the
next run seizes first, then refuses; `captured` joins the crash-at-every-step legs; the swap's
attribute order pinned. Mutants: capture proof skipped → 5 red; seize dropped from the swap → 4 red.

NEEDS (EL VM drill): `lsattr` on the sealing inode during a held rotation shows `a`, `stat` shows
root:root 0400; the agent account's `truncate` on it gets EPERM.

## Addendum 2026-12-11 (2) — RCY-100 / RCY-259 (delta re-audit, C7b): root runs its own copy

Owner ruling (C7b brief): option (a), the host-map renderer pattern.

- **The unit changed.** `<agent unit>-audit-rotate.service` was
  `ExecStart=<bun_bin> --no-env-file --no-install <agent_dir>/src/audit_rotate_main.ts …`,
  `WorkingDirectory=<agent_dir>`. It is now
  `ExecStart=<D>/bun --no-env-file --no-install --config=<D>/empty.bunfig.toml <D>/src/audit_rotate_main.ts …`,
  `WorkingDirectory=<D>`, `D = <host_base>/audit_rotator/<instance>` (`AgentLayout.auditRotatorDir`,
  `root:root 0755`, its base created like `<host_base>` itself, via a temporary name).
- **The copy** (`src/provision/audit_rotator.ts`): the closure `AUDIT_ROTATOR_FILES`, a copy of the
  verified Bun, an empty bunfig and `VERSION` (grammar 1 + the copied bytes' digest), written last by
  the same `renderer-install` action as the host-map renderer. Plan installs when `VERSION` is absent
  or names another digest; a closure that cannot be read whole is a refusal. Per instance: no
  instance's copy is another's, so no cross-instance downgrade exists.
- **SELinux** (S9 rows `Q` `usr_t` recursive, `Q/bun` `bin_t`).
- **The source is judged** (RCY-259): plan refuses an agent_dir that holds ANY walked entry owned by
  a non-root uid or group/other-writable (`agentTreeTrustRefusals`), naming the `chown -R`/`chmod -R`
  fix. Previously only the pinned files were judged and root copied the rest.

Why: the old unit ran, as root, bytes the agent tree's owner (and anyone able to write a deep
`node_modules` file, or the Bun binary) could change.

Gates: `tests/provision_audit_rotator.test.ts` — the closure equals the computed value-import closure;
a census of every `User=root` unit across four layouts: each Exec path and WorkingDirectory under
`<host_base>/` (a planted body → red); install / same / other-digest / unreadable legs; the trust
legs (a uid-1000 file, a 0664 file, a deep `node_modules` 0646 file → refused; control accepted).
`provision_access`'s owner case now expects the trust refusal beside the access verdict.

NEEDS (EL VM drill): the timer's run under SELinux enforcing executes `<D>/bun` (`bin_t`) and reads
`<D>/src` (`usr_t`); with fapolicyd running, the execute line for `<D>` (RCY-100 fapolicyd follow-up).
