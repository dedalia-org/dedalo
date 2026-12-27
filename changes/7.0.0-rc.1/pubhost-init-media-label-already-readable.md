---
title: The guided publication host install leaves a media label the web server already reads.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
On RHEL, Rocky and Alma, `init` said that the web server could not read a media directory labelled `httpd_sys_rw_content_t` or `public_content_t`, and recommended to label it again. That would have cut off a Samba share or another program that writes there. Those labels are now accepted. For a label `init` does not know, it says so and recommends to leave it.
