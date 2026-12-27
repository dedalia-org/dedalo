---
title: A key or certificate with an upper-case extension (server.KEY, BACKUP.PFX) no longer enters a locally built Docker image.
type: security
audience: admin
date: 2026-12-11
---
The build context of a local image build denies key and certificate files at every depth (`.pem`, `.key`, `.crt`, `.cer`, `.p12`, `.pfx`), but only in lower case, while Docker matches names case-sensitively. A file such as `client/tls/SITE.KEY` or a Windows export `src/keys/BACKUP.PFX`, left untracked inside the code tree, was copied into the image — although a tree code update refuses the same file. The image build now matches those extensions in any letter case, exactly as the tree code update does, and a gate holds the two rules equal. Rebuild an image built on a host that held such a file, and treat the key as exposed.
