---
title: Text typed on a number field, or a link condition a search cannot read, is refused with the reason instead of returning other records.
type: fixed
audience: user
date: 2026-12-23
---
Text that is no number on a number field was searched as `0`, so the answer was the records holding zero. An unreadable link condition in an old saved search was left out, so the whole section was listed as if it were filtered. Both are now refused with a message that says what to correct. The quick search of a relation field still sends one text to every field of its target: there a number field matches nothing and the other fields answer.
