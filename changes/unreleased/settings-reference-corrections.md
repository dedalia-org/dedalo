---
title: The settings reference says what several keys really do.
type: fixed
audience: admin
date: 2026-12-24
---
Corrected in the [settings reference](./administration/configuration/config.md) and in the sample configuration:

- `DEDALO_MEDIA_ACCESS_MODE` and `DEDALO_MEDIA_PUBLIC_QUALITIES`: on **Apache too**, a change protects or opens nothing until root's copy of the rules is [refreshed](./install/production.md#changing-the-media-access-mode). If you changed either on Apache and did not refresh the copy, do it now.
- `DEDALO_AR_EXCLUDE_COMPONENTS` hides a component from the permissions tree; it does not block access. Revoke the grants first.
- `MEDIA_PATH`: on a production installation, mount another volume at a media type directory; do not link it, because the service cannot write behind the link. Media kept in the old `<install dir>/media` place is moved in two steps: move the directory **and** set the key. The code update and the start-up warning now say so too.
- `DEDALO_MAGICK_PATH` is the program (`/usr/bin/magick`), not its directory.
- `DEDALO_LOCK_COMPONENTS` is on by default, and `DEDALO_NOTIFICATIONS` has no effect.
- `DEDALO_SESSION_CACHE_EXPIRE` is only shown. Abandoned uploads are collected after 24 hours and finished ones are kept.
- `DEDALO_MEDIA_PROCESSES_DIR`: a restart interrupts the running media jobs; they do not continue.
- `DEDALO_HTML_FILES_FOLDER` is reserved; the images of rich text are in `DEDALO_IMAGE_WEB_FOLDER`.
- `DEDALO_RAG_EMBEDDING_EGRESS` and `DEDALO_RAG_LLM_EGRESS`: a value other than `address` or `external` stops the server at start. An empty line no longer does.
