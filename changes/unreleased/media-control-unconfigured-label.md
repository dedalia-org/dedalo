---
title: The media access panel no longer says protection is "off" when no mode is configured.
type: fixed
audience: admin
date: 2026-12-12
wc: WC-2026-12-12-media-control-config-layer
---
In Maintenance → media access control, the option to use the configuration file's value read *(off)* on an installation that sets no `DEDALO_MEDIA_ACCESS_MODE`, while the fail-closed default (`publication`) was in force. It now reads *unconfigured — fail-closed default: publication*, names the legacy key when that decided the mode, and shows the configured mode otherwise. See [media protection](./administration/configuration/media_protection.md).
