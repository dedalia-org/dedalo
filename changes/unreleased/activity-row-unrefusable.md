---
title: An Activity row is no longer lost when the request carried an unusual character.
type: security
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-09-05-preauth-intake-bounds
---
A login name, an option or a file name holding a NUL character or a broken Unicode
sequence made the database refuse the whole Activity row, and the action — a refused
login, an export, an upload — left no trace in the Activity area. Such characters are
now stored as the replacement character (�), and a long value is cut without breaking
an emoji in two, so every action keeps its row. A detail nested deeper than six levels
is stored as `[nested too deep]`, and a value with no meaning in JSON (a missing value,
an infinite number) is stored as empty, so no such detail can refuse the row either.
