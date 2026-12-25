---
title: Propagate Add, Delete and Replace work on records that already hold values.
type: fixed
audience: user
date: 2026-12-24
---
The tool applied the value together with the internal item numbers of the record it was
composed on. **Add** was refused on most records that already held another value,
**Delete** left the value in place wherever a record held it at another position and still
reported success, and **Replace** could leave the label or qualifier of the old value
attached to the new one, or drop it although the value had not changed. The value is now
matched by what it says, never by its number. In a text kept per language, a new value takes
its place as the translation of the text the other languages hold at that position, together
with the label or qualifier of that entry. If you ran a Delete over text, date, number or
link fields, search for the value again: some records may still hold it.
