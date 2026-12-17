---
title: The maintenance configuration panel no longer sends the v6 password keys to the browser.
type: security
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-12-17-check-config-state-allowlist
---
When a v6 installation was moved with the installer, the v6 password-encryption keys typed
there were kept in the server state file, and the maintenance **Check config** panel sent
that whole file to every maintenance administrator. The panel now sends only the runtime
switches it shows (maintenance mode, the banner, area and menu settings, the media access
override, the install status); the keys never leave the server.
