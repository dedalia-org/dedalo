---
title: A link shows, finds and sets records of any project.
type: changed
audience: user
date: 2026-12-30
wc: WC-2026-12-30-link-targets-not-project-scoped
---
A user limited to some projects saw *(restricted)* in a portal when a value came from a record of another project. The portal search and the option lists left those records out, so they could not be chosen.

Now whoever can use a portal, a select, a radio button or a check box sees its values and can search and set any of them. The same holds when you search a section by the fields a portal shows, and when you export those fields.

Projects still decide which records you can open and edit: the pencil does not appear on a linked record you cannot open. The section list opened by a portal's link button also keeps to your projects; use the portal search to find the rest.

**For administrators:** the list of allowed records of a user ([component_filter_records](./core/components/component_filter_records.md)) is now a firm limit. A record it leaves out is never shown, found or set through a link, also when the user is an administrator. A stored link to such a record is kept.
