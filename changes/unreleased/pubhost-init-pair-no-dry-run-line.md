---
title: A real pairing by the guided publication-host install no longer prints a dry-run line.
type: fixed
audience: admin
date: 2026-11-30
---
`provision init` proves a pairing with a dry run before it pairs for real. The proof's closing
line, *--dry-run: nothing was kept*, was printed between the two, so a real pairing read as if
it had been a dry run. That line is now shown only when init stops after the proof.
