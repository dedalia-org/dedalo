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
reader of the TLD field now trims and lowercases it the same way, so `Es ` is
provisioned as `es`. An invalid TLD is refused with a clear message instead of an
internal error.
