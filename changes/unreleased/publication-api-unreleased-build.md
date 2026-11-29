---
title: A work system installed from a git checkout can now push the Publication APIs, as an unreleased build that is marked as one.
type: changed
audience: admin
date: 2026-11-29
breaking: false
wc: WC-2026-11-29-publication-api-unreleased-build
---
Before, **Push API releases** (and **First use**) refused with *no verified release* on a work
system that was not installed by the code updater, so its publication host never served the
Publication APIs, and nothing said so beforehand.

Now such a work system builds the Publication APIs from its own files as they are on disk and
pushes them as an **unreleased build**, named `<version>_<checksum>-unreleased`, where the checksum
covers exactly the files that were sent. The panel says which kind of release the work system
pushes before you start, asks for it by name, and shows *unreleased build* beside the host's
release; the publication host stores and reports the same marked name. An unreleased build is
sent only when the root user presses the button, never after a restart by itself.

The kit follows the same rule: **Build kit** on such a work system builds the kit from its own
files, shows it as an *unreleased build*, and `install.sh` prints `UNRELEASED BUILD` when it
opens the kit. A publication host that serves an unreleased build shows a warning beside that
API in the panel, not a green check.

A work system installed by the code updater is not affected: it still pushes its verified
release, and a verified release that fails its checks is still refused, never replaced by an
unreleased build. Update the agent on the publication host before the first unreleased push: an
older agent refuses the marked name. See
[Keeping the Publication APIs in step](./install/publication_host_operations.md#keeping-the-publication-apis-in-step-with-the-work-system).
