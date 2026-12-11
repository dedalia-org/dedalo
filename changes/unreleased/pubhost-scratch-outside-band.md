---
title: Publication host: an old v2 scratch copy no longer blocks every API v2 push.
type: fixed
audience: admin
date: 2026-12-11
---
Each API v2 release is tested in a scratch copy of the v2 service, which now runs on one of
the instance's four ports above its v2 port. The agent may start and stop scratch copies only
on those ports. A scratch copy left on another port, for example by an agent from before this
change or after the v2 port was changed, could not be stopped, and every API v2 push and
rollback was refused with `scratch_stop_failed`.

The agent now stops only scratch copies on its own ports. It leaves any other copy running,
names it in its journal and in the audit line, and the push goes ahead. `provision apply` now
stops, as root, every scratch copy of the instance outside those ports. To clear one at once,
run `provision apply` for the instance.
