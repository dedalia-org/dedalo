---
title: A record is found by its own title when a word of it starts with a sign and holds stars.
type: fixed
audience: user
date: 2026-12-29
---
Searching for a title such as `Cota =*A*B* final` did not find the record that has it: the stars around the word were read as a wildcard, and one star of the text was dropped. Now the word is searched as it is written, except for the stars at its end.
