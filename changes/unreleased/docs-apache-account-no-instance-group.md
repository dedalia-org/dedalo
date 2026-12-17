---
title: The install guides no longer add the host's Apache account to an instance's group.
type: fixed
audience: admin
date: 2026-12-17
---
On Apache every instance runs its own web backend, `dedalo-web@<i>`, as its own account, and the host's Apache account (`www-data`, `apache`) is in no instance's group. Several pages still told an operator to add it — the v6 migration guide's Phase E (`usermod -aG <group> www-data`) and a troubleshooting fix among them — which gave that shared account, and every other site running as it, direct read access to the instance's media and client and a direct path to its engine socket.

The pages now say which account joins the group on each web server: nginx's user on nginx, the instance's backend account on Apache. A host that followed the old instruction removes the membership with `sudo gpasswd -d www-data <group>` and restarts Apache ([Migrating from v6](./install/migrating_from_v6.md#82-give-the-adopted-user-its-own-group)).
