---
title: A second production install on an SELinux host set up by an earlier release no longer stops at the SELinux step.
type: fixed
audience: admin
date: 2026-12-17
---
On the RHEL family every instance on a host shares one SELinux policy module, `dedalo_engine`. The installer accepted that module only when its file was byte-equal to the release's own. This release adds a rule to it (the port of each Apache instance's web backend), so installing a second instance on a host that an earlier release had set up stopped at the SELinux step with "an SELinux module named dedalo_engine is loaded that this installer did not write", although that installer had written it. On nginx hosts nothing ever replaced the module, so every later install on such a host was blocked.

The installer now keeps a ledger of every module it ever shipped (`deploy/selinux/shipped_digests.json`), as it does for the unit templates. An earlier release's module is upgraded in place, and the module only ever gains rules, so every instance keeps what it had. `--refresh-units` upgrades it too, on nginx and Apache hosts alike. A module the installer did not write is still refused, and the refusal now says whether no file of it exists or its file is no release's ([Production install](./install/production.md)).
