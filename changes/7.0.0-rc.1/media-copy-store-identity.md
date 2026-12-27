---
title: Media copy no longer withdraws every record's media when the work server's media volume is not mounted.
type: fixed
audience: admin
date: 2026-12-17
---
When the media volume of the work server was not mounted, publishing any record created a new marker store on the empty mount point. The next media copy round took that nearly empty store as real and withdrew the media of every other published record from every publication host. Each marker store now has an identity, and the copy round refuses a store that is not the one it was publishing from. Once the volume is mounted again, the copy carries on. A store replaced on purpose is accepted after **Rebuild media index** finishes without errors. See [Copy mode troubleshooting](./install/publication_host_troubleshooting.md#copy-mode).
