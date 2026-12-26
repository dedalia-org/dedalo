---
title: Five more settings that did nothing useful are retired.
type: removed
audience: admin
date: 2026-12-24
wc: WC-2026-12-24-retired-config-wire-fields
---
The server ignores these keys, and says so at start when `../private/.env` still sets one. It never refuses to start because of them. Remove the lines when you can:

- `DEDALO_DATA_NOLAN` (and its early name `DATA_NOLAN`): data without language is always stored under the code `lg-nolan`. Another value reached only the browser and the semantic index, which then disagreed with the stored data.
- `DEDALO_AI_MODEL_ALLOW_HUB`: the browser always reads the speech models from the store of your installation. With `true` the transcription in the browser failed, also with installed models.
- `DEDALO_RAG_CHUNK_STRATEGY` and `DEDALO_RAG_SEMANTIC_BREAKPOINT_THRESHOLD`: a text was always cut by its own structure, never by meaning, whatever they said.
- `DEDALO_FILE_BIN_PATH`: Dédalo never ran that program.

The configuration migration from v6 no longer carries them.
