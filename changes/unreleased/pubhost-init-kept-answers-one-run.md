---
title: Answers a publication-host init run keeps are dated by the run, not by each answer
type: fixed
audience: admin
date: 2026-12-01
---
The answers a `provision init` run that did not finish keeps for the next run each carried the
moment it was typed, so one failed run read as several: `--abort` said it forgot "the answers kept
from the runs of" five times. Every answer a run keeps now carries that run's one time.
