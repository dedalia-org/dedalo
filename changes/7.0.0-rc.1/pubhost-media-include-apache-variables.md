---
title: The media rules sent to a publication host cannot name a variable of its Apache.
type: security
audience: admin
date: 2026-12-24
breaking: false
---
Apache replaces `${NAME}` in its configuration with a value from its own environment. The publication host accepted that form in the media rules, so a work system under someone else's control could have made the public web server send its own secrets in a header. The host now refuses it. The rules Dédalo writes never use that form. Update the publication host's agent to get the check.
