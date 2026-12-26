---
title: A full disk no longer leaves a cut configuration or install record behind.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
When the disk filled up during a write, the installer could replace a complete file (its own run record, a unit template, the web server site) with the first part of the new one, and report success. The previous file is now kept whole and the write fails with the reason.
