---
title: The web server no longer follows a symlink in an instance's media or client tree to a file another account owns.
type: security
audience: admin
date: 2026-11-30
breaking: true
---
The web server's user belongs to every instance's group. A link that one instance's service user placed in its own media tree (pointing at another instance's original masters, or at a TLS private key) was followed and served under the first instance's access rules. Sites the installer writes now follow a link only when the link and its target have the same owner: nginx `disable_symlinks if_not_owner;`, Apache `Options -FollowSymLinks +SymLinksIfOwnerMatch` on the media and client directories. The shipped `deploy/nginx.conf`, `deploy/nginx.simple.conf` and `deploy/apache.conf` carry the same lines, and `deploy/apache.conf` no longer grants `AllowOverride All` to the media `.htaccess`. **Action:** an existing instance keeps its old site file until it is rendered again. Re-run the installer for the instance, or add the lines shown in [install by hand](./install/manual_install.md). The Docker trial stack picks up its shipped file on the next `up`; the full stack's generated site gets the line from its next image update, which renders the site again with the new image ([Docker › the site follows the image](./install/docker.md#3-the-engine-writes-the-media-rules-nginx-reads-them)).
