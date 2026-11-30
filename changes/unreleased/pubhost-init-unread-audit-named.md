---
title: A publication host's guided install names an audit trail it cannot read instead of saying "not paired yet"
type: fixed
audience: admin
date: 2026-11-30
---
After writing a sealed pairing package, the guided install reads the agent's audit trail to
tell whether a work system has used it. When that file existed but could not be read (for
example, larger than the install reads), the install said no work system had used the package
and that the host was not paired yet. It now names the file it could not read, and its last
screen says the pairing is not known
([troubleshooting](./install/publication_host_troubleshooting.md#init-pair-package)).
The install reads the trail from its end, so a large trail no longer stops it from seeing
recent use; when the newest part it reads cannot answer, it says so.
