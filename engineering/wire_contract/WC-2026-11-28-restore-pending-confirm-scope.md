# WC-2026-11-28-restore-pending-confirm-scope — an unclosed NEEDS_DB_RESTORE run blocks only a `needs_restore` confirm

- **Date:** 2026-11-28 (RC delta audit RCD-11, review of 9d80a11718).
- **Decision:** none needed — narrows the RCD-11 block (WC-2026-10-30-update-run, addendum
  2026-11-28) to what it was meant to block.

## Shape before (TS, the defect)

`bootRunDecision` (`src/core/update/run/boot.ts`): `confirmSentinel` was false whenever an unclosed
`NEEDS_DB_RESTORE` run existed, whatever the sentinel said. The documented remedy (restore the
database, then the panel code restore of the previous release — which writes a `pending` sentinel
for the restored tree — then `update abort`) left that sentinel `pending`: no confirm, no push, no
prune, and the watchdog's next red `/health` rolled the restore back to the failed tree.
`readBootRun` also returned null on an unreadable journal BEFORE consulting `unclosedRestore`, so a
torn file beside the unclosed run let the boot confirm its `needs_restore` sentinel (RCD-11 again).

## Shape after (TS)

- `BootRunDecision` gains `confirmNeedsRestore`. Unclosed restore run → `confirmSentinel: true`,
  `confirmNeedsRestore: false`: a `pending` sentinel (the restored tree's, `bootedTreeMatches`
  still applies) is confirmed as on any boot; a `needs_restore` one is not, and the loud
  `update abort` line still prints. No run → both true. Run in flight → both false (it confirms
  itself). Smoke boot → all false.
- `confirmBootedCodeUpdate` gains a 6th parameter `needsRestoreConfirmable` (default true); the
  `settleBootConfirmation` seam passes `decision.confirmNeedsRestore`.
- `readBootRun` on an unreadable journal returns the readable unclosed restore run when one exists
  (else null, as before).

## Reason

A gate that holds the human's own remedy hostage to the failure it repairs inverts its purpose;
an unreadable sibling must not hide the run that blocks the confirm.

## Gate reconciliation

No frozen fixture carries boot confirmation; no fixture edit. Gate: `update_run_boot_native`
"RCD-11" legs "review: a PENDING sentinel … IS confirmed" and "review: an unreadable journal …
does not hide it" (red before), decision shapes carry `confirmNeedsRestore`.
