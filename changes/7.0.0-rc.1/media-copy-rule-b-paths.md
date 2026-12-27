---
title: Copy mode now ships exactly the files the media rules serve, including sections with an initial media path, and never soft-deleted files.
type: fixed
audience: admin
date: 2026-12-17
---
A publication server in copy mode chose its files with its own pattern rather than the one the media rules use. Two consequences: files moved to a `deleted/` folder (by a bulk regeneration with *delete normalized files*, for example) were copied to the publication server while their record stayed published, one more retired copy per run; and the files of a section that declares an initial media path were never copied, so its published media were missing there. The copy now uses the media rules' own pattern, so it holds exactly what the work server's media rules would serve.
