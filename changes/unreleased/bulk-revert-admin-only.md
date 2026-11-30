---
title: Reverting a batch run is now refused on the server for anyone who is not a global administrator.
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-bulk-revert-admin-door
---
The manual has always said *Revert the bulk process* is for administrators, but only the button
was hidden: any user with write permission on one section could call the revert of any run
directly. The server now refuses it unless the caller is a global administrator, before the run
is read. A revert that puts back data a cascade deleted now also checks write permission on each
field it restores. Tool developers can use the new `global_admin` permission kind for actions
that belong to administrators.
