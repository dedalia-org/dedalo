---
title: The two clean-ups of images in rich text no longer stop at one text, nor break a link to an image.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
In **Maintenance → Reconcile status**, one text that could not be saved ended the *Apply* of `rich_text_images` and of `web_image_exposure`: the records after it were never done, no list was shown and a public copy of the image stayed behind. That text is now listed as *failed*, or as *held* when its section no longer has the field, its copy is removed and the run goes on. `web_image_exposure` also deleted the old name of an image that a text only linked to, so the link stopped working. Any link to the image now counts as use, and both names are kept.
