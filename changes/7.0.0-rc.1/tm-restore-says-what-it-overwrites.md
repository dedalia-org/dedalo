---
title: The Time Machine asks about what the chosen entry really restores, and a list left open cannot overwrite a recovered record.
type: fixed
audience: user
date: 2026-12-24
breaking: false
wc: WC-2026-11-10-tm-restore-unchanged-notice, WC-2026-11-22-tm-recover-consumes-deleted-listing, WC-2026-08-29-tm-apply-value-confirm-label
---
**Apply and save** named the language the field was opened in, not the one of the entry you picked: for a name with transliterations it announced that the base form would be overwritten when only the Greek form was, and for an entry that holds only dataframes it announced a change of the text. It now names the language that entry restores, or says that only the dataframes change. Recovering a record from a list of deleted records left open, after somebody else had recovered and edited it, replaced it with the version deleted and lost those edits; it is now refused and the list is read again. Reverting a second time a batch run made in Dédalo v6 no longer reports as changed the fields that were empty before the run. See [Time machine](./using/tools/using_time_machine.md).
