---
title: The SELinux module's file is written only after the module loaded.
type: fixed
audience: admin
date: 2026-12-17
---
On the RHEL family the installer keeps a file of the `dedalo_engine` policy module it loaded (`/var/lib/dedalo-install/selinux/dedalo_engine.cil`), and `--refresh-units` reads it to decide whether the module is current. The file was written **before** `semodule -i` ran: a load that failed, or a run killed while the policy was rebuilt, left the file naming a module that was never loaded, and every later refresh skipped it as current. On Apache the backend's port label then failed on a type the loaded module lacked.

The render is now loaded from `/var/lib/dedalo-install/selinux/staged/` and the file is written once the load succeeded. A failed or interrupted load keeps the earlier file, so the next `--resume` or `--refresh-units` loads again. A host where such a failure already happened still has a file that claims the new module: load it once by hand (`sudo semodule -X 400 -i /var/lib/dedalo-install/selinux/dedalo_engine.cil`) and run `--refresh-units` again.
