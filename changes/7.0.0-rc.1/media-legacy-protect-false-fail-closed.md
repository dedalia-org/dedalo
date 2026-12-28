---
title: The old `DEDALO_PROTECT_MEDIA_FILES=false` no longer opens the media files to everyone; only `DEDALO_MEDIA_ACCESS_MODE=false` does.
type: security
audience: admin
date: 2026-12-11
breaking: true
---
Every v6 sample configuration shipped `DEDALO_PROTECT_MEDIA_FILES=false`, so an installation that never chose open media still carried the line, and the server read it as "media protection off": unpublished records and master-quality originals readable by anyone who guessed a URL. That value is now ignored, and the server uses the protected default (`publication`: logged-in users see everything, anonymous visitors only published records in the public quality folders). `DEDALO_PROTECT_MEDIA_FILES=true` still means `private`. The v6 configuration migrator now writes a v6 `true` as `DEDALO_MEDIA_ACCESS_MODE=private`, does not carry a `false`, and prints a warning that says so. **Action:** if this installation really must serve its whole media tree to anyone, set `DEDALO_MEDIA_ACCESS_MODE=false` in `private/.env` and regenerate the web server rules. See [Media access protection](./administration/configuration/media_protection.md).
