---
title: Re-importing a published hierarchy withdraws the terms it removes from the public site.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-hierarchy-reset-unpublish-debt
---
Re-importing an installed hierarchy (Maintenance › Install hierarchies, with the re-import
warning accepted) deletes its current terms and copies the shipped ones back. When the
hierarchy was published, the terms it deleted and did not bring back (terms your editors had
added, or terms the shipped data no longer has) stayed on the public site. Nothing recorded
that they had to be removed, and the advice in the result, to publish the hierarchy again,
cannot remove a term that no longer exists.

Now the re-import removes those terms from the public site, as deleting each one would. Before
anything is deleted, each term is recorded in the publication ledger. A term the public site
does not confirm stays pending and is retried. The result line says how many terms were
withdrawn and how many are pending. If the publication configuration cannot be read, the
re-import is refused and nothing changes. See
[Re-importing an installed hierarchy](./administration/install_new_hierarchies.md#re-importing-an-installed-hierarchy).
