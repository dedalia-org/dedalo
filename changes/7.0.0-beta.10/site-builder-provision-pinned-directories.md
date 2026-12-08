---
title: The site builder's provisioner reaches every directory it writes in one real directory at a time, so a link planted above the file is refused.
type: security
audience: admin
date: 2026-11-30
---
`provision apply`, `adopt` and `remove` run as root and create directories, set owners and modes, rename trees aside, place links and write files under directories the site builder's daemon and its agent identities own. The last name of each path was already protected, but the directories above it were still resolved by path: an account that owns one of them could swap it for a symbolic link and have root create, chown, move or remove an entry somewhere else on the server. Every such operation now walks from `/` to the parent directory, entering each directory only if it is a real directory, and then acts on the bare name inside the directory it holds. A symbolic link on the way is refused with a message naming it, and nothing is changed. The two commands that walk a whole workspace during an upgrade (the ownership and mode normalisation) are run inside the workspace directory reached the same way, and name it `.`; `provision check` prints that directory beside each such command.

One kind of link is still followed: a link that sits in a directory owned by root and not writable by group or others, such as a `/srv` that an administrator pointed at another disk. If your site builder roots sit below a link in a directory that another account can write, `provision apply` now stops and names that link: declare the real path instead.

The files it writes are also flushed to disk before they take their final name, and the directory after, so a power cut during `provision apply` cannot leave an empty vhost, unit or credential file behind. A directory it creates, and both directories of a tree it renames, are flushed as well. A mode change on a path that has disappeared now says so, instead of reporting a symbolic link.
