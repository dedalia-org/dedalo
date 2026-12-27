---
title: A true/false setting must now be written exactly `true` or `false`; any other spelling stops the server from starting.
type: changed
audience: admin
date: 2026-12-11
breaking: true
---
Before, the server read a true/false setting in several places that disagreed: `TRUE`, `1` or `yes` switched a feature on in one place and left it off in another, and an empty value on a setting whose default is on meant "on" in one place and "off" in the next. Now each true/false setting in `private/.env` (or the environment) is checked once when the server starts. Anything other than exactly `true` or `false`, in lower case, stops the start with a message that names the setting. An empty value is still accepted where the default is off. **Action:** if the server refuses to start after the update, write the setting it names as `true` or `false`, or delete the line to use the default. See [Configuration › administration](./administration/configuration/administration.md).
