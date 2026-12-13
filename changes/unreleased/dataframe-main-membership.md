---
title: A dataframe can no longer be saved against a field that does not belong to the record.
type: fixed
audience: developer
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-dataframe-main-membership
---
Every dataframe value is attached to a main field of the record. A save could name any field as that main, even one of another section, and only the special IRI label dataframe was checked. Such a value was stored where no screen could show it or delete it, and its history was filed under the wrong field. The engine now refuses, as an invalid request, a dataframe save whose main is not a field of the record's own section. The exception is a field whose own configuration places the dataframe on this section.
