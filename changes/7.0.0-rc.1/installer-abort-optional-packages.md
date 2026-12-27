---
title: The production installer's undo names the OCR packages it added on the RHEL family.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
`--abort` lists the packages the install added and leaves on the host. On Rocky, Alma and RHEL that list left out `ocrmypdf` and its Tesseract language packs.
