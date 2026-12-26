---
title: A Docker image update now registers the new release's tools and brings its search stores and media rules up to date.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-10-09-update-code-image-channel
---
On Docker, an update replaced the image and stopped there. New tools did not appear, and the labels of existing ones stayed those of the previous release, until someone registered the tools by hand. A search store built by an older rule had no way to be rebuilt. The update script now does this work once the new version is healthy, as an update of any other installation already did, and restarts the engine after it. If this step fails, the new version stays in service, the update panel says what is missing, and `./deploy/dedalo-image-update.sh --ancillary` runs it again. After the first update to this release, run that command once if the update was made with the script of an earlier release. See [Upgrading](./install/docker.md#upgrading).
