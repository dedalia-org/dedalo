---
title: The guided publication host install changes only its own lines in a configuration file that is not UTF-8.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
A virtual host or nginx map file saved in Latin-1, usual on older servers, lost its accented letters when `init` added or removed its lines: a comment was damaged, and a folder with an accent in its path stopped being served. Every byte `init` does not add or remove now stays as it was. If `init` already edited such a file, compare it with the copy it kept in `/var/lib/dedalo_publication_host_init/<instance>/backup/`.
