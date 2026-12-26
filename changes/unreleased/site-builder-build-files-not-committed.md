---
title: What a build leaves is no longer listed as a change of the site, nor kept in its history.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
In a site whose own `.gitignore` did not name them, the installed packages and the built pages appeared in the list of changed files and were saved with every version. The site builder now leaves them out by itself; those an earlier version saved are left out of every version from the next change on. The versions already saved keep them.
