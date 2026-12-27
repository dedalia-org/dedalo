---
title: The production installer works with a service account kept in LDAP or sssd.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The System check accepted such an account, then the install stopped after the packages were in, because it looked up file owners in `/etc/passwd` only. It now asks the host's name service too. A directory **group** cannot be given the web server's account on this host, so the System check refuses it and names the flag to use: `--service-group ded_<i>`.
