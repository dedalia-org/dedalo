---
title: "Updates on a Docker install no longer end as failed after their work landed."
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-10-30-update-run
---
On a Docker install, every update run (an ontology-only update included) ended as failed at
its final check, although the update itself had been applied: the check that compares the
host's systemd unit templates looked for template files the container image does not ship.
A container is not a systemd instance, so that check now reports "no unit templates to
compare" and the run is verified normally. A systemd installation whose code tree is missing
its unit templates is still reported as a failed check.
