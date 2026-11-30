---
title: The installer refuses an instance name that is one of its own directory names.
type: fixed
audience: admin
date: 2026-11-30
---
Each instance keeps its run state in `/var/lib/dedalo-install/<instance>`, next to the installer's own folders `acme`, `backup`, `bun`, `instances`, `release` and `selinux`. An instance with one of those names shared that folder. For example, an instance named `acme` set the shared Let's Encrypt challenge folder to private mode on every run. Those six names are now refused.
