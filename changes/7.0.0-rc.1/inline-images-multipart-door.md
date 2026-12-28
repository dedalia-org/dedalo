---
title: Large photographs for object identification and the assistant go through the upload, not inside the request.
type: changed
audience: developer
date: 2026-12-12
breaking: true
wc: WC-2026-12-12-inline-images-multipart-door
---
A request to the API is capped at 8 MiB, and its text at 4 MiB, yet object identification by photograph (`identify_by_image`) and the assistant accepted pictures inside the request well past that: a photograph of a few megabytes failed with a generic "request too large" that did not say what to do. Pictures sent inside the request are now limited to 3,000,000 base64 characters (about 2.2 MB); a larger one is refused with `request.inline_file_too_large`, which names the way to send it. Upload the picture first through the multipart upload (a `multipart/form-data` POST to the API path, as the client's file uploads do), then send the `{key_dir, tmp_name}` it answers: `options.image_ref` for `identify_by_image` (up to 8 MB), or an entry of `options.images` for the assistant (up to 5 MiB each, 15 MiB per message). Upload into the `identify` or `assistant` staging folder: the uploaded picture is a query — usable for an hour, then refused and deleted at the next clean-up, so it never counts against your upload space. The assistant's own attach button already does this. The "request too large" error now also names the upload.
