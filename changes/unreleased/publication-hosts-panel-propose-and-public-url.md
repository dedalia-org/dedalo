---
title: Publication hosts panel: Propose works for every domain and keeps what you typed; the public URL is no longer doubled; a refusal says why; the tab no longer opens empty.
type: fixed
audience: admin
date: 2026-11-28
---
Four defects of **Maintenance → Publication hosts**, found by an install test:

- **Propose** left the instance, the host name, the accounts and the v2 service **empty**, without
  a word, when the site domain started with a digit (`192-168-65-7.sslip.io`); **Save draft**
  then refused them. Every domain now gets valid names: one that starts with a digit gets `site_`
  in front (`site_192_168_65_7_sslip_io`), and a very long one is shortened with a short code
  made from the whole domain. A value that is not a domain is refused, on the domain field, with
  the reason. See [New publication host](./install/publication_host_operations.md#new-publication-host).
- A **second Propose** replaced every field, including the ones you had typed (the site home
  among them). It now fills only fields that are empty or still hold its own proposal, and names
  the fields it kept.
- **Edit settings → Public URL**: the field offers `https://`, so pasting a full address gave
  `https://https://…`, and the refusal showed only *The maintenance action was refused* — the
  reason reached the server log only. A pasted address is now used as pasted (`https://x.org/`
  is saved as `https://x.org`), every refused action in the panel shows the server's reason, and
  a host with no public URL yet starts with `https://<site domain>` of the draft paired to it.
- After a **page reload**, the Publication hosts tab could stay empty until another tool was
  opened. The map now always shows the tool it opens.
