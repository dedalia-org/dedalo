---
title: The code-update panel keeps watching a long update instead of declaring it finished.
type: fixed
audience: admin
date: 2026-12-06
wc: WC-2026-11-30-health-update-run-terminal
---
After a code update restarts the server, the new version applies its database steps, which can
take a long time. The panel used to give up after ten minutes and could report the update as
complete while those steps were still running. It now keeps watching for as long as the server
says the update is still running, and shows which step it is applying and since when. With a
server too old to say so, it reports after ten minutes without progress that the update is still
running and that you should reopen the panel later — never that it succeeded.
