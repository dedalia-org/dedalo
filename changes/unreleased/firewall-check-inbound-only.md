---
title: The installer's firewall check no longer calls a closed port open on ufw.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
A rule for outgoing traffic, or one that lets in a single network, a single interface (`ufw allow in on lo`, a VPN) or IPv6 alone, counted as open to everyone. The check now reads the rules in order, as ufw does: it names what a port is limited to, and prints `ufw prepend allow …` when an earlier rule refuses the port.
