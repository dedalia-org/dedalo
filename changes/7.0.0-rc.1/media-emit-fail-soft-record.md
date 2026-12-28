---
title: A record whose media folder value is invalid no longer makes its section's list and edit views fail; the value can be corrected from the record.
type: fixed
audience: user
date: 2026-12-17
---
When an audiovisual or 3D component takes its folder from another field of the record
(`additional_path`) and that field held a value the media paths refuse (for example `box#1`),
every list page containing the record and its edit view failed for every user. The media is
now shown from its stored file list, without a poster image, the error is written to the
server log, and the field can be corrected in the edit view.
