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
status 130.
