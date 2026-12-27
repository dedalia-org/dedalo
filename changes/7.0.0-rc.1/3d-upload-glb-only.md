---
title: A 3D field now accepts only `.glb` files by default, because no other 3D format can be shown or published.
type: changed
audience: user
date: 2026-12-11
breaking: false
---
The default list of accepted 3D formats also offered `obj`, `fbx`, `dae`, `gltf` and `zip`. Dédalo has no 3D converter, so such a file was stored as the record's viewable model without being converted: the viewer could not open it and a published record served a broken file. Convert a model to `.glb` before uploading it. An administrator who set `DEDALO_3D_EXTENSIONS_SUPPORTED` keeps that setting, but a file of a type added there is now only stored as an original: the record keeps showing and publishing the `.glb` it already had (or no model), its preview is kept, and the upload says so. See [the configuration reference](./administration/configuration/config.md).
