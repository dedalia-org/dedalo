---
title: Publication host install: the source checkout's git status no longer runs with root's terminal.
type: security
audience: admin
date: 2026-12-11
---
`install.sh` prints the source checkout's git commit and its number of uncommitted changes.
It runs git as the checkout's owner, which is correct, but that child process still shared
root's terminal. A checkout configured to run a program from git (an fsmonitor hook, a
filter) could type into root's terminal or read from it. Git now runs in its own session
with no terminal, no system or user git configuration, no hooks and no fsmonitor. Its
output is shown only when it is a plain commit id and a plain count.
