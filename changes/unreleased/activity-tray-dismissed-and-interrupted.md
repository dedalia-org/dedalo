---
title: The running tasks list does not bring back closed tasks, nor call a running one interrupted.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
A failed task came back after being closed, and a finished one kept returning for five minutes. Both stay out now.

When the connection dropped for a moment, a conversion still running was marked as interrupted and could not be cancelled any more. The list now asks the server, and follows the task again if it is still running.
