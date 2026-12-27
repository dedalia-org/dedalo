---
title: A long task whose connection is lost is no longer shown as finished.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
While an import, a media build or another long task ran, a lost connection or an expired session ended its progress panel as if the task had stopped, with no way back to it. The list of running tasks no longer shows such a task as failed. The panel now says that the task may still be running, keeps its *Stop* button, and asks you to log in again when that is the reason. A file import then keeps its list of files with the options chosen for each one and its *Import* button stays disabled, so that the same files are not imported twice: open the tool again to follow the import or to see how it ended. An export, and a file prepared from it, are no longer said to have failed: the export is asked for again, and the file's button is free again. The panel of a publication says the same, and *Publish* no longer says that the publication did not start when it was only the answer that was lost. An acquisition keeps its button disabled until *Check again* finds how the task ended.
