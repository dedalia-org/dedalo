---
title: The guided publication host install hides credentials used in web server conditions.
type: security
audience: admin
date: 2026-12-23
breaking: false
---
`init` shows the web server lines it reads and changes with their credentials replaced by `***`. It missed a value compared in a condition, such as `if ($http_x_api_key != "…")`, `RewriteCond %{HTTP:X-Api-Key} …` or `<If>`, and the values of `SessionCryptoPassphrase` and `secure_link_secret`. Those are now hidden too. If you sent `init`'s output to anyone and your virtual host uses one of these forms, change that value.
