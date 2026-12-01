---
title: Stopping the publication host installer at its first question now says how to run it again
type: fixed
audience: admin
date: 2026-12-01
---
`install.sh` asks you to confirm the code (or the kit) before it runs anything. Answering `n` now
also prints the exact command that runs the installer again. Pressing Ctrl-C at that question used to
end the installer silently and leave a copy of the whole source in its working directory. It now
removes what that run made, says that nothing was run, prints the same command, and ends with
status 130. A TERM (a service stop) or a dropped session at the question does the same, ending with
status 143 or 129. A Ctrl-C, TERM or dropped session arriving the moment the question appeared
could also be lost, most often on a busy server, and the question kept waiting for an answer; it
now always ends the run. So does a TERM or HUP sent to the installer's own process alone (for
example `kill <pid>` from a second terminal), which before was honoured only after a line was
typed.
