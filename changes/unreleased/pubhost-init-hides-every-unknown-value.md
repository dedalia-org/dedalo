---
title: The guided publication host install shows no value of your virtual host's lines that it does not know to be harmless.
type: security
audience: admin
date: 2026-12-24
breaking: false
---
`init` shows the hand-written lines it removes from a virtual host. It hid the values it recognised as credentials, and some forms escaped it, such as `AuthBasicFake`, `secure_link_md5`, `mysqli.default_pw`, a whole header in one quoted argument, or a key in a web address. In those lines it now shows only paths, names and other values known to be harmless, and `***` for the rest. The line that passes `Authorization` on to the site's own scripts no longer stops `init`. If you sent `init`'s output to anyone and your virtual host uses one of these forms, change that value.
