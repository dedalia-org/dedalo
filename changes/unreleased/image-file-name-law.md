---
title: An image file name can no longer take over another image's files.
type: fixed
audience: user
date: 2026-12-11
---
A file name set through `image_id` is now refused when it is the standard name of another component on the same record: the two images would have shared their files, so uploading or deleting one changed the other. Changing the folder value named by `additional_path` is now refused while files exist in the current folder, as renaming already was: the files stayed in the old folder and the record lost them. Delete the media first, then change the value. A media file name with a language suffix longer than 12 characters is no longer taken as a record's file by the record counter check.
