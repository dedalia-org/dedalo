---
title: The guided publication host install no longer stops because of another site’s web server file.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
One virtual host file inside a folder another account can write to, or one that cannot be read, stopped `init` before it reported anything, even when it belonged to a different site. `init` now reads such files only to find yours. Your own file in such a folder is reported, with the lines to add by hand, and never edited.
