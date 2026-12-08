---
title: The posterframe image type setting accepts only jpg, jpeg, png or webp; any other value stops the server at start.
type: changed
audience: admin
date: 2026-11-30
breaking: true
wc: WC-2026-11-30-posterframe-extension-server-owned
---
`DEDALO_AV_POSTERFRAME_EXTENSION` names the image type of the audiovisual and 3D posterframes.
It used to accept any word. It now accepts only `jpg`, `jpeg`, `png` or `webp` (in any letter
case): raster pictures a browser shows inert, never a document that can run a script.

If your `../private/.env` sets it to anything else, the server refuses to start and names this
key. Set it to one of the four values, or remove the line to use the default `jpg`. An
installation that never set the key needs no action.
