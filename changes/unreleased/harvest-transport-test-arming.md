---
title: The harvesting door refuses a scripted connection unless a test run arms it.
type: security
audience: developer
date: 2026-12-06
---
Every request Dédalo sends to another site for a tool or a map tile goes through the harvesting
door, which connects only to the address it has just checked. Tests replace that connection with
a scripted site. The door now accepts such a replacement only inside a test's own scope and
while the new test seam `DEDALO_TEST_HARVEST_TRANSPORT` is `true` (read from the process
environment only; the test suite sets it for every run). Without both, a request carrying a
replacement is refused with an error before anything is sent, so no code path in a running
installation can make the door connect somewhere it did not check.
The door also refuses deps that are not a plain object (a field on a prototype, a hidden field),
which it would otherwise have dropped without a word.
