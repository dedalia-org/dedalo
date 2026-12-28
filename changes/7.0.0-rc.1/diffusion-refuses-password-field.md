---
title: A password field can no longer be published by diffusion.
type: security
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-diffusion-refuses-secret-value
---
A diffusion map that named the users' password field published the stored password hash to the public database and API. Such a map is now refused: the publication element does not compile and the error names the field to remove. See [component_password](./core/components/component_password.md).
