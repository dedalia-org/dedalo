---
title: An identification profile whose criterion could never be compared is refused.
type: changed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-identify-answers-what-it-compared
---
A criterion with the mode `image_similarity`, which nothing compares yet, or with a mode that does not suit its
component (`same_locator`, the default, on a text field) was accepted and silently ignored. The profile is now
refused with a message naming the criterion: set the mode that compares what the component holds, or the role `ignored`.
