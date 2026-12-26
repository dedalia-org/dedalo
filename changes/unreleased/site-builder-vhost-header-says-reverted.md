---
title: The virtual hosts written by the site builder say that an edit is undone.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
Their header said that `provision apply` refuses a file edited by hand. It does not: it puts the file back as the declaration says. The header now says so, and to change the declaration instead. The next `provision apply` writes the files again for that text, and reloads the web server.
