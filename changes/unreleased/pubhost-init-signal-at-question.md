---
title: A stop signal at an init question now says how to run init again
type: fixed
audience: admin
date: 2026-12-01
---
When `provision init` was waiting at a question and received a TERM (a `kill` or a service stop) or
a HUP (the terminal or ssh session went away), it ended with status 143 or 129 and printed only the
shell's "Terminated" or "Hangup". It now prints the same stop line a Ctrl-C at a question prints,
naming the signal, and records the stop in the journal. Before an install converges it also prints the
exact command to run init again. It then removes its fapolicyd rule and ends as that signal. The
terminal is put back to normal first and the stop line starts on a new line, instead of following
the question's prompt.
