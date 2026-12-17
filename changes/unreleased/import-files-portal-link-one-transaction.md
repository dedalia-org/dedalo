---
title: A media import whose form value is refused no longer leaves a half-made record behind.
type: fixed
audience: admin
date: 2026-12-17
---
When files were imported into a portal (the "Add images" button, a field's own import, or a file processor such as the coin crop) and a value of the import form was refused — a text typed into a number field, for example — the new image record, the link to it and the values saved before the refused one stayed in the database, although the file was reported as failed; importing it again added a second record. The new record, its link and every form value are now saved together: a refused value leaves none of them, and the file can simply be imported again. An import without a portal checks every form value before saving the first one. One case is not covered yet: when the import also creates the record the image is attached to (for example the list's "Add images" button), that new record still stays when a value is refused.
