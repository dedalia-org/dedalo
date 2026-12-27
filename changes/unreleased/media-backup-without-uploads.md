---
title: The media backup leaves the temporary uploads out
type: changed
audience: admin
date: 2026-12-26
---
The nightly media backup copied the folder where uploads are assembled and wait for their import (`DEDALO_UPLOAD_TMP_SUBDIR`, `upload/service_upload/tmp` by default), and kept those files for fourteen nights. It now leaves out that one folder; any other folder is copied, whatever its name, and every run names the one it left out. If the setting points at a folder that also holds other files of Dédalo (`import`, for example), nothing is left out and the run says so. After a restore, a file that was uploaded but never imported must be uploaded again. Older copies are not changed.

The backup scripts of the host must be this release's: `--refresh-units` on a host made by the installer, a new container of the `backup` service on a Docker host.
