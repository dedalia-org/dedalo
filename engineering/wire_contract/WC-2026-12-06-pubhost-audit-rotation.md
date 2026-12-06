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
