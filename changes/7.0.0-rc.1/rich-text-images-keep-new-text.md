---
title: Applying the rich-text image repairs no longer overwrites a text saved at the same moment.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc:
---
`rich_text_images` and `web_image_exposure` (*Maintenance → Reconcile status*) read a text, copied its images and
then saved the text they had read. A text somebody saved in between was replaced by the old one. The images are
now changed in the text as it is at the moment of saving. See
[the update guide](./install/upgrading.md#one-time-data-update--images-inserted-into-rich-text).
