---
title: On SELinux, an instance that stops sharing a media folder keeps the label its sibling needs.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
Two instances of one publication host may publish the same media folder. When one of them withdrew its consent to label it, `provision apply` removed the label rule although the other still served media through it, and its media stopped being readable at the next relabel. The rule now stays as long as one of them needs it.
