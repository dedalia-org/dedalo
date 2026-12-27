---
title: The update panel keeps the result of a Docker image update whose reason it does not know.
type: fixed
audience: admin
date: 2026-12-18
wc: WC-2026-10-09-update-code-image-channel
---
During a Docker image update the update script and the running engine are of different releases. When the script reported a reason the engine did not know yet, the engine discarded the whole result, and the update panel showed *interrupted* although the result was known. In the same way, an unknown signature-check setting made the panel show the host updater as not installed.

The panel now keeps the result (*failed*, *rolled back*…) and shows the reason as `unknown_detail`; the updater's journal names the cause. A setting it does not know is shown as `—`.

This protects updates that start from this release on. An update from an earlier release can still show *interrupted* for a reason that release does not know.
