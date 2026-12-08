---
title: Running the publication host's guided install again works under fapolicyd
type: fixed
audience: admin
date: 2026-11-30
---
On a host with fapolicyd, the instance's rule file is all that lets the installed Bun open a
file fapolicyd types as a language. It named the agent's code and the releases of API v2 only.
Running `install.sh <instance>` again, with the installed Bun, then stopped with *Operation
not permitted* while reading the API v1 configuration sample the install keeps for re-runs. The rule file now
names every directory of Dédalo's that this Bun reads: the agent's code, the instance's state
and configuration, the guided install's own state, and the state the instances share.

Two more changes for the same hosts:

- With API v1 served, the rule file also names `publication_api/v1/shared/`, where the
  instance's configuration of that API lives. Where fapolicyd checks the services too
  (`allow_filesystem_mark = 1`), the service that runs API v1 was denied that file.
- When fapolicyd denies the installed Bun on a re-run, `install.sh` no longer only reports it.
  If the instance's rule file is there and was never loaded, it restarts fapolicyd and goes
  on. If the file is not there, it tells you to run it with the kit.

The page now also says exactly what the lines for every program give: an interpreter that
opens a script in those directories runs it, and no program file there can be executed
([fapolicyd](./install/publication_host_rhel.md#hardened-hosts-noexec-and-fapolicyd)).
