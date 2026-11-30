---
title: The publication host form explains its Layout choice and proposes the one that fits the server
type: changed
audience: admin
date: 2026-11-30
wc: WC-2026-10-03-publication-hosts-widget
---
**New publication host › Create a draft** offered *Layout: /home/&lt;domain&gt; | /opt and
/srv* with nothing saying what either does. The choice now carries its explanation under it:
with the site home, the guided install gives the website's own directory to root (and asks
first); with /opt and /srv the website's directory is not touched. **Propose** no longer always
answers the site home: on one machine whose Dédalo was set up by its installer (it lives in
/opt and /srv already) it proposes /opt and /srv; a Dédalo run from a home directory, and a
publication host on another machine, keep the site home.
