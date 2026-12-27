---
title: An Apache install no longer stops because the media rules cannot be read
type: fixed
audience: admin
date: 2026-12-27
---
The copy of the media rules that root makes for the web server was readable by root only. Each Apache instance runs its own backend under its own account, which could not read it, so a production install on Apache stopped at the site step. The copy is now readable whatever root's file mask is. An instance that has the unreadable copy gets a good one with `--refresh-units`, or with `--resume` when the install stopped there.
