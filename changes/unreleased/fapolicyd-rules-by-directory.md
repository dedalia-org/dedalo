---
title: RHEL with fapolicyd: the work system installs, publishes and pairs without trusting files one by one
type: fixed
audience: admin
date: 2026-11-30
---
On RHEL 10 with fapolicyd running, the work system's install failed at its first
`bun install` (*Operation not permitted*, then a denied copy for every package) and said the
npm registry could not be reached; the publication host's dependency step and init's pairing
failed the same way. Trusting the work tree file by file overflowed fapolicyd's trust database.
Dédalo now writes one rule file per purpose under `/etc/fapolicyd/rules.d/`
(`42-dedalo-<name>.rules`). It names directories only: the root-owned Bun directory may run and
open the Dédalo trees, and nothing is added to the trust database. The installer's bootstrap
writes `42-dedalo-installer.rules` when run as root. The production install writes
`42-dedalo-instance-<instance>.rules` before its first `bun install`, and `--abort` removes it.
On a one-machine publication host, init's new item `host.fapolicyd_work` prints the file for
the work system's Bun: one file per work account, for every work system that account runs. A
rule is written or printed only for a Bun directory that is root's alone (owned by root, not
writable by group or others, no symbolic link, all the way up to `/`), because the rule lets
every account run any program under it. For a Bun under an account's own directory, init
prints no rule and says to install Bun under `/opt/dedalo/bun/`; the bootstrap run as another
account than root asks to be run as root. A dependency install or a pairing denied by fapolicyd now says so, with
the fix. The publication host's dependency step keeps its package cache next to the release
tree instead of `/tmp`. init no longer recommends `allow_filesystem_mark = 1`: with it,
fapolicyd denies the web server the `.js` files it serves (*403*), so init now warns when it
finds it
([the work system under fapolicyd](./install/publication_host_rhel.md#the-work-system-under-fapolicyd)).
