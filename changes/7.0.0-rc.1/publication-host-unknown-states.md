---
title: The publication hosts panel no longer gives install advice it cannot back up when its own files are unreadable.
type: fixed
audience: admin
date: 2026-12-20
breaking: false
wc: WC-2026-12-20-publication-host-unknown-states
---
When the publication host registry could not be read, every saved draft was shown as "awaiting installation" with the one-machine install block, although some of them may already be installed and paired. They are now shown as unknown, without install advice. And when the saved drafts could not be read, each host's public API addresses were labelled as the defaults of a host with no draft; they now say that the drafts could not be read, so the host's own paths are not known.
