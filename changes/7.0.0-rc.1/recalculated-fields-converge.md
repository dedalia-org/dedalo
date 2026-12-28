---
title: Fields calculated from other records stay up to date after a cancelled or repeated recalculation.
type: fixed
audience: user
date: 2026-12-23
---
Cancelling the background job that recalculates linked fields left them out of date until the server was restarted; the server now finishes them by itself within a few minutes. A recalculation repeated after a restart no longer clears a value typed in the meantime. A field that copies its value from a section whose ontology is not installed keeps its value; it was emptied. Deleting a record no longer adds a history entry for it after its deletion.
