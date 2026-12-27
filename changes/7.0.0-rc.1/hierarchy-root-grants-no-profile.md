---
title: A hierarchy set up by root no longer gives the shared User profile write access.
type: security
audience: admin
date: 2026-12-24
wc: WC-2026-11-10-hierarchy-rebuild-ownership
---
When root or the installer set up a hierarchy, every user with the same profile as root (in a new installation, the *User* profile) could edit its terms and models. Now root's setup changes no profile, and the result says so: give access in **Profiles**. Access already granted stays as it is, because Dédalo cannot tell it from access an administrator gave on purpose. **Maintenance → Install hierarchies** now lists the hierarchies that the profile of root can edit and how many users have that profile: open the profile in **Profiles** and remove what those users should not have. If any other user sets up a hierarchy and their own access cannot be saved, the installation result now says so. See [the hierarchy sections](./core/ontology/hierarchy.md).
