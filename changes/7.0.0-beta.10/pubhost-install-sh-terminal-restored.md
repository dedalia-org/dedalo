---
title: install.sh of the publication host puts the terminal back when it is interrupted
type: fixed
audience: admin
date: 2026-11-30
---
Before it asks a question, `install.sh` discards what was pasted ahead of it, and for a moment
the terminal reads without waiting for a line. Pressing Ctrl-C in that moment left the root
shell's terminal in that mode. The terminal's settings are now put back however the script
ends. Run without a terminal, the script also no longer prints a stray line about `/dev/tty`.
