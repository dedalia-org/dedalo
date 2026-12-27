---
title: A private image or video quality can no longer be served to anonymous visitors through a folder named like a public one.
type: security
audience: admin
date: 2026-12-11
---
The web-server rules that let anonymous visitors read published media matched the public quality name anywhere before the file. A record whose files sat in a sub-folder named like a public quality (for example a `1.5MB` folder inside the private `6MB` quality) had its private file served. The rules now accept only the section's own path prefix before the public quality, so these files answer 404 to anonymous visitors. The rule files regenerate on their own at the next login or update; nginx still needs a reload.
