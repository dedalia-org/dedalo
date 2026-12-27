---
title: Rotating a translatable image rotates the retouched master of the language being edited, so a later rebuild no longer undoes the rotation.
type: fixed
audience: user
date: 2026-12-17
---
On an image that has one file per language, the rotation tool took its list of files from the
first language stored, not from the language being edited. A retouched master of the edited
language could be left unrotated while its smaller versions were rotated, and the next rebuild
of those versions brought the old orientation back. The tool now reads the edited language's
own files on disk.
