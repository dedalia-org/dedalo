---
title: Time Machine restores refuse a field that does not belong to the record's section.
type: fixed
audience: admin
date: 2026-11-28
wc: WC-2026-11-28-save-section-membership
---
Restoring a value from the Time Machine, or reverting a bulk process, could write back a field
of ANOTHER section that an old record still carried as hidden data, and add a new history entry
for it. Such a restore is now refused, naming the field and the section, and nothing is written;
in a bulk revert that record is listed as failed and left untouched. A revert that removes such a
hidden field, or only part of it (one language), is still applied, and restoring or undeleting a whole record puts it back as it was.
