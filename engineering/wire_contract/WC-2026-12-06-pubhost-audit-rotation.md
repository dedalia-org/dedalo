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
