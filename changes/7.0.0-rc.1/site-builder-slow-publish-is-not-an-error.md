---
title: "Site builder: publishing a large site is no longer reported as a failure while it goes live."
type: fixed
audience: user
date: 2026-12-23
breaking: false
---
A publish that took more than ten seconds answered "not reachable" and then became public. The tool now waits for it and says when it ended. When any other request gets no answer, the message says that it may have been carried out. A conversation whose start got no answer can be watched and stopped by the user who started it.
