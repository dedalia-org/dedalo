---
title: On Apache, every instance now runs its own web backend, and the host's Apache reads no instance's files.
type: security
audience: admin
date: 2026-12-12
breaking: true
---
Until now the host's Apache served each instance's client and media itself, so its account joined every instance's group and could read all of them. Now each instance gets `dedalo-web@<i>.service`: its own Apache, as an account whose only group is the instance's, on a loopback port of its own, between `648` and `704`. Only root can listen on a port that low, so while the backend restarts no other account can take its place. The installer refuses a host whose kernel lets every account bind those ports (`net.ipv4.ip_unprivileged_port_start` at or below the port; the default is `1024`). The host's site keeps TLS and the name guard and passes every request to it, with a secret header the backend requires, so no other account on the host can use the port. The host's Apache joins no instance group. An existing Apache install converts with the instance's `--refresh-units` command, which the update offers; nginx installs do not change. The media rules refresh on Apache now reloads the instance's backend: `--reload /usr/sbin/apache2 dedalo-web@<i>.service --config /etc/apache2/dedalo/<i>/backend.conf` (`httpd` and `/etc/httpd/` on the RHEL family). See [One Apache backend per instance](./install/reverse_proxy.md#one-apache-backend-per-instance).
