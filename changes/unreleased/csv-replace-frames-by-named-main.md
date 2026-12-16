---
title: A CSV import in replace mode no longer deletes the dataframe entries of a component the file does not mention.
type: fixed
audience: user
date: 2026-12-16
---
A CSV cell exported in the older format carries a component's value together with its dataframe entries (for example labels or ratings). In replace mode, the import used to remove the stored entries belonging to the component of the column that carried the cell, even when the cell's entries all belonged to another component sharing the same dataframe. That other component then kept its old entries and received the new ones next to them. Replace mode now replaces, in each dataframe, exactly the entries of the components the file names, and keeps everything else.
