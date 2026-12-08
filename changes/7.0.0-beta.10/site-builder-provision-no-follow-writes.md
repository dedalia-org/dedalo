---
title: The site builder's provisioner no longer writes or sets a mode through a link planted in a directory the daemon owns.
type: security
audience: admin
date: 2026-11-30
---
`provision apply` runs as root and writes an instance marker into directories the site builder's daemon owns (the workspaces root, every webspace). It wrote through a temporary file whose name could be computed from the process id, opened in a way that follows symbolic links, and then set the mode on that path. A compromised daemon or agent identity could plant a link at that name and have root overwrite and re-mode any file on the server on the next `provision apply`. The temporary name is now random, it is created only if nothing is there (a file or a link at that name is a refusal, and is never opened), and modes are set on the open file, never on a path: a path that is a symbolic link is refused.
