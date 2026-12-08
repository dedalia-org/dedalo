---
title: The start-up check of a production instance's writable folders now covers every folder Dédalo writes, including the media job folder and the published files folder.
type: fixed
audience: admin
date: 2026-11-30
---
A production instance may write only to the folders its service unit opens. At every start, Dédalo checks the folders it is configured to write against that list and refuses to start, naming the folder and the fix, when one lies outside it. The check used its own short list and missed several settings, among them `DEDALO_MEDIA_PROCESSES_DIR`, `DEDALO_TS_STATE_PATH`, `DEDALO_BACKUP_PATH` and `DEDALO_DIFFUSION_FILES_ROOT`. One of these pointed elsewhere passed the start and then failed with a read-only error at its first media job or publication. The check now reads the same list of folders that the code update uses, so a folder outside the unit's roots stops the start instead.
