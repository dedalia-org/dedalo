---
title: provision init no longer offers a skip that refuses the run, and an FPM configuration that fails its own test is a step with its fix, not a crash.
type: fixed
audience: admin
date: 2026-11-28
---
Two required items offered `skip`: writing the declaration (with `--draft`) and the hand edit of
`provision apply`. Answering `skip` refused the whole run. They now offer only what works: do it,
or do it by hand. To keep the declaration already on the host, run `provision init` again without
`--draft`. A gate now refuses any required item that offers a skip.

When the configuration test of the v1 API's FPM service failed, init stopped with
*FAILED: init observe*. This happened, for example, when an earlier run had left this instance's
v1 pool and its directory was then removed. Init now shows the new item `host.fpm_config_test`. It
names the FPM errors, says whether the broken pool belongs to this instance, and gives the
commands to fix it: `install -d …` for each missing directory, then the FPM binary's `-t` test.
