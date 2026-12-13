---
title: A field that fails during publication no longer blanks the published value.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-diffusion-field-failure-holds-record
---
When one field of a record could not be resolved during a publication run (a database timeout, a broken publication definition), the record was still published with that field empty, overwriting the value on the public site. The record is now held back instead: nothing is written or removed for it, the previous publication stays, and the run report names the field and says the record was skipped. The next run retries it.
