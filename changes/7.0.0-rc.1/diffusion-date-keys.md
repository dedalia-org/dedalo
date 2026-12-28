---
title: A publication field that asks for the first date of a record publishes only that one.
type: fixed
audience: admin
date: 2026-12-24
breaking: true
wc: WC-2026-12-24-diffusion-date-keys
---
`parser_date::string_date` and `parser_date::unix_timestamp` publish the first stored date unless their `keys` option
names others. On a record with several dates they published all of them, and a field asking for the second date
published nothing. The step `parser_date::select_keys` follows the same rule, but counts only the dates the steps
before it left. **Publish again** the sections whose dates use these parsers and hold more than one date. Records
with one date are not affected. See [publishing a date](./diffusion/parsers.md).
