---
title: Init no longer claims fapolicyd applied the removal of its rule before it did
type: fixed
audience: admin
date: 2026-12-01
---
At its end, `provision init` removes the guided install's own fapolicyd rule and asks fapolicyd to
read its rules again. It used to say that fapolicyd "read its rules again", sometimes up to a third
of a second before the daemon actually applied them. The line now says that fapolicyd was told to
read its rules again and that this is not confirmed, because the daemon applies a reload shortly
afterwards and init does not wait to see it. When the reload itself fails, init still says so and
prints the command to run.
