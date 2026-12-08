---
title: A failed run of a publication host's guided install says how to take back what it created, and why the web server refused a change
type: fixed
audience: admin
date: 2026-11-30
---
When a run stopped at a failed change, its *to undo what this run changed* list named only an
owner it had changed, or nothing, although the run had created accounts and groups. It now
lists the commands that remove each account and group the run created, newest first. When the
web server's configuration test refused a change to the virtual host, the change was put back
with only an exit code; the test's own error lines are now printed under it, and when the
configuration was already broken in another file, the install says so
([exit codes](./install/publication_host_init.md)).
