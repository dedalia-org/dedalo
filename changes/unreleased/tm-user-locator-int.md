---
title: Time Machine "Who" and "Created by" now point to the user as a number, like every other record link.
type: fixed
audience: developer
date: 2026-11-30
wc: WC-2026-11-30-tm-user-locator-int
---
The history list sent the user link of the Who and Created by columns with the record id as text
(`"-1"`) instead of a number, against the rule that record ids are always numbers. Clients that
compared or looked up that id strictly could miss the user. The id is now a number.
