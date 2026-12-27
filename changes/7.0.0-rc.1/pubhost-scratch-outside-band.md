---
title: Publication host: an old v2 scratch copy no longer blocks every API v2 push.
type: fixed
audience: admin
date: 2026-12-11
---
Each API v2 release is tested in a scratch copy of the v2 service, which now runs in one of
the instance's four scratch slots, each on its own unix socket. The agent may start and stop
scratch copies only in those slots. A scratch copy started any other way, for example by an
agent from before this change, could not be stopped, and every API v2 push and rollback was
refused with `scratch_stop_failed`.

The agent now stops only scratch copies in its own slots. It leaves any other copy running,
names it in its journal and in the audit line, and the push goes ahead. `provision apply` now
stops, as root, every scratch copy of the instance outside those slots. To clear one at once,
run `provision apply` for the instance.
