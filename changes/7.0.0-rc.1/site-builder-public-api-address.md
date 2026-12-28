---
title: "Site builder: the server's declaration must state the public address of the Publication API."
type: changed
audience: admin
date: 2026-12-23
breaking: true
---
A generated site reads its data from the visitor's browser, but its pages were written with the address the server itself uses, usually `http://127.0.0.1:…`. Such a site shows no data to anybody and publishes an internal address. The declaration has a new field, `publication_api.public_url`: the address written into the sites. `publication_api.url` is still the one the server calls.

**What to do:** add `publication_api.public_url` to each `instance.json` and run `provision apply`. If production is served over https, the address must be https. Without the field, `url` is used only if visitors can reach it; if not, `check`, `apply` and `remove` refuse and name the field, and no new site can be created. The sites you already have go on working as they are; if one carries the internal address, correct it in its source, build it and publish it again. If your API asks for a key, a proxy at the public address has to add it: the key never goes to the browser. See [Site builder](./administration/site_builder.md).
