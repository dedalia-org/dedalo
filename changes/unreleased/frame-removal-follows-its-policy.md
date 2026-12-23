---
title: Removing a link applies the rules of its qualifier frames.
type: fixed
audience: user
date: 2026-12-23
wc: WC-2026-10-01-delete-locator-write-door, WC-2026-12-06-record-scope-primitive
---
Removing one qualifier frame through the API now empties its target record when the ontology asks for it (`delete_policy: "delete_target"`), as the application already did. Links stored without a type keep their number and their frames when the field is saved again. A user who cannot read a field can no longer change or remove its frames.
