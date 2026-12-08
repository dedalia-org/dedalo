---
title: First use waits for the API push and shows its result, instead of asking you to reload
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-10-03-publication-hosts-widget
---
The first push of the Publication APIs to a publication host takes minutes: the work system
installs and packs the API's dependencies, and the host unpacks some 40 000 files before it
tries the release. The panel answered *still running after 60 s … reload this panel* and left
the operator reloading by hand, while **First use** went on to probe a host the release had not
reached yet. The panel now waits by itself: it shows how long the push has been running, then
each API's recorded result for the host, in place, and only then runs the next step. The same
holds for **Push API releases** in the Publication APIs block.
