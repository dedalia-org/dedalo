---
title: The publication host installer refuses a newline in its command
type: fixed
audience: admin
date: 2026-12-01
---
`install.sh` writes the command it was run with as one line, so that it can print the command
to run again. A newline in an argument, or in the path of the directory it was run from, split
that line in two. `install.sh` now refuses such a command before it does anything, with status 3,
and says which part holds the newline.
