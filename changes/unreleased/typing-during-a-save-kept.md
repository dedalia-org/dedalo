---
title: What is typed while the same field is being saved is no longer lost.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
On a slow connection an editor could save a text and go on typing. When the first save was answered, the later text was treated as saved too: the Save button did nothing, no warning appeared on leaving, and the text was gone. The field now keeps what the save did not carry, saves it next and warns until it is stored. When a save fails and a later one stores everything, the warning goes away: before, it could stay for good if you had typed in the field in between. A first text whose save was refused is also no longer stored twice when it is saved again. A link that the server refuses for good is also no longer kept: it stayed in the page, counted against the field's limit and was sent again before every later change of the field, which was then refused with it.
