---
title: A hierarchy whose TLD was typed with spaces or capitals can now be generated.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
---
The hierarchy checks accepted a TLD such as `Es ` (with a trailing space or capitals)
and reported the hierarchy as ready to provision. Generate read the same value
differently and failed with an internal error every time you pressed it. Every
reader of the TLD field now reads it the same way — spaces around it are ignored and
capitals lowercased, so `Es ` is provisioned as `es`; any other character (a tab, a
non-breaking space pasted with the value, an accented letter) makes it an invalid TLD
everywhere. An invalid TLD is refused with a clear message instead of an
internal error. The same reading now holds where the TLD is compared inside the
database: the dependency report no longer calls such a hierarchy "not active", and
activating it from an installation package finds the existing record instead of
creating a second one.
