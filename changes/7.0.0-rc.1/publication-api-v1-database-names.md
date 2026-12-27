---
title: The publication API v1 serves only the databases its configuration declares.
type: security
audience: admin
date: 2026-12-27
breaking: true
wc: WC-2026-12-27-publication-api-v1-database-names
---
A request to the API v1 can name a database with `db_name`. The name was compared with a value that the sample configuration takes from the same request, so every name was accepted: with a valid code, a request read any database that the API's MySQL account can read. An account limited to its own database, as the guided install makes it, exposed nothing.

Only `$DEFAULT_DDBB` is served now, and the databases you list in `API_ALLOWED_DATABASES`. **If a website asks for another database with `db_name`, declare it** in the API's configuration file before you update the API: `define('API_ALLOWED_DATABASES', ['web_my_entity', 'web_other']);`.
