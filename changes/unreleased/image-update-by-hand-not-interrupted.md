---
title: The Docker image updater no longer takes an update started by hand for an interrupted one.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
With the updater timer installed, running `./deploy/dedalo-image-update.sh` by hand made the timer record a false *refused / locked* result, which the update panel kept showing. The timer now waits while an update started by hand is running. An update to the **same** version that stops before the new image is in service also puts the version tag back on the image that is running, so the next `ddc up -d` does not start an image that nobody checked. See [Docker](./install/docker.md).
