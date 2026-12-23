---
title: An interrupted `--abort` can be run again.
type: fixed
audience: admin
date: 2026-12-23
---
If the machine stopped at the end of an `--abort`, the installer could then neither resume, abort nor start again. The record is now removed in an order that every command accepts.
