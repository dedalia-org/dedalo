---
title: Files with a damaged name in a publication host’s media folder are reported.
type: fixed
audience: admin
date: 2026-12-23
---
In copy mode, a file or folder whose name is not valid UTF-8 (for example one copied from an old system) was missing from the agent’s media list, with everything inside it, so nobody knew it was still being served. The agent now counts it as unaddressable and writes it to its journal (`[media.manifest] unaddressable`). Remove or rename it on the publication machine.
