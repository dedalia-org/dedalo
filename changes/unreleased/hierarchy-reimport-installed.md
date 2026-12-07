---
title: An installed hierarchy can now be re-imported from *Maintenance › Install hierarchies*, behind an explicit warning.
type: changed
audience: admin
date: 2026-12-06
breaking: false
---
Ticking an already-installed hierarchy (for example `es`) and pressing *Import hierarchies* used to skip it silently; the separate *Reset to seed* button was the only way to reload it. The import now re-imports it, after a warning that names the hierarchies, states that all their current terms and every change made to them will be deleted with no undo, and stays locked until the administrator ticks *I understand … and I take responsibility for this action*. Hierarchies that are not installed are imported as before. The *Reset to seed* button is gone: it did the same thing.

The warning also states what the re-import requires — the root user, maintenance mode switched on, a recent verified database backup and no update in progress — so the administrator knows before confirming. When an installed and a new hierarchy are ticked together, the re-import runs first: if it is refused, nothing is imported.

Without a recent database backup the re-import is refused. The warning offers an opt-in *Re-import WITHOUT a recent database backup* box (never pre-ticked) for an administrator who accepts that the current data can then never be recovered; the waiver is recorded in the server log with the user.
