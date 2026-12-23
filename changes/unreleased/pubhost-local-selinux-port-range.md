---
title: Another service's SELinux port range no longer stops the publication host's installation or updates.
type: fixed
audience: admin
date: 2026-12-23
---
On RHEL, Rocky or Alma, `provision init`, `check` and `apply` stopped if the administrator had ever
registered a local port range for any other service, for example
`semanage port -a -t http_port_t -p tcp 8000-8100`. Such a rule is now left alone.
