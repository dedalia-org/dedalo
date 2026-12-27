#!/bin/sh
# deploy/dedalo-nginx-reload.sh — reload the host's nginx, and say done only when nginx
# really took the new configuration.
#
# WHY. `systemctl reload nginx` and `nginx -s reload` only SIGNAL the master process and
# answer 0. The master then reads the configuration again, and it can refuse it although
# `nginx -t` passed: a shared memory zone in use cannot change its key, a port can be
# taken. It then writes [emerg] to its error log and goes on with ALL of the old
# configuration, for this reload and for every later one. A site, a certificate or a
# stricter media rule that is "reloaded" is then not served.
#
# HOW IT TELLS. A master that took a configuration starts new worker processes; one that
# refused it starts none. So: note the master and its workers, reload, and wait for a worker
# of the SAME master that was not there before. Old workers that still finish their requests
# ("shutting down") are neither waited for nor counted; one worker is enough.
#
# Usage: dedalo-nginx-reload.sh [<systemd unit>]     (default nginx)
# Exit: 0 nginx runs on the new configuration; 1 the reload command failed (or nginx's
# master could not be found); 4 nginx kept its previous configuration.
#
# Runs as root. POSIX sh (dash, busybox). The installer runs this file from its own release
# (src/core/install/host/production/common.ts). The block between the two marks is the ONE
# text of the check: deploy/dedalo-media-rules.sh and deploy/dedalo-tls-rotate.sh, which are
# copied and mounted alone, carry the same bytes (gate: test/unit/nginx_reload_proof_native.test.ts).
set -u # no -e: a failed reload is judged where it happens and mapped to exit 1 or 4

# BEGIN nginx reload proof
# (one text, three scripts — see deploy/dedalo-nginx-reload.sh, which explains it)
# nginx_master [unit] — the pid of nginx's master: systemd's, else the pid file's.
nginx_master() {
	_found=''
	if [ -n "${1-}" ]; then _found=$(systemctl show --property MainPID --value "$1" 2>/dev/null) || _found=''; fi
	for _file in /run/nginx.pid /var/run/nginx.pid; do
		case "$_found" in '' | 0) ;; *) break ;; esac
		if [ -s "$_file" ]; then _found=$(cat "$_file"); fi
	done
	case "$_found" in '' | 0 | *[!0-9]*) return 1 ;; esac
	echo "$_found"
}

# nginx_workers <master> — the pids of its worker processes (not the cache's helpers).
# /proc, because an nginx image has no usable ps; ps where there is no /proc (macOS).
nginx_workers() {
	if [ ! -r /proc/self/status ]; then
		ps -axo pid=,ppid=,command= | awk -v master="$1" '$2 == master && /nginx: worker process/ { print $1 }'
		return 0
	fi
	for _status in /proc/[0-9]*/status; do
		_pid=${_status%/status}
		_pid=${_pid##*/}
		_key=''
		_value=''
		{ while read -r _key _value; do [ "$_key" != 'PPid:' ] || break; done <"$_status"; } 2>/dev/null
		[ "$_key$_value" = "PPid:$1" ] || continue
		case "$({ tr '\000' ' ' <"/proc/$_pid/cmdline"; } 2>/dev/null)" in
			'nginx: worker process'*) echo "$_pid" ;;
		esac
	done
}

# nginx_takes <unit, or '' in a container> <reload command…> — reload, then wait (30 s) for
# a new worker. 0: taken. 1: the command failed, or the master is unknown. 4: not taken.
nginx_takes() {
	_unit=$1
	shift
	_master=$(nginx_master "$_unit") || _master=''
	_before=" $([ -z "$_master" ] || nginx_workers "$_master" | tr '\n' ' ')"
	"$@" || return 1
	if [ -z "$_master" ]; then
		echo "nginx was told to reload, but its master process could not be found (no main process known to systemd, no pid file in /run), so it is not known whether it runs on the new configuration" >&2
		return 1
	fi
	_left=30
	while :; do
		for _pid in $(nginx_workers "$_master"); do
			case "$_before" in *" $_pid "*) ;; *) return 0 ;; esac
		done
		[ "$_left" -gt 0 ] || break
		_left=$((_left - 1))
		sleep 1
	done
	if [ -n "$_unit" ]; then _restart="systemctl restart $_unit"; else _restart='restart the nginx container'; fi
	echo "nginx KEPT ITS PREVIOUS CONFIGURATION: it was told to reload, but 30 seconds later it has started no new worker process. What was changed is NOT served, and later reloads will most likely be refused too. The reason is in nginx's error log (usually /var/log/nginx/error.log; in a container, its log), on a line marked emerg. To load the configuration: nginx -t, then $_restart" >&2
	return 4
}
# END nginx reload proof

UNIT=${1:-nginx}
case "$UNIT" in
	-* | *[!A-Za-z0-9@._-]*)
		echo "usage: dedalo-nginx-reload.sh [<systemd unit of nginx>]" >&2
		exit 2
		;;
esac

# bounded <command…> — a reload that hangs is ended after 60 s, where `timeout` exists.
bounded() {
	if command -v timeout >/dev/null 2>&1; then timeout 60 "$@"; else "$@"; fi
}

nginx_takes "$UNIT" bounded systemctl reload "$UNIT" || exit $?
echo "dedalo-nginx-reload: $UNIT runs on the new configuration (new worker processes)"
