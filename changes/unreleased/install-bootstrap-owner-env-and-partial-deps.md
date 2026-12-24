---
title: install.sh gives the checkout owner's dependency install none of root's environment, and completes a half-filled node_modules.
type: fixed
audience: admin
date: 2026-12-20
breaking: false
---
Run with `sudo` in a checkout that is not root's, `install.sh` installs the installer's
dependencies as the checkout's owner. That install inherited root's whole environment,
including any secret exported in the shell it was started from. It now runs under
`env -i` and receives a fixed `PATH`, the owner's own `HOME`, the locale, the colour
switches, the proxy variables and a CA bundle, and nothing else.
The values, a proxy's password among them, are never on a command line that other accounts
of the host can read.

A `node_modules` left half-filled by an interrupted install was taken as complete, and the
installer then failed on a missing module. The bootstrap now runs the frozen dependency
install every time: Bun finishes a half-filled `node_modules` and leaves a whole one as it
is. An empty
`--offline-bun` (its variable unset) is refused instead of being replaced by a download.
