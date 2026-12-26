---
title: A data frame can be edited when its own permissions allow it, even if the main field is read-only.
type: fixed
audience: user
date: 2026-12-26
breaking: false
wc: WC-2026-12-26-dataframe-own-permissions
---
The main field and its data frame are two components, each with its own permissions. With read-only access to the main field and read and write access to the data frame, the frame button was shown without any action. It now opens, creates and removes frames as the permissions of the data frame say. Check the profiles that give write access to a data frame whose main field is read-only: those users can now edit it.
