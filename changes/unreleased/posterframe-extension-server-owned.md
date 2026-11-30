---
title: A media file is stored only under a file type the server chose and checked, never one sent by the browser.
type: security
audience: user
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-posterframe-extension-server-owned
---
Before, the 3D posterframe capture stored the picture under whatever file extension the browser
named, and any logged-in user could use it to place a web page (an SVG or XML document with a
script) in the media folder, where it ran in the session of whoever opened it. The upload of a
master file likewise trusted a second, browser-sent extension that was never checked against the
file's content.

Now the posterframe is always stored as the configured image type and must really be that image;
a media action is refused when the component does not belong to the record's section; and an
uploaded master keeps the extension its content was verified as. A mismatch is refused and the
uploaded file is left untouched.
