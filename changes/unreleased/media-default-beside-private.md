---
title: Without `MEDIA_PATH`, the media folder is now looked for beside the private folder, not inside it.
type: changed
audience: admin
date: 2026-12-29
---
The default media folder is `<install folder>/media`, at the same level as `dedalo` and `private`. Before, it was `<install folder>/private/media`: a server migrated from v6 without this setting refused uploads and imports with "Media storage is not configured on this server", although its media folder was beside `private`.

Nothing is moved. A server that has a `private/media` folder goes on using it, and one with `MEDIA_PATH` set sees no change. If a `media` folder also exists beside `private`, the server log names both at start and says which one is used. When `DEDALO_PRIVATE_DIR` puts the private folder in another place, the default stays inside it. An older release does not know the new place: before going back to one, set `MEDIA_PATH`. See [`MEDIA_PATH`](./administration/configuration/config.md#defining-media-base-path).
