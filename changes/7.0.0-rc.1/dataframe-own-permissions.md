---
title: A data frame follows only its own permissions, whatever its main field allows.
type: changed
audience: admin
date: 2026-12-26
breaking: true
wc: WC-2026-12-26-dataframe-own-permissions
---
The main field and its data frame are two components, each with its own permissions. With read-only access to the main field and read and write access to the data frame, the frame button was shown without any action. It now opens, creates and removes frames as the permissions of the data frame say. A data frame with no access is now hidden, also in lists and exports; before, it was shown as read-only when the user could read the main field.

Review your profiles before you update. A data frame whose permission was never set counts as no access, so give read access to the frames people must keep seeing. Look also for the profiles that give write access to a data frame whose main field is read-only: those users can now edit it. The label of an IRI has no permissions of its own and still follows its field.
