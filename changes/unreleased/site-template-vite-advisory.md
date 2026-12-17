---
title: The site builder's starter template moves to Vite 8.4.4, closing a critical advisory in its development server.
type: security
audience: developer
date: 2026-12-17
---
New sites created with the site builder's **Basic** template now install Vite 8.4.4
(was 8.3.5). Vite 8.3.0 to 8.3.6 let anyone who could reach the development server
over the network run code on the machine that runs it
([GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)). A built
site is not affected: the risk is a development server reachable from the network.
A site already created from the template keeps its own lock file: run
`bun add -d vite@^8.4.4` in it.
