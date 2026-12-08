---
title: A translatable image that names its files by image_id is now refused as a configuration error.
type: changed
audience: admin
date: 2026-12-07
wc: WC-2026-12-07-image-id-translatable-refused
---
The `image_id` property makes an image's files take their name from another field of the record.
A file name is one per record, never per language, so on a translatable image every language
would share it and an upload in one language would replace another's. Such a component is now a
configuration error: uploads, the media tools and the edit view refuse it with an error before
anything is written, and the maintenance area's **check config** panel lists it. Make the
component non-translatable or remove `image_id`. The shipped ontology has no such component.
