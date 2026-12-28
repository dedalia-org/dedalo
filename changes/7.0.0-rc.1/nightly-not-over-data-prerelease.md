---
title: A prerelease that has changed the data is no longer offered the developer build of the same version.
type: fixed
audience: admin
date: 2026-12-24
wc: WC-2026-12-23-nightly-owes-its-release-steps
---
A developer build carries no data change of the release it names. An installation on the first beta of a release that changes the data was still offered that release's developer build. Taking it left the installation out of service: the database was newer than the code. The build is no longer offered, and the update refuses it before the backup. Wait for the next beta, or for the release.
