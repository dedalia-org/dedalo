---
title: Any logged-in user could read another user's complete activity history through an information widget; this is closed.
type: security
audience: admin
date: 2026-12-06
wc: WC-2026-12-06-widget-data-containment
---
The request that computes an information widget did not check that the widget's field belongs
to the section it was asked about. By asking for the users section's activity widget on a
section every user can open, with another user's number as the record, anyone signed in
received that user's full activity history. A widget is now computed only for a field of the
section it is asked about, and the user-activity widget only on the users section.
