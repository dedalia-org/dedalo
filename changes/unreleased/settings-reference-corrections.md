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
- `DEDALO_LOCK_COMPONENTS` is on by default.
- `DEDALO_MEDIA_PROCESSES_DIR`: a restart interrupts the running media jobs; they do not continue.
- `DEDALO_HTML_FILES_FOLDER` is reserved; the images of rich text are in `DEDALO_IMAGE_WEB_FOLDER`.
- `DEDALO_RAG_EMBEDDING_EGRESS` and `DEDALO_RAG_LLM_EGRESS`: a value other than `address` or `external` stops the server at start. An empty line no longer does.
- `DEDALO_RAG_MULTIMODAL_PROVIDER` and `DEDALO_RAG_IMAGE_EGRESS_POLICY`: the address of the service decides whether photographs would leave your premises, not its name. A DNS name counts as external, and the never-egress list covers photographs too.
- `DEDALO_RAG_ENABLED`: text is opted in with embed groups in the section map, not on each component.
- `DEDALO_DATA_LANG_SELECTOR=false` only hides the selector. To keep the data language equal to the interface language, set `DEDALO_DATA_LANG_SYNC=true` too.
- `DEDALO_ONTOLOGY_RECOVERY_PATH`: no update writes the recovery file. Build it from Maintenance before every update.
- `DEDALO_JOB_DEADLINE_MAINTENANCE_S` does not stop a data version update, a database backup or a *move* transform.
- `DB_POOL_MAX`: with semantic search on, count up to 4 more connections for each process that uses its index.
- `DEDALO_ENTITY_ID` is the record id of your institution in the Entities section; the RDF publication needs it.
- The eight settings of the model that answers questions (`DEDALO_RAG_LLM_ENDPOINT`, `_MODEL`, `_API_KEY`, `_TEMPERATURE`, `_TIMEOUT`, `_MAX_OUTPUT_TOKENS`, `_SYSTEM_PROMPT` and `DEDALO_RAG_CONTEXT_TOKEN_BUDGET`) are now in the reference. A number there that is not a plain number reads as its default, with a line in the log.
- `DEDALO_IMAGE_EXTENSIONS_SUPPORTED`: keep `raw` in the list if you have `.raw` originals. It finds them; it does not let you upload one.
- `DEDALO_GEOIP_DB_URL` must serve the MMDB edition of a country or city database as a plain `.gz` file. Any other file is refused, and the database in use stays.
- `DEDALO_DIFFUSION_LEDGER_RETENTION_DAYS`: the newest `published` row is never removed.
- `DEDALO_USER_STATS_SCHEDULER_ENABLED`: the statistics job runs at 03:00 of `DEDALO_TIMEZONE`, but a day is a day of the database server's clock.
