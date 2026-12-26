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
  the agent's lines follow byte for byte. Since 2026-12-23 (RDA-412/507) the file is a series of
  gzip members (the header alone is the first), and the header may also carry `captured_bytes` and
  `captured_sha256`; a one-member segment sealed before still verifies. `prev.sha256` is the sha256 of the previous sealed FILE.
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

## Addendum 2026-12-16 — RCZ-052 / RCZ-047 / RCZ-253 / RCZ-190 (Phase C re-audit): root acts on descriptors in a closed directory; a crash's capture is proved, never dropped unread

- **The entry refuses a movable audit directory** (RCZ-052). `runRotation`, BOTH verbs, before
  the lock file or any other operation: the audit directory must be a real directory (not a
  symlink), root's, not group/world-writable, and its whole ancestry must pass the agent boot's own
  rule (`instance/roots.ts auditAncestryProblem`, lexical and real chains). Otherwise exit **2**
  with the reason; nothing in the directory is touched. Previously only `uid !== 0` was checked —
  in the home layout the site account, once its home is handed back, could rename `dedalo/` aside,
  plant a trail and race root's `chownSync`/`chmodSync` onto a symlink to a block device.
- **Every mode and owner change is on a descriptor** (RCZ-052). `prepareNext` fchmod 0600 then
  fchown (the live file's owner, read from the LOCKED live descriptor) on its O_EXCL descriptor
  before close; `writeRootFile` unlinks a stale `<name>.tmp` (never follows it), opens O_EXCL and
  fchmods before the rename; `ROOT_IO.seize` opens O_NOFOLLOW and fchown/fchmods. No
  `chown`/`chmod` by path is left in `audit_chain.ts` / `audit_rotate_main.ts` (census).
- **The unit** gains `PrivateDevices=yes` (no block device reachable by any name; `ProtectSystem=strict`
  never covered `/dev`); the renderer header's "SANDBOX: it writes the audit directory only" is
  restated as what the unit does confine. `CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_FOWNER
  CAP_LINUX_IMMUTABLE` is rendered too (`render/audit_rotate.ts` `ROTATOR_CAPABILITIES`, dated in
  `render/systemd_floors.ts`; corrected 2026-12-24, RDA-1492: this entry said it was still open).
- **The directory is closed around the new live inode** (RCZ-047). `audit/` goes 0700 (fchmod on an
  O_DIRECTORY|O_NOFOLLOW descriptor) after the capture, before the next file exists, and back to
  0755 after the new live inode is `+a` and the set-aside inode is seized — before the lock is
  released. Without it the agent could open the new inode O_RDWR between its chown and its `+a` and
  keep a non-append descriptor for the whole next segment (the kernel checks append-only only at
  open/F_SETFL/truncate/fallocate). No `/proc` fd scan: the inode is born inside the closed window,
  and Linux checks search permission at every lookup against the directory's CURRENT mode, so no
  earlier directory descriptor or cwd reopens the way; the agent holds no DAC capability. A crash
  inside the window leaves it closed (safe); every run re-asserts `+a` on the live file FIRST (a
  refused recovery too — `finally`) and only then reopens it. **The agent side:**
  `appendTrailLine` waits out EACCES on the open (and treats an EACCES inode re-check as a rotation)
  within its existing `APPEND_LOCK_WAIT_MS` deadline; past it the line fails like any other. The
  agent boot's preflight run inside the window sees EACCES and refuses (systemd restarts it).
- **A crash's capture is proved, never dropped unread** (RCZ-253). A crash at `append-off` or
  `linked` left the OLD live inode without `+a`. Recovery (both the half-swap undo and the
  no-sealing-file case) now proves the live file still BEGINS with the captured bytes (length +
  sha256) and KEEPS the capture; the next `captureLive`, under the lock, proves it again before
  replacing it — so a descriptor that cleared O_APPEND in the crash window cannot rewrite between
  the proof and the next seal. A mismatch refuses: live file and `.sealing.capture.json` kept as
  evidence, `+a` re-asserted, every later run refuses again. `dropSealing` now drops the capture
  BEFORE the sealing link (a crash between them leaves a head-covered sealing file, never a capture
  beside a live file it does not describe).
- **The entry reports a refused rotation as BROKEN** (RCZ-253): `runRotation` catches a
  rotation refusal/failure (the lock-held refusal still throws), writes
  `[audit-rotate] BROKEN: the rotation refused or failed — <reason>`, still verifies the chain, and
  exits **1**.
- **RCZ-190**: `audit_rotate_main.ts`'s header names root's copy under
  `<host_base>/audit_rotator/<instance>/` and the operator's verify command against it.

Gates (`tests/audit_chain.test.ts`): RCZ-052 — a parent owned by this non-root account (real
filesystem, rootUid 0) → both verbs 2, no attribute call, directory unchanged; injected ancestry
(parent uid 1001, symlinked / group-writable / uid-1001 audit dir) → 2 untouched, an all-root chain
→ 0; census of by-path chown/chmod; a planted `chain.head.tmp` symlink is replaced, its target
untouched. RCZ-047 — the directory mode at every window (`755 755 700 700 700`, `+a` on the new
inode at 700, `755` from `swapped`); a crash at `append-off`/`linked`/`renamed` leaves 0700 and the
next run's first live `+a` happens at 0700, then 0755; an append into a closed directory waits and
lands, past its deadline fails writing nothing. RCZ-253 — crash at `append-off`/`linked` × {truncate
by path, rewrite by path, pwrite through a descriptor held across the crash} → refused on two later
runs, capture + live kept, no head/segment, `runRotation` 1 with BROKEN; a pwrite after the next
run's proof but before its capture → refused; an honest append after a crash → sealed. Mutants
(each red): ancestry check skipped (2), directory never closed (4), reopened only by the next run
(3), append without EACCES retry (1), half-swap capture dropped unread (3), append-off capture
dropped unread (4), capture replaced unproved (1), stale temp reopened (1).

NEEDS (EL VM drill): as the agent account, `open(<audit>/.next.jsonl, O_RDWR)` during a held swap →
EACCES; after `swapped`, an O_RDWR open of `audit.jsonl` → EPERM and an O_APPEND append lands; the
unit's `PrivateDevices=yes` run still spawns `chattr`.

### Follow-up 2026-12-16 (adversarial review of the addendum above)

- **A swap step that THROWS is repaired at once** (RCZ-047). A failed chattr, link, rename or seize
  inside the closed window (the process alive, unlike a crash) no longer leaves `audit/` 0700 until
  the next hourly run (every agent append waiting its whole deadline, then failing). `swapLive`
  catches it and runs `repairFailedSwap`: `+a` on the live file, the set-aside inode seized and `+a`
  when it is a separate inode, the ready `.next.jsonl` removed — THEN `audit/` reopened; any of
  those failing leaves it closed (said) for the next run's recover. The swap's error is rethrown:
  the entry still reports BROKEN, exit 1. Order note: `+a` before the ready file's unlink (the
  brief's order was the reverse) — both precede the reopen, and a dying run then leaves exactly a
  crash's state.
- **A stale capture is dropped, not proved** (RCZ-253, upgrade). The pre-fix `dropSealing` order
  (sealing link first) could crash leaving `.sealing.capture.json` of the segment `chain.head`
  already sealed, beside a NEW live file. In recover's no-sealing branch a capture whose bytes the
  head's own segment sealed (segment sha256 = the head's; its `captured_bytes` and prefix sha256 =
  the capture's) is removed and said (`… was left by a crash after <segment> was sealed …:
  removed`), no proof. Any other capture is proved as before. `dropSealing` gains the gate step
  `unsealing` between its two removals.

Gates (`tests/audit_chain.test.ts`, each mutant red): the RCZ-047 window test samples the mode at
the next file's BIRTH (`next born @ 700`, through `io.now()` in prepareNext) and at the set-aside
inode's seize/`+a` (700) — close moved after prepareNext (1), reopen moved before protectSealing
(1); a throw at `append-off`/`linked`/`renamed` → 0755, live `+a` after its `-a`, sealing seized,
no ready file, still thrown, next run seals — repair removed (4); a throw whose repair `+a` fails →
stays 0700 — reopen before `+a` (1); every refused RCZ-253 run from 0700 ends 0755 — reopen out of
the `finally` (6); the inode re-check's EACCES (directory closed in `afterOpen`) lands the line once
— bare `stillNamesPath` (1); a crash at `unsealing` leaves no capture, the head-covered sealing file
only — old order (1); the old-order crash state (exact and with bytes past the capture) → capture
dropped and said, segment 2 sealed — stale check removed (2); a genuine capture after a head still
refused — stale check always true (1); the census judges fs imports (any alias, namespace/default,
dynamic) and spawned `chown`/`chmod` argv, planted controls red — an aliased `chmodSync as setMode`
import in audit_chain.ts (1); `ROOT_IO.seize` on a symlink throws ELOOP, target unchanged — O_NOFOLLOW
dropped (1). Crash drills now use `crashing()` (every root operation after the crash throws), so a
throw-as-crash is not repaired in-process.

### Follow-up 2026-12-17 — a rotation KILLED inside the closed window (full review, S2)

A SIGKILL / OOM / power cut inside `swapLive`'s closed window runs no in-process repair: `audit/`
stays root `0700`. Before: the agent's boot preflight got EACCES on the trail, said "does not
exist", `Restart=always` spent its start limit in ~15 s, and nothing reopened `audit/` before the
next hourly timer run (no boot-time run) — the agent stayed down for an operator.

- **The agent unit `Wants=` and is `After=` `<agent unit>-audit-rotate.service`**
  (`render/unit_agent.ts`): every agent start — boot, apply, an automatic restart — first runs
  root's rotator oneshot (recover, `+a`, reopen; a due rotation too) in its OWN root sandbox.
  Wants, not Requires: a BROKEN rotation never keeps the agent down. Not `ExecStartPre=+`: that
  would run root code under the agent unit, outside the rotator's confinement, restating its
  command. No `OnBootSec=` on the timer: the agent's own start (enabled at boot) already pulls the
  run in, and only the agent appends to the trail.
- **The boot preflight names the window** (`instance/roots.ts`): a ROOT-owned `audit/` at exactly
  `AUDIT_DIR_CLOSED_MODE` (0700, now defined in roots.ts, re-exported by audit_chain.ts) is waited
  for up to `AUDIT_CLOSED_WAIT_MS` (10 s, synchronous, before anything is served), then refused as
  "is CLOSED (mode 700) and stayed closed past … : root's audit rotation is swapping … or was
  killed inside that window", with the commands that reopen it. An agent-owned 0700 directory is
  not taken for one (refused as not root, at once). The trail's lstat errno is said: ENOENT "does
  not exist", EACCES "cannot be reached (EACCES)", any other by code.

Gates (each mutant red): `tests/audit_chain.test.ts` "killed after 'append-off': the boot names
the closed directory, the rotator run before the agent reopens it, the boot then passes" — the
wait removed (1); `tests/instance_roots.test.ts` closed waited out / refused past the bound — wait
removed (2), agent-owned 0700 not waited — owner ignored (1), EACCES said as EACCES — errno
ignored (1); `tests/provision_render_units.test.ts` "wants root's audit rotator and is ordered
after it" — the two lines removed (1).
- **A killed rotator is rerun** (closes the running-agent case): the rotate oneshot renders
  `Restart=on-abnormal` + `RestartSec=30s` — a signal, TimeoutStartSec, watchdog or core reruns
  recovery within 30 s while a RUNNING agent's appends wait; a BROKEN exit 1 or refused exit 2 is
  a verdict and never loops. Oneshot + `Restart=` ≠ `no` needs systemd 244: `systemd_floors.ts`
  dates `Restart=on-abnormal` at 244 (≤ SYSTEMD_FLOOR 249). Gate
  `tests/provision_audit_rotator.test.ts` "a killed rotation is rerun…" — lines removed (1),
  `on-failure` (1), floor row removed (1).
- **The half-swap undo clears `+a` before its unlink** (final review, S2). A swap that THROWS
  between the link and the rename is repaired with `+a` on the live inode, which `.sealing.jsonl`
  still names; Linux refuses to unlink a name of an append-only inode (EPERM), so every later
  recover failed there and the trail was never sealed again. `recover` is split (`recoverBeforeLink`
  / `undoHalfSwap` / `finishSealing`); `undoHalfSwap` closes `audit/` (0700), clears `+a`, unlinks
  the ready file and the sealing link, re-sets `+a` — `rotateAudit`'s finally reopens only after its
  own `+a` (RCZ-047 held: the trail is never `-a` in an open directory). Gate
  `tests/audit_chain.test.ts` "a swap that THROWS at '<step>', repaired, then the next run (unlink
  of an append-only inode refused…)" for locked/captured/append-off/linked/renamed/swapped, the
  drill modelling the kernel's EPERM (spyOn `unlinkSync`) and asserting every `-a` on the live file
  happens at 0700 — the old undo red at 'linked' (EPERM), the close removed red (mode 755).
- **apply never reopens a closed `audit/`** (review r3, S2). `provision apply` judged a root-owned
  `audit/` at 0700 as drift and planned `chmod 0755` in its fs phase — BEFORE the trail's `+a`
  (seal phase): an open directory over a writable trail after a rotator killed past the rename, or
  a reopen mid-swap. `plan.ts auditDirInRotation`: owned as declared AND exactly
  `AUDIT_DIR_CLOSED_MODE` is root's rotator's window, not drift (the trail's `+a` is still
  planned; the rotator reopens after its own `+a`); any other mode or owner is drift as before.
  Gate `tests/provision_plan.test.ts` "a CLOSED audit/ … is not drift" — the plan EXECUTED on a
  closed `audit/` with the trail `-a`: only `append-only`, the directory still 0700, then converged;
  0750 and a uid-990 0700 still fixed. Red with the exemption removed.
- **prepareNext's descriptor-only owner/mode is gated by its OUTCOME** (review r3): a symlink to a
  0644 victim swapped in for `.next.jsonl` between the O_EXCL open and the fchmod/fchown (through
  `io.now()`) leaves the victim's mode, owner and bytes unchanged — red with a by-path
  chmod/chown after the close. The census now reads the rotator's whole closure
  (`AUDIT_ROTATOR_FILES`) with one judged exemption: `flock.ts` may import `chownSync`/`chmodSync`
  for `mkdirExact` alone (one call each, inside it), and the rotator's own modules make no
  `.mkdir(` call — a by-path helper added to `flock.ts` is red.
- **The refusal is the verdict** (review r4). `rotateAudit`'s `finally` could replace recover's
  evidence refusal with the `+a`/reopen step's chattr or chmod error. `recoverThenReopen` catches
  the refusal, runs `+a` then reopen, says a failure of those on the journal (`WARNING: after the
  refused recovery, … failed too — <reason>`; the directory stays closed) and rethrows the REFUSAL;
  with no refusal the `+a`/reopen failure is thrown as before. Gate `tests/audit_chain.test.ts` "a
  refused recovery whose +a then fails too…" — the old `finally` red (the chattr message thrown).
- **Gates tightened** (review r5, gate-only). (a) The THROWS-at repair gate samples `audit/`'s mode
  at every repair act — `+a` live, seize and `+a` of the set-aside inode, the ready file's unlink —
  all 700, the reopen (755) only after the last; red with the reopen moved after `+a` live (all
  three legs). (b) OUTCOME gate: every rotator path (entry rotate+verify, a crash at each of the 10
  steps and its recovery, a repaired failure, a refused recovery) runs with
  `chown/chmod/lchown/lchmod` (sync and `promises`) spied — none called; red with a `flockIo().mkdir`
  in the entry (mkdirExact) and with a by-path chmod/chown in prepareNext. The flock.ts exemption
  rests on it; the spelling backstop (`.mkdir(`, `ensureInitDirs`, `acquireInstanceLock`) now
  covers every closure file but flock.ts/lock.ts. (c) The census is an fs ALLOW-LIST: any other
  imported name (`promises`, `default`, a new door) is a finding; both shapes planted red.
- **The copy is switched whole** (coordinator ruling 2026-12-17 under the owner's delegation). `D`
  is now `<host_base>/audit_rotator/<instance>/current` (`AgentLayout.auditRotatorDir`), a root link
  to a version directory `<digest>/` inside the real directory `AgentLayout.auditRotatorRoot`
  (root 0755) — the runtime copy's shape and door (`runtime-install`: a fresh directory, the bytes
  written hashed and held to its name, VERSION last, `current` renamed onto it; leftovers, resume and
  the tail's removals the same); `renderer-install` is gone. The unit's Exec paths and
  WorkingDirectory go through `current`, so a rotation never runs a copy torn by a change of
  agent_dir or bun_bin during it. The host map renderer moved the same way
  (`<host_base>/map_renderer/current`; `identities.json` stays at the real directory;
  `MAP_RENDERER_HISTORY` revision 7). SELinux Q/bun and R/bun are `<root>/[0-9a-f]{64}/bun`;
  fapolicyd's `dir=` lines are unchanged. Migration: a host with the in-place copy has no `current`,
  so the next apply installs a version and removes the flat entries. Gates
  (`tests/provision_host_io.test.ts`): "… switched whole: interrupted, or its source changed during
  the copy …" (real tree: the live copy is the previous version byte-for-byte, the next apply
  converges, plan `[]`) — red with the digest check off, the switch before the copy, the copy into
  the serving directory, the half-made directory not cleared; "… migrated from today's in-place copy
  …" — red with the flat entries kept.
- **Migration safe across a crash** (review of the versioned copies, finding 0). The flat files
  are removed in the TAIL (`remove-leftover`, after `daemon-reload` and the restarts), never in the
  fs phase: the loaded unit names the flat Bun until the reload. `daemon-reload` is resumable:
  `unitState` reads `systemctl show --property=NeedDaemonReload --value <unit>` and plan reloads when a
  unit it renders says yes. Gates: `provision_host_io.test.ts` "… killed at daemon-reload …" (real
  tree: the flat Bun still there for the loaded unit; the rerun reloads before any removal, then
  converges) — red with the flat files removed in the fs phase, red without the NeedDaemonReload
  read; `provision_plan.test.ts` "migrating both copies while their units change …", "NeedDaemonReload
  of a unit this plan renders …".
- **Review v2** (same change). A leftover `x.dedalo-provision.tmp` (an install killed mid-file) is
  removed as a temp, never renamed: `x`'s removal renames onto that name first (`apply.ts
  removeLeftover`; gates: the migration tests of `provision_host_io.test.ts` and
  `provision_apply.test.ts` plant one — red with the rename kept, ENOENT). A new version of any root
  copy on an enforcing host plans the copy root's recursive restorecon after the install
  (`provision_plan.test.ts` "a new version of each root copy on an enforcing host …" — red per copy
  with `created.add(copy.root)` withheld). The NeedDaemonReload parse is gated on the real door
  (`init_exec.test.ts`: `yes` → true; red when parsed as `true` or by exit code).

## Addendum 2026-12-24 — RDA-1764: a live trail that lost its START line is a break of the chain

`verifyChain` answered "intact" when `audit.jsonl` was gone, empty or began with an entry although
`chain.head` existed, and the next rotation sealed such a file as a valid link: a month of lost
entries became a permanently intact chain.

- With a head, the live file must exist and begin with the `start` line that continues it. Otherwise
  verify (and so the hourly unit) prints `BROKEN` and exits 1: `audit.jsonl: missing, …`,
  `audit.jsonl: has no START line, …` or `audit.jsonl: has a START line that continues seq N, …`.
- A rotation still seals that file: no entry is thrown away. The seal header records why in
  `start_problem` (optional; absent on a healthy segment), and verify names that segment on every
  later run, like a missing one.
- `provision apply` still creates an absent trail empty. The next hourly run then reports it.
- Limit: this finds a loss (a restore, a slip), not a forger. Root can write a START line.

Gate: `publication/host_agent/tests/audit_chain.test.ts`, "the LIVE trail deleted, emptied, …".

## Addendum 2026-12-24 — RDA-1425: a lost `chain.head` is a break, and stops every rotation

A missing `chain.head` meant "nothing sealed yet": verify answered intact, and the next rotation took
number 1 again and replaced the sealed `audit.000001.jsonl.gz` with the live trail.

- With no head, any segment or tombstone, or a trail whose START line names a sealed segment, is
  `chain.head: missing, but …` and exit 1. With a head older than the segments, `beyond chain.head`
  (as before).
- In either state the run refuses before it swaps, seals or prunes, exits 1 and keeps every file; +a
  on the live file is still re-asserted. The one exception is a crash between the segment and the
  head: the trail is still set aside, and the next run finishes that same seal. A `.tmp` left by a cut
  write (a power cut, the memory limit) is no segment: the next run writes it again.
- A seal replaces a segment on disk only when its header is the same seal (seq, previous link,
  captured sha256); any other is refused and kept.
- `chain.head` written again by hand from the newest segment verifies. With no segment left either,
  a head whose sha256 is a word (`lost`) lets the rotation go on, and every check stays BROKEN.
- Limit, as above: this finds a loss, not a forger. Root can write `chain.head`.

Gate: `publication/host_agent/tests/audit_chain.test.ts`, the "RDA-1425" tests.
