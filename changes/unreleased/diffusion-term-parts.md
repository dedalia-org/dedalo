---
title: A published term keeps all its parts, and a term that is a link publishes the linked name.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-diffusion-term-parts
---
A term made of several fields lost the ones held without language beside a translated one: `04,
Cabeza femenina` was published as `Cabeza femenina`. Two values of one field were joined with a
comma, as if they were two fields; they are now joined with ` | `. A record named by a link to
another one, such as a catalogue entry named by its mint, published no term at all. In a
`parser_locator::parents` step, the new option `untranslated: "first"` publishes only the first
value of a term that has no version in the row's language. Elements with ancestor columns must be
published again.
