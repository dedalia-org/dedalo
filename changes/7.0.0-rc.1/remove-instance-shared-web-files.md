---
title: Manual: removing one of several instances no longer leaves the web server unable to start.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The steps for [removing an instance](./install/multi_instance.md#removing-an-instance) now include the files all instances share: the nginx media map, the catch-all site and, on Debian and Ubuntu, `a2dissite`. [Installing by hand](./install/manual_install.md#manual-host_units) now says when a shared systemd unit may be replaced: only once every other instance has the unit settings of the same release.
