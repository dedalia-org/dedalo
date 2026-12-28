---
title: "Docker: the host's image update command now refuses while the database is not at the code's data version."
type: fixed
audience: admin
date: 2026-12-11
---
Requesting an image update from the panel was already refused while a data update was pending,
while the database was newer than the code, or while the engine could not read its data
version. Running `./deploy/dedalo-image-update.sh --version <next>` on the Docker host only
checked that the version was the next step, so it went ahead in those cases. The command now
asks the running engine the same question before it changes anything, and refuses with the
reason (*data_version_pending*, *data_version_ahead*, *data_version_unreachable* or
*data_version_unknown*). An engine that does not answer counts as *data_version_unknown*.
