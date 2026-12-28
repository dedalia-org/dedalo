---
title: Publication host: the agent refuses to start when a directory that must be root's is its own.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The state root, `publication_api/`, `rules/` and the media rules directory of a work system's web
backend must belong to root, or the agent could replace the rules the web server loads. The check at
start accepted them when the agent owned them. It now refuses, and names the directory: `provision
apply` gives it back to root.
