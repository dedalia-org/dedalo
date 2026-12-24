---
title: A hierarchy set up by root no longer gives the shared User profile write access.
type: security
audience: admin
date: 2026-12-24
wc: WC-2026-11-10-hierarchy-rebuild-ownership
---
When root or the installer set up a hierarchy, every user with the same profile as root (in a new installation, the *User* profile) could edit its terms and models. Now root's setup changes no profile, and the result says so: give access in **Profiles**. Access already granted stays as it is: check the *User* profile on existing installations. If any other user sets up a hierarchy and their own access cannot be saved, the installation result now says so. See [the hierarchy sections](./core/ontology/hierarchy.md).
