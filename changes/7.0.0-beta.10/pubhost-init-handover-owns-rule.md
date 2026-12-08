---
title: Publication-host init removes the installer's fapolicyd rule when it is stopped or refuses to start
type: fixed
audience: admin
date: 2026-12-01
---
On a host with fapolicyd, `install.sh` allows its staged Bun with a temporary rule and hands it
to `provision init`. Two cases could leave that rule in place without saying so:

- init exited early because of a bad flag or a start check.
- init was stopped by a terminal hang-up (a dropped ssh session), by `kill`, or by Ctrl-C outside
  a question.

init now takes the rule over only once it has passed its start checks. Until then, `install.sh`
removes the rule itself. Once init has taken it over, a SIGTERM, a SIGHUP or a Ctrl-C outside a
question removes the rule before init ends with that signal. That includes a signal at the
question about removing the kit, or while the last screen prints, after the install converged. When init keeps the rule on purpose
because another run holds the instance, it says so in the stage (`init_rule_kept`).
