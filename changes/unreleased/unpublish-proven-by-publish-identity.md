---
title: Withdrawing a record from the public site is now judged the way it was published, so fewer withdrawn records stay online.
type: fixed
audience: admin
date: 2026-12-11
breaking: false
wc: WC-2026-12-11-unpublish-identity-and-gate
---
Several cases could leave a deleted or unpublished record online while the system reported it
withdrawn, or remove one that was meant to stay:

- a record published through an element alias (an element re-using another element's tables
  under its own name or folder) was looked for in the wrong place, so its withdrawal gave up;
- the combined download of a file publication (the merged document and the zip next to the
  per-record files) kept a withdrawn record until the next publication run. It is now removed
  together with the record's own file — also when a publication run withdraws the record and is
  then stopped or fails — and rebuilt on the next run;
- a publication run that could not delete a withdrawn record's file stopped with an error, and
  neither that record nor the ones it had already withdrawn were recorded. The record now stays
  owed (retried automatically) and the others show as withdrawn;
- a table set to publish every record (`is_publishable`) was ignored when checking whether a
  removal was still owed, and when checking the public site;
- a record created again under the same number was taken for the deleted one, and the deleted
  one's withdrawal was dropped;
- publishing through one element did not cancel the pending withdrawal of another element
  that writes the same table;
- the public-site check removed what it had found earlier without checking again, so a record
  published in between could be removed.

A record withdrawn by a publication run now shows as *unpublished* in its publication history.
