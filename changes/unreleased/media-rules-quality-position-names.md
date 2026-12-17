---
title: Generated media access rules no longer let a folder named like a public quality expose a private one.
type: security
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-12-11-media-served-tree-allowlist
---
In the private and publication modes the web server serves a published record's public quality anonymously. A media folder named like a folder the engine itself writes (the SVG envelope, the audio transcription tier, the subtitles folder or the rich-text image folder) could be used to reach a file that should have stayed private.

The generated `.htaccess` and nginx rules now refuse every such name. The rule template version is now 8, so each installation rewrites its rule files at the next rule sync, with nothing to do by hand. An nginx installation must reload nginx after that rewrite, as with every rule change.
