---
title: "The unit re-render command offered after an update names the right instance."
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-10-30-update-run
---
After updating a production instance installed before the writable-roots release, the update
offered a root command to re-render its systemd units, but named the instance after its install
folder (`ded_<i>` for the installer's default `/home/ded_<i>`), so the command refused with no
install record and the units were never upgraded. The instance is now the one the server runs
as (its `dedalo-ts@<i>` unit), or, when that cannot be read, the one the host registry
(`/var/lib/dedalo-install/instances/`) records for that install folder. When neither tells, the
check shows the command with `<i>` and says to put the instance's name there.
