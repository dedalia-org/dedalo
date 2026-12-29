#!/bin/sh
# Dédalo — THE MEDIA RULES, BROUGHT INTO ROOT'S WEB-SERVER CONFIGURATION SAFELY.
#
# WHY IT EXISTS (terminal installer phase 4, 2026-10-12). The engine GENERATES
# its media gate (src/core/media/protection.ts) into MEDIA_PATH:
#     dedalo_media_protection.nginx.conf       (nginx, server scope)
#     dedalo_media_protection_map.nginx.conf   (nginx, http scope — host-wide)
#     .htaccess                                (Apache, the media directory)
# MEDIA_PATH is the instance user's, and the web server's master parses its
# configuration as ROOT: including those files in place lets the instance user
# write root-parsed configuration (an access_log to any file, another site's
# server block; on Apache a `SetHandler server-status` showing every vhost's
# live requests, or CGI — RCX-245). The web-facing engine must never hold that.
#
# So the site includes ROOT-OWNED COPIES under /etc/<web server>/dedalo/<i>/,
# and this script makes them. A copy is never "the instance's file, checked":
# it is ROOT'S OWN RENDER of this release's generator output (the templates
# below, generated from protection.ts by scripts/media_rules_templates.ts), and
# the instance's file must be BYTE-EQUAL to that render. The only values the
# instance chooses are the holes:
#   - the config-hash comment (64 hex);
#   - the mode (off / private / publication);
#   - rule B's public-quality alternation (literal folders: [A-Za-z0-9_/-], `\.`);
#   - the SVG envelope prefix `<media dir>/<image folder>` (a literal path whose
#     first segment must be --media-dir, the root fact — RCY-194);
#   - the served type-folder alternation (DEDALO_*_FOLDER: literal names, no hidden
#     one) and rule B's refused names below the quality (the master tiers, case-
#     classed literals, `deleted` REQUIRED) — config-derived, so grammar holes
#     (RCZ-043), the release defaults rendering an absent file;
#   - Apache only: MEDIA_HTACCESS_ADDONS, a CLOSED GRAMMAR (owner ruling RCX-245) —
#     the engine's own (protection.ts addonLineRefusal), judged again here by root:
#     `RewriteRule <pattern> - [L]` / `[R=404,L]`, `RewriteCond %{<fixed var>}
#     <pattern> [NC|OR]` (never a file test), `SetEnvIf <fixed attribute> <pattern>
#     DEDALO_*[=v]`, `Header [always] <action> <CORS/caching name> [value]
#     [env=[!]DEDALO_*]` (a literal value or %{DEDALO_*}e; never expr= or another
#     %; read as Apache reads words — RCZ-044/064), balanced `<IfModule mod_headers|setenvif|
#     rewrite.c>`, `AddHandler default-handler .<ext>…`.
# The media root (--source) and the media URL dir (--media-dir) are ROOT FACTS
# from the instance's frozen plan, never read out of the file. Anything else —
# another variable in a marker probe (RCY-189), a location outside the media
# URL (RCY-205), a directive the generator never writes — refuses the WHOLE
# copy, nothing installed. A refusal never prints the file's bytes (they are
# the service user's: control bytes would reach root's terminal — RCX-246).
#
# A generated file that is ABSENT (the engine has not booted yet: the installer's
# site step, before the first start) gets root's render of the OFF artifact —
# hardening and the MEDIA-03 headers, no access gate — so the site, which ALWAYS
# includes the copies (RCY-058: the site never depends on the mode), stays valid.
# --require-source (every REFRESH of a live instance: --refresh-units and the
# told line) makes absence a REFUSAL that keeps the previous copies: a booted
# engine writes its file in EVERY mode (protection.ts writeRuleFiles, RCX-245), so
# an absent one is an unmounted media volume or a lost file, never "mode off" —
# rendering OFF there would replace a private gate with no gate (fail open).
#
# --container <certificate dir>… (the full Docker stack's nginx service, docker-compose.yml:
# its one caller) is that container's START: nobody there runs a refresh by hand, so
#   1. it copies with --require-source; when that is refused — the engine has not booted
#      yet, or its files are not this script's release — it installs root's own render of
#      the PRIVATE gate instead (release defaults: media for logged-in users only) and
#      says so. nginx always starts, and never with less than a gate;
#   2. it leaves a watcher behind that looks every WATCH_SECONDS at the source files and
#      the certificate files (inode, size, times — nothing is read) and, when one
#      changed, copies again, tests and reloads nginx: a mode change, an update's new
#      rules and a renewed certificate all reach nginx by themselves. A refused copy
#      keeps the running gate, is retried, and never holds back a certificate.
# The caller then exec's nginx; the watcher ends with the container.
#
# BOUNDED (RCY-186): a source is read only when it is a regular file and not a
# link, at most 256 KiB + 1 bytes (under `timeout` where it exists): a sparse
# multi-TB file or a FIFO cannot fill root's disk or hang the run.
#
# Usage:
#   dedalo-media-rules.sh --source <MEDIA_PATH> --dest <root-owned dir>
#       [--media-dir <DEDALO_MEDIA_DIR, default media>] [--apache] [--require-source]
#       [--test <web server binary> | --reload <web server binary> <service>]
#       [--config <the server's configuration file>]
#   dedalo-media-rules.sh --source … --dest … [--media-dir …] --container <certificate dir>…
#
#   nginx (default): <dest>/media_protection.conf + <dest>/media_protection_map.conf
#   --apache:        <dest>/media_protection.conf (the .htaccess render, included
#                    inside the media <Directory>, which has AllowOverride None)
#
# --test: after the copy, `<binary> -t`; a failing test puts the previous copies
# back and exits 1 (the installer's host_web_site — it reloads itself).
# --reload: the same test, then `systemctl reload <service>` (the operator's
# refresh; applies EVERY pending change of the web server's configuration). On nginx
# it is done only when new worker processes show that nginx took it (up to 30 s).
# --config: the test reads that file (`<binary> -t -f <file>`): an Apache
# instance's OWN backend (dedalo-web@<i> — owner ruling E4), which is what
# includes the Apache copy; its service is that unit, never the host's Apache.
# With --reload, a backend whose unit is NOT RUNNING is neither tested here nor
# reloaded (RCZ-037): its configuration's DefaultRuntimeDir is the unit's
# RuntimeDirectory, absent while it is stopped, so a test as root fails on the
# directory, never on the copies. The unit tests them itself at its next start
# (its drop-in's ExecStartPre), and a failed test fails that start.
#
# The test and the reload are bounded (60 s — `bounded`): one that hangs fails,
# and a failed test still puts the previous copies back. Run as root, the
# instance's files are read as the media root's owner, never as root (`reader`);
# a root-owned media root is refused.
#
# Exit: 0 copied (and tested/reloaded); 1 refused or failed — nothing
# half-installed; 2 usage.
#
# Runs as ROOT from the root-owned /opt/dedalo/instances/<i>/bin (F2). POSIX sh
# + grep -E + awk (the gate drives it on the developer's machine too).
set -u # no -e: every step's failure goes through refuse, which puts the previous copies back before exiting 1

SOURCE=""
DEST=""
MEDIA_DIR="media"
APACHE=0
REQUIRE_SOURCE=0
WEB_BIN=""
SERVICE=""
CONFIG=""
CLOSED=0
CONTAINER=0
CERT_DIRS=""
while [ $# -gt 0 ]; do
	case "$1" in
		--source) SOURCE="$2"; shift 2 ;;
		--dest) DEST="$2"; shift 2 ;;
		--media-dir) MEDIA_DIR="$2"; shift 2 ;;
		--apache) APACHE=1; shift ;;
		--require-source) REQUIRE_SOURCE=1; shift ;;
		--test) WEB_BIN="$2"; shift 2 ;;
		--reload) WEB_BIN="$2"; SERVICE="$3"; shift 3 ;;
		--config) CONFIG="$2"; shift 2 ;;
		--closed) CLOSED=1; shift ;; # root's PRIVATE render, no source read (--container; the image update's nginx -t)
		--container) CONTAINER=1; shift; CERT_DIRS="$*"; break ;;
		*) echo "dedalo-media-rules: unknown argument $1" >&2; exit 2 ;;
	esac
done
if [ -z "$SOURCE" ] || [ -z "$DEST" ]; then echo "dedalo-media-rules: --source and --dest are required" >&2; exit 2; fi

refuse() {
	echo "dedalo-media-rules: REFUSED — $*; nothing was installed" >&2
	exit 1
}

case "$SOURCE" in
	/*) ;;
	*) refuse "--source must be an absolute path" ;;
esac
case "$SOURCE" in
	*[!A-Za-z0-9/._-]*) refuse "--source '$SOURCE' holds characters outside [A-Za-z0-9/._-]" ;;
esac
case "$DEST" in
	/*) ;;
	*) refuse "--dest must be an absolute path" ;;
esac
case "$CONFIG" in
	''|/*) ;;
	*) refuse "--config must be an absolute path" ;;
esac
printf '%s\n' "$MEDIA_DIR" | grep -Eqx '[A-Za-z0-9_-]+' ||
	refuse "--media-dir must be one segment of [A-Za-z0-9_-]"

ROOT="${SOURCE%/}"
[ -n "$ROOT" ] || refuse "--source must not be /"
# The largest generated file is a few KiB; addons cannot need more than this.
CAP=262144
# How often the container's watcher looks, and how many looks before it retries a refusal.
WATCH_SECONDS=5
WATCH_RETRY_LOOKS=12
ZERO_HASH=0000000000000000000000000000000000000000000000000000000000000000

if [ "$APACHE" = 1 ]; then
	SERVER_FILE=".htaccess"
	SERVER_KIND=apache
	COPIES="media_protection.conf"
else
	SERVER_FILE="dedalo_media_protection.nginx.conf"
	SERVER_KIND=nginx
	COPIES="media_protection.conf media_protection_map.conf"
fi
MAP_FILE="dedalo_media_protection_map.nginx.conf"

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

# --- --container: the nginx container's start and its watcher (the header) ------------

# again <option…> — this script over the same source and copies, as its own process (its
# refusals exit; the caller decides what a refusal means).
again() { sh "$0" --source "$SOURCE" --dest "$DEST" --media-dir "$MEDIA_DIR" "$@"; }

# watched — what the rule sources and the certificates look like now (a missing one: no line).
watched() {
	stat -L -c '%n %i %s %Y %Z' -- "$ROOT/$SERVER_FILE" "$ROOT/$MAP_FILE" 2>/dev/null
	for dir in $CERT_DIRS; do
		find -L "$dir" -type f -name '*.pem' -exec stat -L -c '%n %i %s %Y %Z' -- {} + 2>/dev/null
	done
}

# bring <first|retry> — the copies refreshed (the previous ones back when nginx refuses
# them), then nginx reloaded whatever became of the copies: a renewed certificate never
# waits for them. A retry reloads only a copy that was accepted. 0: everything is served —
# nginx started new workers on it (nginx_takes), not only the signal sent.
bring() {
	copied=0
	again --require-source --test nginx || copied=1
	[ "$copied" = 0 ] || [ "$1" = first ] || return 1
	timeout 60 nginx -t -q || return 1
	nginx_takes '' timeout 60 nginx -s reload || return 1
	return "$copied"
}

# watch <what nginx started with> — for the container's life. An empty argument: nginx
# started on the closed gate, so the first retry is due even if nothing changes.
watch() {
	served=$1; tried=$(watched); looks=0
	while :; do
		sleep "$WATCH_SECONDS"
		now=$(watched)
		[ "$now" != "$served" ] || continue
		looks=$((looks + 1)); turn=first
		if [ "$now" = "$tried" ]; then
			[ "$looks" -ge "$WATCH_RETRY_LOOKS" ] || continue
			turn=retry
		fi
		tried=$now; looks=0
		if bring "$turn"; then
			served=$now
			echo "dedalo-media-rules: nginx reloaded with the current media rules and certificates"
		else
			echo "dedalo-media-rules: nginx keeps what it was serving (above: why); trying again" >&2
		fi
	done
}

if [ "$CONTAINER" = 1 ]; then
	started=$(watched) # taken BEFORE the copy: a change during it is seen as one
	if ! again --require-source; then
		started=""
		echo "dedalo-media-rules: starting nginx with the PRIVATE gate (media for logged-in users only) until the engine's rules can be copied" >&2
		again --closed || exit 1
	fi
	watch "$started" &
	exit 0
fi

# >>> GENERATED media-rule templates (bun run scripts/media_rules_templates.ts) — do not edit
# template <name> — the release generator's artifact with its holes (see the header).
template() {
	case "$1" in
	nginx_off) cat <<'DEDALO_TEMPLATE'
# Dédalo media access control — GENERATED by src/core/media/protection.ts.
# Do not edit: this file is overwritten whenever the configuration changes.
# config-hash: @HASH@
#
# WIRING (two includes of ROOT'S COPIES — nginx requires it, a `map` is http{}-only):
#   http   { include /etc/nginx/dedalo/<instance>/media_protection_map.conf; }
#   server { include /etc/nginx/dedalo/<instance>/media_protection.conf;     }
# Omit the map and nginx REFUSES TO START ("unknown $dedalo_auth_key") — loud,
# which is the intent: a half-wired gate must never boot half-open.
#
# (!) REFRESH REQUIRED. The site includes ROOT'S COPY of this file, never this one:
# after a mode change, refresh the copy as root with dedalo-media-rules.sh (it tests
# and reloads nginx) or the OLD rules keep serving. The command is in
# docs/install/production.md, "Changing the media access mode". The nginx container of
# the full Docker stack does it by itself. A site that includes this file directly needs
# `nginx -t && nginx -s reload`. A new session's cookie VALUE needs none of it: that
# is why the cookie NAME is fixed.
#
# Operational notes:
#  - Do NOT enable open_file_cache on these locations (or keep open_file_cache_valid
#    <= 2s): it caches stat() results and delays an unpublish taking effect.
#  - On NFS/shared storage the marker stat() honors the attribute cache, so an
#    unpublish can lag a few seconds across web-farm hosts.
#  - Behind a CDN, PURGE the record media paths on unpublish (especially .vtt
#    subtitles): the origin denies immediately, downstream caches do not.

# ONE outer `^~` prefix: no server-level regex location (a static-asset rule, a
# php handler) can take a media request away from this gate. Regex locations
# NESTED here are still evaluated, in order — the hardening, then Rule B.
location ^~ /dedalo/@MEDIADIR@/ {
	# The files, from MEDIA_PATH itself: the site needs no `root` that ends at it.
	alias "@ROOT@/";
	# 0. The marker store itself is never served. `^~` beats every regex below.
	location ^~ /dedalo/@MEDIADIR@/.publication/ { deny all; return 404; }

	# SEC-088: never serve or execute scripts under the media root (uploaded files!).
	location ~* ^/dedalo/@MEDIADIR@/.+\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$ {
		deny all;
		return 404;
	}

	# MEDIA-03: active-document extensions no media model accepts are never served.
	location ~* ^/dedalo/@MEDIADIR@/.+\.(html|htm|xhtml|xht|shtml|swf|hta)$ {
		deny all;
		return 404;
	}

	# Working files (soft-deleted, temp, import, CSV) are never served, to anyone.
	location ~* ^/dedalo/@MEDIADIR@/.+\.(deleted|temp|tmp|import|csv)$ {
		deny all;
		return 404;
	}

	# Only the media TYPE folders are ever served; no `deleted/` dir at any depth.
	location ~ ^/dedalo/@MEDIADIR@/(?!(?:@TYPEFOLDERS@)/) {
		deny all;
		return 404;
	}
	location ~* ^/dedalo/@MEDIADIR@/(?:.+/)?deleted/ {
		deny all;
		return 404;
	}

	# Protection is OFF: no ACCESS gate. The hardening above and the MEDIA-03
	# response headers below still apply — "off" means no per-record authorization,
	# never "serve uploaded documents inline with no CSP" nor the staging tree.
	add_header X-Content-Type-Options "nosniff" always;
	add_header Content-Disposition $dedalo_svg_disposition always;
	add_header Content-Security-Policy $dedalo_svg_csp always;
	mp4;   # '?start='/'?end=' clipping
}
DEDALO_TEMPLATE
	;;
	nginx_private) cat <<'DEDALO_TEMPLATE'
# Dédalo media access control — GENERATED by src/core/media/protection.ts.
# Do not edit: this file is overwritten whenever the configuration changes.
# config-hash: @HASH@
#
# WIRING (two includes of ROOT'S COPIES — nginx requires it, a `map` is http{}-only):
#   http   { include /etc/nginx/dedalo/<instance>/media_protection_map.conf; }
#   server { include /etc/nginx/dedalo/<instance>/media_protection.conf;     }
# Omit the map and nginx REFUSES TO START ("unknown $dedalo_auth_key") — loud,
# which is the intent: a half-wired gate must never boot half-open.
#
# (!) REFRESH REQUIRED. The site includes ROOT'S COPY of this file, never this one:
# after a mode change, refresh the copy as root with dedalo-media-rules.sh (it tests
# and reloads nginx) or the OLD rules keep serving. The command is in
# docs/install/production.md, "Changing the media access mode". The nginx container of
# the full Docker stack does it by itself. A site that includes this file directly needs
# `nginx -t && nginx -s reload`. A new session's cookie VALUE needs none of it: that
# is why the cookie NAME is fixed.
#
# Operational notes:
#  - Do NOT enable open_file_cache on these locations (or keep open_file_cache_valid
#    <= 2s): it caches stat() results and delays an unpublish taking effect.
#  - On NFS/shared storage the marker stat() honors the attribute cache, so an
#    unpublish can lag a few seconds across web-farm hosts.
#  - Behind a CDN, PURGE the record media paths on unpublish (especially .vtt
#    subtitles): the origin denies immediately, downstream caches do not.

# ONE outer `^~` prefix: no server-level regex location (a static-asset rule, a
# php handler) can take a media request away from this gate. Regex locations
# NESTED here are still evaluated, in order — the hardening, then Rule B.
location ^~ /dedalo/@MEDIADIR@/ {
	# The files, from MEDIA_PATH itself: the site needs no `root` that ends at it.
	alias "@ROOT@/";
	# 0. The marker store itself is never served. `^~` beats every regex below.
	location ^~ /dedalo/@MEDIADIR@/.publication/ { deny all; return 404; }

	# SEC-088: never serve or execute scripts under the media root (uploaded files!).
	location ~* ^/dedalo/@MEDIADIR@/.+\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$ {
		deny all;
		return 404;
	}

	# MEDIA-03: active-document extensions no media model accepts are never served.
	location ~* ^/dedalo/@MEDIADIR@/.+\.(html|htm|xhtml|xht|shtml|swf|hta)$ {
		deny all;
		return 404;
	}

	# Working files (soft-deleted, temp, import, CSV) are never served, to anyone.
	location ~* ^/dedalo/@MEDIADIR@/.+\.(deleted|temp|tmp|import|csv)$ {
		deny all;
		return 404;
	}

	# Only the media TYPE folders are ever served; no `deleted/` dir at any depth.
	location ~ ^/dedalo/@MEDIADIR@/(?!(?:@TYPEFOLDERS@)/) {
		deny all;
		return 404;
	}
	location ~* ^/dedalo/@MEDIADIR@/(?:.+/)?deleted/ {
		deny all;
		return 404;
	}

	# 1. Rule A, the outer default: everything else is for logged-in users only.
	if (!-f @ROOT@/.publication/auth/$dedalo_auth_key) { return 404; }
	add_header X-Content-Type-Options "nosniff" always;
	add_header Content-Disposition $dedalo_svg_disposition always;
	add_header Content-Security-Policy $dedalo_svg_csp always;
	mp4;   # '?start='/'?end=' clipping
}
DEDALO_TEMPLATE
	;;
	nginx_publication) cat <<'DEDALO_TEMPLATE'
# Dédalo media access control — GENERATED by src/core/media/protection.ts.
# Do not edit: this file is overwritten whenever the configuration changes.
# config-hash: @HASH@
#
# WIRING (two includes of ROOT'S COPIES — nginx requires it, a `map` is http{}-only):
#   http   { include /etc/nginx/dedalo/<instance>/media_protection_map.conf; }
#   server { include /etc/nginx/dedalo/<instance>/media_protection.conf;     }
# Omit the map and nginx REFUSES TO START ("unknown $dedalo_auth_key") — loud,
# which is the intent: a half-wired gate must never boot half-open.
#
# (!) REFRESH REQUIRED. The site includes ROOT'S COPY of this file, never this one:
# after a mode change, refresh the copy as root with dedalo-media-rules.sh (it tests
# and reloads nginx) or the OLD rules keep serving. The command is in
# docs/install/production.md, "Changing the media access mode". The nginx container of
# the full Docker stack does it by itself. A site that includes this file directly needs
# `nginx -t && nginx -s reload`. A new session's cookie VALUE needs none of it: that
# is why the cookie NAME is fixed.
#
# Operational notes:
#  - Do NOT enable open_file_cache on these locations (or keep open_file_cache_valid
#    <= 2s): it caches stat() results and delays an unpublish taking effect.
#  - On NFS/shared storage the marker stat() honors the attribute cache, so an
#    unpublish can lag a few seconds across web-farm hosts.
#  - Behind a CDN, PURGE the record media paths on unpublish (especially .vtt
#    subtitles): the origin denies immediately, downstream caches do not.

# ONE outer `^~` prefix: no server-level regex location (a static-asset rule, a
# php handler) can take a media request away from this gate. Regex locations
# NESTED here are still evaluated, in order — the hardening, then Rule B.
location ^~ /dedalo/@MEDIADIR@/ {
	# The files, from MEDIA_PATH itself: the site needs no `root` that ends at it.
	alias "@ROOT@/";
	# 0. The marker store itself is never served. `^~` beats every regex below.
	location ^~ /dedalo/@MEDIADIR@/.publication/ { deny all; return 404; }

	# SEC-088: never serve or execute scripts under the media root (uploaded files!).
	location ~* ^/dedalo/@MEDIADIR@/.+\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$ {
		deny all;
		return 404;
	}

	# MEDIA-03: active-document extensions no media model accepts are never served.
	location ~* ^/dedalo/@MEDIADIR@/.+\.(html|htm|xhtml|xht|shtml|swf|hta)$ {
		deny all;
		return 404;
	}

	# Working files (soft-deleted, temp, import, CSV) are never served, to anyone.
	location ~* ^/dedalo/@MEDIADIR@/.+\.(deleted|temp|tmp|import|csv)$ {
		deny all;
		return 404;
	}

	# Only the media TYPE folders are ever served; no `deleted/` dir at any depth.
	location ~ ^/dedalo/@MEDIADIR@/(?!(?:@TYPEFOLDERS@)/) {
		deny all;
		return 404;
	}
	location ~* ^/dedalo/@MEDIADIR@/(?:.+/)?deleted/ {
		deny all;
		return 404;
	}

	# 2. Rule B: public quality folders. Allowed when the publication marker exists
	#    OR the logged-in auth cookie is valid. The file name identifies the record.
	location ~ "^/dedalo/@MEDIADIR@/(?:@QUALITIES@)/(?:(?!(?:@MASTERS@)/)[^/.][^/]*/)*[^/]*_(?<dd_s>[a-z0-9]+)_(?<dd_i>[0-9]+)(?:_lg-[a-zA-Z0-9-]{2,12})?\.[A-Za-z0-9]+$" {
		set $dd_pass 0;
		if (-f @ROOT@/.publication/auth/$dedalo_auth_key) { set $dd_pass 1; }
		if (-f @ROOT@/.publication/pub/${dd_s}_${dd_i})   { set $dd_pass 1; }
		if ($dd_pass = 0) { return 404; }
		add_header X-Content-Type-Options "nosniff" always;
		add_header Content-Disposition $dedalo_svg_disposition always;
		add_header Content-Security-Policy $dedalo_svg_csp always;
		mp4;   # ngx_http_mp4_module: '?start='/'?end=' clipping (no-op for non-mp4)
	}

	# 1. Rule A, the outer default: everything else is for logged-in users only.
	if (!-f @ROOT@/.publication/auth/$dedalo_auth_key) { return 404; }
	add_header X-Content-Type-Options "nosniff" always;
	add_header Content-Disposition $dedalo_svg_disposition always;
	add_header Content-Security-Policy $dedalo_svg_csp always;
	mp4;   # '?start='/'?end=' clipping
}
DEDALO_TEMPLATE
	;;
	nginx_map) cat <<'DEDALO_TEMPLATE'
# Dédalo media access control — GENERATED by src/core/media/protection.ts.
# Include this in the http{} context (a map cannot live inside server{}).
# config-hash: @HASH@
# It sanitizes the auth cookie to hex-only before it is used in a file path,
# and classifies the URI for the MEDIA-03 response headers.
map $cookie_dedalo_media_auth $dedalo_auth_key {
	"~^(?<h>[a-f0-9]{128})$"  $h;
	default                   "_invalid_";
}

# MEDIA-03: the ENVELOPE pattern must come FIRST — nginx map regexes are tested in
# order and an envelope is also an `.svg`. Getting this order wrong sends every
# server-generated envelope down the attachment branch and blanks the edit view.
map $uri $dedalo_svg_disposition {
	"~*^/dedalo/@PREFIX@/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\.svg$"  "";
	"~*\.(?:svg|xml|xsl|xslt)$"  "attachment";
	default                    "";
}

map $uri $dedalo_svg_csp {
	"~*^/dedalo/@PREFIX@/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\.svg$"  "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'";
	"~*\.(?:svg|xml|xsl|xslt)$"  "default-src 'none'; sandbox";
	default                    "";
}
DEDALO_TEMPLATE
	;;
	apache_off) cat <<'DEDALO_TEMPLATE'
# Dédalo media access control — GENERATED by src/core/media/protection.ts.
# Do not edit: this file is overwritten whenever the configuration changes.
# config-hash: @HASH@

# SEC-088: block script execution inside the media root.
<FilesMatch "(?i)\.(phps?|phtml|phar|pht)$">
	SetHandler none
</FilesMatch>
# Script uploads are denied as 404 (a 403 would confirm the file exists).
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<FilesMatch "(?i)\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$">
		Require all denied
	</FilesMatch>
</IfModule>
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(html|htm|xhtml|xht|shtml|swf|hta)$ - [R=404,L]
</IfModule>
# MEDIA-03: SVG/XML is a DOCUMENT, not just an image. Uploader-supplied vector
# and XML is handed over as a download inside an opaque origin; the
# server-generated image envelope stays inline (the edit view embeds it through
# <object> and needs same-origin contentDocument access) but can run no script.
# The <If> is merged AFTER <FilesMatch>, so the envelope override wins.
<IfModule mod_headers.c>
	Header always set X-Content-Type-Options "nosniff"
	<FilesMatch "(?i)\.(svg|xml|xsl|xslt)$">
		Header always set Content-Disposition "attachment"
		Header always set Content-Security-Policy "default-src 'none'; sandbox"
	</FilesMatch>
	<If "%{REQUEST_URI} =~ m#^/dedalo/@PREFIX@/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\.svg$#">
		Header always unset Content-Disposition
		Header always set Content-Security-Policy "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'"
	</If>
</IfModule>
# (!) FAIL CLOSED: without mod_headers the CSP above cannot be emitted, so EVERY
# SVG/XML — the image envelope included (its bytes are a curator drawing) — is
# refused rather than served inline unprotected.
<IfModule !mod_headers.c>
	<FilesMatch "(?i)\.(svg|xml|xsl|xslt)$">
		Require all denied
	</FilesMatch>
</IfModule>
# Protect working files from prying eyes.
# 404 (never 403) and case-insensitive: on an APFS/SMB mount `.TMP` opens `.tmp`.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(deleted|temp|tmp|import|csv)$ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<FilesMatch "(?i)\.(deleted|temp|tmp|import|csv)$">
		Require all denied
	</FilesMatch>
</IfModule>
# The marker store is NEVER served, in any mode: auth/ filenames are live media
# credentials and pub/ filenames enumerate every published record.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (^|/)\.publication(/|$) - [R=404,L]
</IfModule>
# Only the media TYPE folders are ever served (the upload staging tree, the rule
# files and anything else beside them are not media), and no `deleted/` directory
# at any depth: soft-deleted files keep grammar-valid names. Both as a 404.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule !^(?:@TYPEFOLDERS@)/ - [R=404,L]
RewriteRule (?i)(^|/)deleted/ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<If "%{REQUEST_URI} !~ m#^/dedalo/@MEDIADIR@/(?:@TYPEFOLDERS@)/# || %{REQUEST_URI} =~ m#/deleted/#i">
		Require all denied
	</If>
</IfModule>
Options -Indexes -ExecCGI
AddHandler default-handler .php .phtml .phar .pht
DEDALO_TEMPLATE
	;;
	apache_private) cat <<'DEDALO_TEMPLATE'
# Dédalo media access control — GENERATED by src/core/media/protection.ts.
# Do not edit: this file is overwritten whenever the configuration changes.
# config-hash: @HASH@

# SEC-088: block script execution inside the media root.
<FilesMatch "(?i)\.(phps?|phtml|phar|pht)$">
	SetHandler none
</FilesMatch>
# Script uploads are denied as 404 (a 403 would confirm the file exists).
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<FilesMatch "(?i)\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$">
		Require all denied
	</FilesMatch>
</IfModule>
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(html|htm|xhtml|xht|shtml|swf|hta)$ - [R=404,L]
</IfModule>
# MEDIA-03: SVG/XML is a DOCUMENT, not just an image. Uploader-supplied vector
# and XML is handed over as a download inside an opaque origin; the
# server-generated image envelope stays inline (the edit view embeds it through
# <object> and needs same-origin contentDocument access) but can run no script.
# The <If> is merged AFTER <FilesMatch>, so the envelope override wins.
<IfModule mod_headers.c>
	Header always set X-Content-Type-Options "nosniff"
	<FilesMatch "(?i)\.(svg|xml|xsl|xslt)$">
		Header always set Content-Disposition "attachment"
		Header always set Content-Security-Policy "default-src 'none'; sandbox"
	</FilesMatch>
	<If "%{REQUEST_URI} =~ m#^/dedalo/@PREFIX@/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\.svg$#">
		Header always unset Content-Disposition
		Header always set Content-Security-Policy "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'"
	</If>
</IfModule>
# (!) FAIL CLOSED: without mod_headers the CSP above cannot be emitted, so EVERY
# SVG/XML — the image envelope included (its bytes are a curator drawing) — is
# refused rather than served inline unprotected.
<IfModule !mod_headers.c>
	<FilesMatch "(?i)\.(svg|xml|xsl|xslt)$">
		Require all denied
	</FilesMatch>
</IfModule>
# Protect working files from prying eyes.
# 404 (never 403) and case-insensitive: on an APFS/SMB mount `.TMP` opens `.tmp`.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(deleted|temp|tmp|import|csv)$ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<FilesMatch "(?i)\.(deleted|temp|tmp|import|csv)$">
		Require all denied
	</FilesMatch>
</IfModule>
# The marker store is NEVER served, in any mode: auth/ filenames are live media
# credentials and pub/ filenames enumerate every published record.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (^|/)\.publication(/|$) - [R=404,L]
</IfModule>
# Only the media TYPE folders are ever served (the upload staging tree, the rule
# files and anything else beside them are not media), and no `deleted/` directory
# at any depth: soft-deleted files keep grammar-valid names. Both as a 404.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule !^(?:@TYPEFOLDERS@)/ - [R=404,L]
RewriteRule (?i)(^|/)deleted/ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<If "%{REQUEST_URI} !~ m#^/dedalo/@MEDIADIR@/(?:@TYPEFOLDERS@)/# || %{REQUEST_URI} =~ m#/deleted/#i">
		Require all denied
	</If>
</IfModule>
Options -Indexes -ExecCGI
AddHandler default-handler .php .phtml .phar .pht

<IfModule mod_rewrite.c>
RewriteEngine On

# 0. The marker store itself is never served.
RewriteRule (^|/)\.publication(/|$) - [R=404,L]

# 1. Rule A: logged-in Dédalo users. Fixed cookie name; the per-session value
#    must exist as an auth marker (laid at login, unlinked when the session ends).
RewriteCond %{HTTP_COOKIE} (?:^|;\s*)dedalo_media_auth=([a-f0-9]{128}) [NC]
RewriteCond "@ROOT@/.publication/auth/%1" -f
RewriteRule ^ - [L]

# 3. Default deny: 404 hides the existence of unpublished media.
RewriteRule ^ - [R=404,L]
</IfModule>
DEDALO_TEMPLATE
	;;
	apache_private_addons) cat <<'DEDALO_TEMPLATE'
# Dédalo media access control — GENERATED by src/core/media/protection.ts.
# Do not edit: this file is overwritten whenever the configuration changes.
# config-hash: @HASH@

# SEC-088: block script execution inside the media root.
<FilesMatch "(?i)\.(phps?|phtml|phar|pht)$">
	SetHandler none
</FilesMatch>
# Script uploads are denied as 404 (a 403 would confirm the file exists).
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<FilesMatch "(?i)\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$">
		Require all denied
	</FilesMatch>
</IfModule>
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(html|htm|xhtml|xht|shtml|swf|hta)$ - [R=404,L]
</IfModule>
# MEDIA-03: SVG/XML is a DOCUMENT, not just an image. Uploader-supplied vector
# and XML is handed over as a download inside an opaque origin; the
# server-generated image envelope stays inline (the edit view embeds it through
# <object> and needs same-origin contentDocument access) but can run no script.
# The <If> is merged AFTER <FilesMatch>, so the envelope override wins.
<IfModule mod_headers.c>
	Header always set X-Content-Type-Options "nosniff"
	<FilesMatch "(?i)\.(svg|xml|xsl|xslt)$">
		Header always set Content-Disposition "attachment"
		Header always set Content-Security-Policy "default-src 'none'; sandbox"
	</FilesMatch>
	<If "%{REQUEST_URI} =~ m#^/dedalo/@PREFIX@/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\.svg$#">
		Header always unset Content-Disposition
		Header always set Content-Security-Policy "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'"
	</If>
</IfModule>
# (!) FAIL CLOSED: without mod_headers the CSP above cannot be emitted, so EVERY
# SVG/XML — the image envelope included (its bytes are a curator drawing) — is
# refused rather than served inline unprotected.
<IfModule !mod_headers.c>
	<FilesMatch "(?i)\.(svg|xml|xsl|xslt)$">
		Require all denied
	</FilesMatch>
</IfModule>
# Protect working files from prying eyes.
# 404 (never 403) and case-insensitive: on an APFS/SMB mount `.TMP` opens `.tmp`.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(deleted|temp|tmp|import|csv)$ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<FilesMatch "(?i)\.(deleted|temp|tmp|import|csv)$">
		Require all denied
	</FilesMatch>
</IfModule>
# The marker store is NEVER served, in any mode: auth/ filenames are live media
# credentials and pub/ filenames enumerate every published record.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (^|/)\.publication(/|$) - [R=404,L]
</IfModule>
# Only the media TYPE folders are ever served (the upload staging tree, the rule
# files and anything else beside them are not media), and no `deleted/` directory
# at any depth: soft-deleted files keep grammar-valid names. Both as a 404.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule !^(?:@TYPEFOLDERS@)/ - [R=404,L]
RewriteRule (?i)(^|/)deleted/ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<If "%{REQUEST_URI} !~ m#^/dedalo/@MEDIADIR@/(?:@TYPEFOLDERS@)/# || %{REQUEST_URI} =~ m#/deleted/#i">
		Require all denied
	</If>
</IfModule>
Options -Indexes -ExecCGI
AddHandler default-handler .php .phtml .phar .pht

<IfModule mod_rewrite.c>
RewriteEngine On

# 0. The marker store itself is never served.
RewriteRule (^|/)\.publication(/|$) - [R=404,L]

# 1. Rule A: logged-in Dédalo users. Fixed cookie name; the per-session value
#    must exist as an auth marker (laid at login, unlinked when the session ends).
RewriteCond %{HTTP_COOKIE} (?:^|;\s*)dedalo_media_auth=([a-f0-9]{128}) [NC]
RewriteCond "@ROOT@/.publication/auth/%1" -f
RewriteRule ^ - [L]

# MEDIA_HTACCESS_ADDONS (from config)
@ADDONS@

# End of MEDIA_HTACCESS_ADDONS. A condition left open ends here.
RewriteRule ^ -

# 3. Default deny: 404 hides the existence of unpublished media.
RewriteRule ^ - [R=404,L]
</IfModule>
DEDALO_TEMPLATE
	;;
	apache_publication) cat <<'DEDALO_TEMPLATE'
# Dédalo media access control — GENERATED by src/core/media/protection.ts.
# Do not edit: this file is overwritten whenever the configuration changes.
# config-hash: @HASH@

# SEC-088: block script execution inside the media root.
<FilesMatch "(?i)\.(phps?|phtml|phar|pht)$">
	SetHandler none
</FilesMatch>
# Script uploads are denied as 404 (a 403 would confirm the file exists).
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<FilesMatch "(?i)\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$">
		Require all denied
	</FilesMatch>
</IfModule>
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(html|htm|xhtml|xht|shtml|swf|hta)$ - [R=404,L]
</IfModule>
# MEDIA-03: SVG/XML is a DOCUMENT, not just an image. Uploader-supplied vector
# and XML is handed over as a download inside an opaque origin; the
# server-generated image envelope stays inline (the edit view embeds it through
# <object> and needs same-origin contentDocument access) but can run no script.
# The <If> is merged AFTER <FilesMatch>, so the envelope override wins.
<IfModule mod_headers.c>
	Header always set X-Content-Type-Options "nosniff"
	<FilesMatch "(?i)\.(svg|xml|xsl|xslt)$">
		Header always set Content-Disposition "attachment"
		Header always set Content-Security-Policy "default-src 'none'; sandbox"
	</FilesMatch>
	<If "%{REQUEST_URI} =~ m#^/dedalo/@PREFIX@/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\.svg$#">
		Header always unset Content-Disposition
		Header always set Content-Security-Policy "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'"
	</If>
</IfModule>
# (!) FAIL CLOSED: without mod_headers the CSP above cannot be emitted, so EVERY
# SVG/XML — the image envelope included (its bytes are a curator drawing) — is
# refused rather than served inline unprotected.
<IfModule !mod_headers.c>
	<FilesMatch "(?i)\.(svg|xml|xsl|xslt)$">
		Require all denied
	</FilesMatch>
</IfModule>
# Protect working files from prying eyes.
# 404 (never 403) and case-insensitive: on an APFS/SMB mount `.TMP` opens `.tmp`.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(deleted|temp|tmp|import|csv)$ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<FilesMatch "(?i)\.(deleted|temp|tmp|import|csv)$">
		Require all denied
	</FilesMatch>
</IfModule>
# The marker store is NEVER served, in any mode: auth/ filenames are live media
# credentials and pub/ filenames enumerate every published record.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (^|/)\.publication(/|$) - [R=404,L]
</IfModule>
# Only the media TYPE folders are ever served (the upload staging tree, the rule
# files and anything else beside them are not media), and no `deleted/` directory
# at any depth: soft-deleted files keep grammar-valid names. Both as a 404.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule !^(?:@TYPEFOLDERS@)/ - [R=404,L]
RewriteRule (?i)(^|/)deleted/ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<If "%{REQUEST_URI} !~ m#^/dedalo/@MEDIADIR@/(?:@TYPEFOLDERS@)/# || %{REQUEST_URI} =~ m#/deleted/#i">
		Require all denied
	</If>
</IfModule>
Options -Indexes -ExecCGI
AddHandler default-handler .php .phtml .phar .pht

<IfModule mod_rewrite.c>
RewriteEngine On

# 0. The marker store itself is never served.
RewriteRule (^|/)\.publication(/|$) - [R=404,L]

# 1. Rule A: logged-in Dédalo users. Fixed cookie name; the per-session value
#    must exist as an auth marker (laid at login, unlinked when the session ends).
RewriteCond %{HTTP_COOKIE} (?:^|;\s*)dedalo_media_auth=([a-f0-9]{128}) [NC]
RewriteCond "@ROOT@/.publication/auth/%1" -f
RewriteRule ^ - [L]

# 2. Rule B: public quality folders, gated by the publication marker the
#    diffusion engine maintains. The file name identifies the record:
#    ...{component_tipo}_{section_tipo}_{section_id}[_lg-xxx].ext
RewriteCond "@ROOT@/.publication/pub/$1_$2" -f
RewriteRule ^(?:@QUALITIES@)/(?:(?!(?:@MASTERS@)/)[^/.][^/]*/)*[^/]*_([a-z0-9]+)_([0-9]+)(?:_lg-[a-zA-Z0-9-]{2,12})?\.[A-Za-z0-9]+$ - [L]

# 3. Default deny: 404 hides the existence of unpublished media.
RewriteRule ^ - [R=404,L]
</IfModule>
DEDALO_TEMPLATE
	;;
	apache_publication_addons) cat <<'DEDALO_TEMPLATE'
# Dédalo media access control — GENERATED by src/core/media/protection.ts.
# Do not edit: this file is overwritten whenever the configuration changes.
# config-hash: @HASH@

# SEC-088: block script execution inside the media root.
<FilesMatch "(?i)\.(phps?|phtml|phar|pht)$">
	SetHandler none
</FilesMatch>
# Script uploads are denied as 404 (a 403 would confirm the file exists).
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<FilesMatch "(?i)\.(phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp)$">
		Require all denied
	</FilesMatch>
</IfModule>
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(html|htm|xhtml|xht|shtml|swf|hta)$ - [R=404,L]
</IfModule>
# MEDIA-03: SVG/XML is a DOCUMENT, not just an image. Uploader-supplied vector
# and XML is handed over as a download inside an opaque origin; the
# server-generated image envelope stays inline (the edit view embeds it through
# <object> and needs same-origin contentDocument access) but can run no script.
# The <If> is merged AFTER <FilesMatch>, so the envelope override wins.
<IfModule mod_headers.c>
	Header always set X-Content-Type-Options "nosniff"
	<FilesMatch "(?i)\.(svg|xml|xsl|xslt)$">
		Header always set Content-Disposition "attachment"
		Header always set Content-Security-Policy "default-src 'none'; sandbox"
	</FilesMatch>
	<If "%{REQUEST_URI} =~ m#^/dedalo/@PREFIX@/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\.svg$#">
		Header always unset Content-Disposition
		Header always set Content-Security-Policy "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'"
	</If>
</IfModule>
# (!) FAIL CLOSED: without mod_headers the CSP above cannot be emitted, so EVERY
# SVG/XML — the image envelope included (its bytes are a curator drawing) — is
# refused rather than served inline unprotected.
<IfModule !mod_headers.c>
	<FilesMatch "(?i)\.(svg|xml|xsl|xslt)$">
		Require all denied
	</FilesMatch>
</IfModule>
# Protect working files from prying eyes.
# 404 (never 403) and case-insensitive: on an APFS/SMB mount `.TMP` opens `.tmp`.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (?i)\.(deleted|temp|tmp|import|csv)$ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<FilesMatch "(?i)\.(deleted|temp|tmp|import|csv)$">
		Require all denied
	</FilesMatch>
</IfModule>
# The marker store is NEVER served, in any mode: auth/ filenames are live media
# credentials and pub/ filenames enumerate every published record.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule (^|/)\.publication(/|$) - [R=404,L]
</IfModule>
# Only the media TYPE folders are ever served (the upload staging tree, the rule
# files and anything else beside them are not media), and no `deleted/` directory
# at any depth: soft-deleted files keep grammar-valid names. Both as a 404.
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule !^(?:@TYPEFOLDERS@)/ - [R=404,L]
RewriteRule (?i)(^|/)deleted/ - [R=404,L]
</IfModule>
# FAIL CLOSED without mod_rewrite: refused (403) rather than served.
<IfModule !mod_rewrite.c>
	<If "%{REQUEST_URI} !~ m#^/dedalo/@MEDIADIR@/(?:@TYPEFOLDERS@)/# || %{REQUEST_URI} =~ m#/deleted/#i">
		Require all denied
	</If>
</IfModule>
Options -Indexes -ExecCGI
AddHandler default-handler .php .phtml .phar .pht

<IfModule mod_rewrite.c>
RewriteEngine On

# 0. The marker store itself is never served.
RewriteRule (^|/)\.publication(/|$) - [R=404,L]

# 1. Rule A: logged-in Dédalo users. Fixed cookie name; the per-session value
#    must exist as an auth marker (laid at login, unlinked when the session ends).
RewriteCond %{HTTP_COOKIE} (?:^|;\s*)dedalo_media_auth=([a-f0-9]{128}) [NC]
RewriteCond "@ROOT@/.publication/auth/%1" -f
RewriteRule ^ - [L]

# 2. Rule B: public quality folders, gated by the publication marker the
#    diffusion engine maintains. The file name identifies the record:
#    ...{component_tipo}_{section_tipo}_{section_id}[_lg-xxx].ext
RewriteCond "@ROOT@/.publication/pub/$1_$2" -f
RewriteRule ^(?:@QUALITIES@)/(?:(?!(?:@MASTERS@)/)[^/.][^/]*/)*[^/]*_([a-z0-9]+)_([0-9]+)(?:_lg-[a-zA-Z0-9-]{2,12})?\.[A-Za-z0-9]+$ - [L]

# MEDIA_HTACCESS_ADDONS (from config)
@ADDONS@

# End of MEDIA_HTACCESS_ADDONS. A condition left open ends here.
RewriteRule ^ -

# 3. Default deny: 404 hides the existence of unpublished media.
RewriteRule ^ - [R=404,L]
</IfModule>
DEDALO_TEMPLATE
	;;
	quality_mid) cat <<'DEDALO_TEMPLATE'
/(?:(?!(?:[oO][rR][iI][gG][iI][nN][aA][lL]|[mM][oO][dD][iI][fF][iI][eE][dD]|[dD][eE][lL][eE][tT][eE][dD]|[tT][hH][uU][mM][bB]|[pP][oO][sS][tT][eE][rR][fF][rR][aA][mM][eE])/)[^/.][^/]*/)*
DEDALO_TEMPLATE
	;;
	default_typefolders) cat <<'DEDALO_TEMPLATE'
3d|av|image|pdf|svg
DEDALO_TEMPLATE
	;;
	default_masters) cat <<'DEDALO_TEMPLATE'
[oO][rR][iI][gG][iI][nN][aA][lL]|[mM][oO][dD][iI][fF][iI][eE][dD]|[dD][eE][lL][eE][tT][eE][dD]
DEDALO_TEMPLATE
	;;
	*) return 1 ;;
	esac
}
# <<< GENERATED media-rule templates

umask 077
WORK=$(mktemp -d "${TMPDIR:-/tmp}/dedalo-media-rules.XXXXXX") || refuse "no temporary directory"
trap 'rm -rf "$WORK"' EXIT

# render <template> <out> — the template with its holes filled from DD_* (literal
# replacement: no value is ever read as a regex or an escape).
render() {
	template "$1" > "$WORK/template" || refuse "no template $1 in this script"
	LC_ALL=C awk '
		function repl(s, tag, val,   out, i) {
			out = ""
			while ((i = index(s, tag)) > 0) { out = out substr(s, 1, i - 1) val; s = substr(s, i + length(tag)) }
			return out s
		}
		$0 == "@ADDONS@" { while ((getline a < ENVIRON["DD_ADDONS_FILE"]) > 0) print a; next }
		{
			line = repl($0, "@ROOT@", ENVIRON["DD_ROOT"])
			line = repl(line, "@HASH@", ENVIRON["DD_HASH"])
			line = repl(line, "@QUALITIES@", ENVIRON["DD_QUALITIES"])
			line = repl(line, "@PREFIX@", ENVIRON["DD_PREFIX"])
			line = repl(line, "@TYPEFOLDERS@", ENVIRON["DD_TYPEFOLDERS"])
			line = repl(line, "@MASTERS@", ENVIRON["DD_MASTERS"])
			line = repl(line, "@MEDIADIR@", ENVIRON["DD_MEDIADIR"])
			print line
		}' "$WORK/template" > "$2"
}

# reader — the account the instance's file is READ AS (review C7a R3 #5). The
# media root and its parent are the service account's, so between the link
# checks and the read it can swap the file — or the media root itself — for a
# link to anything; read as root, that opens a root-only file or a device. So
# root reads it as the media root's OWNER, fixed before the read: whatever is
# swapped in afterwards is opened with that account's rights, never root's. A
# root-owned media root is refused (the service account's always is; root's
# means a swap, or an unmounted volume's mount point). Not root: read as it is.
READER=""
READER_TOOL=""
reader() {
	[ "$(id -u)" = 0 ] || return 0
	[ -z "$READER" ] || return 0
	READER=$(stat -L -c %U -- "$SOURCE" 2>/dev/null) || refuse "cannot read the owner of $SOURCE"
	[ -n "$READER" ] || refuse "cannot read the owner of $SOURCE"
	[ "$READER" != root ] || refuse "$SOURCE is root's — the media root is the service account's (a link swapped in, or the media volume is not mounted); nothing read"
	if command -v runuser >/dev/null 2>&1; then
		READER_TOOL="runuser"
	elif command -v su >/dev/null 2>&1; then
		READER_TOOL="su"
	else
		refuse "runuser (util-linux) or su is needed to read $SOURCE as $READER"
	fi
}

# run_bounded_setsid <command…> — in its own session (no controlling terminal to inject
# into), under a time bound, each where the tool exists. `-w` (wait for the child) is
# util-linux's; BusyBox's setsid (the nginx container's Alpine) has no such option and
# refuses it, and needs none: it exec's in place unless it leads its process group, which
# a command of this non-interactive script never does.
run_bounded_setsid() {
	if command -v setsid >/dev/null 2>&1; then
		if setsid -w true >/dev/null 2>&1; then set -- setsid -w "$@"; else set -- setsid "$@"; fi
	fi
	if command -v timeout >/dev/null 2>&1; then set -- timeout 30 "$@"; fi
	"$@"
}

# bounded_head <file> — at most CAP+1 bytes, as `reader`, under a time bound where `timeout` exists.
# SEC7-206: timeout wraps setsid -w runuser/su, env -i strips caller env, </dev/null 2>/dev/null and fd 3-9 closed.
bounded_head() {
	file=$1
	bytes=$((CAP + 1))
	if [ -z "$READER" ]; then
		if command -v timeout >/dev/null 2>&1; then
			timeout 30 head -c "$bytes" -- "$file" 3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-
		else
			head -c "$bytes" -- "$file" 3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-
		fi
	elif [ "$READER_TOOL" = "runuser" ]; then
		run_bounded_setsid runuser -u "$READER" -- env -i PATH=/usr/bin:/bin LC_ALL=C head -c "$bytes" -- "$file" </dev/null 2>/dev/null 3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-
	else
		case "$bytes" in ''|*[!0-9]*) refuse "invalid byte cap $bytes" ;; esac
		qfile=$(printf '%s' "$file" | sed "s/'/'\\\\''/g")
		run_bounded_setsid env -i PATH=/usr/bin:/bin LC_ALL=C su -s /bin/sh "$READER" -c "exec head -c $bytes -- '$qfile'" </dev/null 2>/dev/null 3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-
	fi
}

# take <source> <copy> — 0 read (bounded, a regular file, not a link), 1 absent; else refuses.
take() {
	if [ ! -e "$1" ] && [ ! -L "$1" ]; then return 1; fi
	[ -L "$1" ] && refuse "$1 is a symbolic link"
	[ -f "$1" ] || refuse "$1 is not a regular file"
	reader
	bounded_head "$1" > "$2" || refuse "cannot read $1"
	[ -L "$1" ] && refuse "$1 became a symbolic link while it was read"
	[ -f "$1" ] || refuse "$1 stopped being a regular file while it was read"
	[ "$(wc -c < "$2" | tr -d ' ')" -le "$CAP" ] || refuse "$1 is larger than $CAP bytes"
	return 0
}

# between <file> <start> <end> — the text after <start> up to <end> on the first line holding <start>.
between() {
	LC_ALL=C awk -v start="$2" -v stop="$3" '
		(i = index($0, start)) > 0 {
			rest = substr($0, i + length(start)); j = index(rest, stop)
			if (j > 0) print substr(rest, 1, j - 1)
			exit
		}' "$1"
}

# The holes, read from a copy and each held to its grammar (an empty answer = not present).
hash_of() {
	h=$(sed -n 's/^# config-hash: \([0-9a-f]\{64\}\)$/\1/p' "$1")
	[ "$(printf '%s\n' "$h" | grep -c .)" = 1 ] || refuse "$2 must carry exactly one config-hash line"
	printf '%s' "$h"
}
qualities_of() { # qualities_of <copy> <template holding @QUALITIES@> <source>
	# The quality line's fixed text before and after the hole comes from the TEMPLATE
	# itself (never a hand-copied fragment of it): the copy's line that starts with
	# the one and ends with the other holds the alternation between them.
	template "$2" > "$WORK/qtemplate" || refuse "no template $2 in this script"
	q=$(LC_ALL=C awk -v md="$MEDIA_DIR" '
		function repl(s, tag, val,   out, i) {
			out = ""
			while ((i = index(s, tag)) > 0) { out = out substr(s, 1, i - 1) val; s = substr(s, i + length(tag)) }
			return out s
		}
		FNR == NR {
			if (pre == "" && (i = index($0, "@QUALITIES@")) > 0) {
				pre = repl(substr($0, 1, i - 1), "@MEDIADIR@", md)
				post = repl(substr($0, i + length("@QUALITIES@")), "@MEDIADIR@", md)
				# a later hole on the line (@MASTERS@, RCZ-043): the alternation ends at the
				# LAST occurrence of the fixed text before it; the render compare judges the rest
				if ((m = index(post, "@MASTERS@")) > 0) { cut = substr(post, 1, m - 1); post = "" }
			}
			next
		}
		pre != "" && cut != "" && index($0, pre) == 1 {
			rest = substr($0, length(pre) + 1); at = 0
			for (k = 1; k <= length(rest) - length(cut); k++) if (substr(rest, k, length(cut)) == cut) at = k
			if (at > 1) print substr(rest, 1, at - 1)
			exit
		}
		pre != "" && cut == "" && index($0, pre) == 1 && length($0) > length(pre) + length(post) &&
			substr($0, length($0) - length(post) + 1) == post {
			print substr($0, length(pre) + 1, length($0) - length(pre) - length(post))
			exit
		}' "$WORK/qtemplate" "$1")
	[ -n "$q" ] || return 0
	quality_alternation_ok "$q" || refuse "$3: rule B's public qualities are not literal folder names"
	printf '%s' "$q"
}

# quality_alternation_ok <alternation> — every alternative is <folder><mid><rest>:
# <mid> the generator's text (template quality_mid) = HEAD `…(?!(?:` + NAMES + TAIL
# `)/)…`; <folder> and <rest> LITERALS (no regex: [A-Za-z0-9_-], `\.`; <rest> also `/`,
# possibly empty). NAMES is the refused-name list of rule B's gap: since
# TEMPLATE_VERSION 7 it grows per folder (that folder's public quality names, its
# quality-position names), so it is judged by GRAMMAR, not text: `|`-separated names
# made only of [A-Za-z0-9_-], `\.` and one-letter case classes `[xX]`. More names in a
# NEGATIVE lookahead only refuse more — never a wider gate.
quality_alternation_ok() {
	mid=$(template quality_mid) || return 1
	DD_ALT="$1" DD_MID="$mid" LC_ALL=C awk '
		function literal(s, slash) {
			gsub(/\\\./, "", s)
			return slash ? s ~ /^[A-Za-z0-9_\/-]*$/ : s ~ /^[A-Za-z0-9_-]+$/
		}
		# names(s): the length of a refused-name list at the start of s (0 = none)
		function names(s,   n, c, want) {
			n = 0; want = 1
			while (1) {
				c = substr(s, n + 1, 1)
				if (c == "|" && !want) { n++; want = 1; continue }
				if (substr(s, n + 1) ~ /^\[[A-Za-z][A-Za-z]\]/) { n += 4; want = 0; continue }
				if (substr(s, n + 1, 2) == "\\.") { n += 2; want = 0; continue }
				if (c ~ /^[A-Za-z0-9_-]$/) { n++; want = 0; continue }
				return want ? 0 : n
			}
		}
		BEGIN {
			s = ENVIRON["DD_ALT"]; mid = ENVIRON["DD_MID"]
			if (mid != "") {
				h = index(mid, "(?!(?:"); t = index(mid, ")/)")
				if (h == 0 || t <= h) exit 1
				head = substr(mid, 1, h + 5); tail = substr(mid, t)
			}
			while (s != "") {
				if (mid == "") { j = index(s, "|"); folder = j ? substr(s, 1, j - 1) : s; rest = ""; s = j ? substr(s, j + 1) : ""; if (j && s == "") exit 1 }
				else {
					i = index(s, head)
					if (i == 0) exit 1
					folder = substr(s, 1, i - 1); s = substr(s, i + length(head))
					n = names(s)
					if (n == 0 || substr(s, n + 1, length(tail)) != tail) exit 1
					s = substr(s, n + 1 + length(tail))
					j = index(s, "|"); rest = j ? substr(s, 1, j - 1) : s; s = j ? substr(s, j + 1) : ""
					if (j && s == "") exit 1
				}
				if (!literal(folder, 0) || !literal(rest, 1)) exit 1
			}
			exit 0
		}'
}
# hole_of <copy> <template> <TAG> [<empty>] — the copy's text where the template's FIRST line
# holding <TAG> has it: that line's fixed text before and after the hole (the other holes
# already read filled from DD_*) brackets it. Empty when no copy line has that shape; with
# <empty>, a line whose hole is EMPTY prints <empty> (so "no such line" and "the line with
# nothing in the hole" are told apart — review of 5057e4fa30).
hole_of() {
	template "$2" > "$WORK/htemplate" || refuse "no template $2 in this script"
	DD_TAG="$3" DD_EMPTY="${4:-}" LC_ALL=C awk '
		function repl(s, tag, val,   out, i) {
			out = ""
			while ((i = index(s, tag)) > 0) { out = out substr(s, 1, i - 1) val; s = substr(s, i + length(tag)) }
			return out s
		}
		function fill(s) {
			s = repl(s, "@MEDIADIR@", ENVIRON["DD_MEDIADIR"])
			s = repl(s, "@QUALITIES@", ENVIRON["DD_QUALITIES"])
			return repl(s, "@TYPEFOLDERS@", ENVIRON["DD_TYPEFOLDERS"])
		}
		FNR == NR {
			if (pre == "" && (i = index($0, ENVIRON["DD_TAG"])) > 0) {
				pre = fill(substr($0, 1, i - 1)); post = fill(substr($0, i + length(ENVIRON["DD_TAG"])))
			}
			next
		}
		pre != "" && index($0, pre) == 1 && length($0) > length(pre) + length(post) &&
			substr($0, length($0) - length(post) + 1) == post {
			print substr($0, length(pre) + 1, length($0) - length(pre) - length(post))
			exit
		}
		pre != "" && ENVIRON["DD_EMPTY"] != "" && $0 == pre post { print ENVIRON["DD_EMPTY"]; exit }' "$WORK/htemplate" "$1"
}

# THE CONFIG-DERIVED HOLES (RCZ-043): the engine writes them from DEDALO_*_FOLDER and the
# master-quality keys, so an install that renames one writes other text — judged here by
# GRAMMAR, never compared to the release default.
# typefolders_of <copy> <template> <source> — `|`-joined literal names ([A-Za-z0-9_-], `\.`
# escaped, never a leading dot). More names serve more of the instance's OWN media dir;
# none is a regex.
FOLDER_NAME='([A-Za-z0-9_-]|\\\.)+' # one folder name, as the engine escapes it (typefolders_of, prefix_of)
typefolders_of() {
	t=$(hole_of "$1" "$2" @TYPEFOLDERS@)
	[ -n "$t" ] || refuse "$3: the served type-folder list is missing"
	printf '%s\n' "$t" | LC_ALL=C grep -Eqx "$FOLDER_NAME(\|$FOLDER_NAME)*" ||
		refuse "$3: the served type folders are not literal folder names"
	case "|$t" in *'|\.'*) refuse "$3: a served type folder is a hidden name" ;; esac
	printf '%s' "$t"
}
# masters_of <copy> <template> <source> — Rule B's refused names below the quality: case-
# classed literal names (`[xX]`, digits, `_`, `-`, `\.`), `|`-joined, and `deleted` among
# them (the soft-delete store is never served — RCX-254). Fewer master names than the
# release default is the instance's own config, not a root guarantee. Empty: no rule B.
masters_of() {
	m=$(hole_of "$1" "$2" @MASTERS@ @EMPTY@)
	[ -n "$m" ] || return 0
	# A Rule B line whose refused list was emptied refuses NOTHING below the quality —
	# master tiers and deleted/ served to anyone: never "no rule B".
	[ "$m" != @EMPTY@ ] || refuse "$3: rule B no longer refuses deleted/"
	printf '%s\n' "$m" | LC_ALL=C grep -Eqx '(\[[A-Za-z][A-Za-z]\]|[0-9_-]|\\\.)+(\|(\[[A-Za-z][A-Za-z]\]|[0-9_-]|\\\.)+)*' ||
		refuse "$3: rule B's refused names are not literal folder names"
	case "|$m|" in *'|[dD][eE][lL][eE][tT][eE][dD]|'*) ;; *) refuse "$3: rule B no longer refuses deleted/" ;; esac
	printf '%s' "$m"
}
prefix_of() { # prefix_of <copy> <envelope start> <source>
	p=$(between "$1" "$2" '/(?:[^/]+/)*svg/')
	printf '%s\n' "$p" | LC_ALL=C grep -Eqx "$MEDIA_DIR(/$FOLDER_NAME)+" ||
		refuse "$3: the SVG envelope prefix is not a literal path under /dedalo/$MEDIA_DIR/"
	case "$p" in *'/\.'*) refuse "$3: the SVG envelope prefix names a hidden folder" ;; esac
	printf '%s' "$p"
}

# THE ADDON GRAMMAR (Apache, owner ruling RCX-245) — the SAME closed grammar as the engine's
# addonLineRefusal / validateHtaccessAddons (src/core/media/protection.ts): one corpus is
# judged by both and the verdicts must agree (media_rules_copy_native, lockstep). Tokens are
# Apache's split (a "…" token with \-escapes, or a bare run) — and is Apache's ONLY because
# everything Apache reads otherwise is refused first (RCZ-044/064, as the engine does): a line
# ending in \ (Apache joins it with the next, comments included), a single quote, a quote
# inside a word or unterminated, a backslash before a blank or a quote (an escape to Apache),
# a Header value with % or expr=. A directive matches exactly.
# The ONE deliberate difference, the strict side: a byte >= 0x80 outside a comment line is
# refused here (the engine reads Unicode whitespace; root reads bytes).
# addon_refusal <addons file> — prints `<line>: <why>` for the first refused line (or a NUL
# byte, or the unbalanced <IfModule> nesting); prints nothing for an accepted set.
# BEGIN addon grammar
addon_refusal() {
	# shellcheck disable=SC2094 # both ends only READ the file: nothing in the pipeline writes it
	if ! LC_ALL=C tr -d '\000' < "$1" | cmp -s - "$1"; then
		echo "a NUL byte"
		return 0
	fi
	LC_ALL=C awk -v sq="'" '
		BEGIN { dangling = "a RewriteCond with no RewriteRule after it" }
		# -1 when Apache would split the line otherwise (RCZ-064): an unterminated quote, a
		# quote inside a word, a quoted word not followed by a blank.
		function tokenize(s,   n, i, c, j, q) {
			n = 0; i = 1
			while (i <= length(s)) {
				c = substr(s, i, 1)
				if (c == " " || c == "\t") { i++; continue }
				if (c == "\"") {
					j = i + 1; q = 0
					while (j <= length(s)) {
						c = substr(s, j, 1)
						if (c == "\\" && j < length(s)) { j += 2; continue }
						if (c == "\"") { q = 1; break }
						j++
					}
					if (!q) return -1
					c = substr(s, j + 1, 1)
					if (c != "" && c != " " && c != "\t") return -1
					tok[++n] = substr(s, i, j - i + 1); i = j + 1; continue
				}
				j = i
				while (j <= length(s)) { c = substr(s, j, 1); if (c == " " || c == "\t" || c == "\"") break; j++ }
				if (c == "\"" && j <= length(s)) return -1
				tok[++n] = substr(s, i, j - i); i = j
			}
			return n
		}
		function inset(v, list) { return index(" " list " ", " " v " ") > 0 }
		function pattern_ok(t,   b) {
			if (t == "") return 0
			b = t
			if (substr(b, 1, 1) == "\"") b = substr(b, 2, length(b) - 2)
			if (substr(b, 1, 1) == "!") b = substr(b, 2)
			return b != "" && substr(b, 1, 1) != "-"
		}
		function env_ok(name) { return name ~ /^DEDALO_[A-Z0-9_]+$/ }
		function rewrite_rule(n) {
			if (!pattern_ok(n >= 2 ? tok[2] : "")) return "a RewriteRule without a regex pattern"
			if (n < 3 || tok[3] != "-") return "a RewriteRule substitution other than -"
			if (n != 4 || !inset(tok[4], "[L] [R=404,L]")) return "RewriteRule flags other than [L] or [R=404,L]"
			return ""
		}
		function rewrite_cond(n) {
			if (n < 2 || !inset(tok[2], "%{HTTP_COOKIE} %{HTTP_REFERER} %{HTTP_USER_AGENT} %{REMOTE_ADDR} %{REQUEST_URI} %{QUERY_STRING}")) return "a RewriteCond test string outside the fixed variables"
			if (!pattern_ok(n >= 3 ? tok[3] : "")) return "a RewriteCond file/integer test (or no pattern)"
			if (n > 4 || (n == 4 && !inset(tok[4], "[NC] [OR] [NC,OR] [OR,NC]"))) return "RewriteCond flags other than [NC] [OR] [NC,OR] [OR,NC]"
			return ""
		}
		function set_env_if(n,   a) {
			if (n < 2 || !inset(tok[2], "Origin Referer Host Remote_Addr Request_URI Request_Method")) return "a SetEnvIf attribute outside the fixed attributes"
			if (!pattern_ok(n >= 3 ? tok[3] : "")) return "a SetEnvIf without a regex pattern"
			a = n >= 4 ? tok[4] : ""
			sub(/^!/, "", a); sub(/=.*/, "", a)
			if (n > 4 || !env_ok(a)) return "a SetEnvIf that sets anything but one DEDALO_* variable"
			return ""
		}
		function header(n,   k, action, name, value, cond, v) {
			k = 2
			if (n >= 2 && (tok[2] == "always" || tok[2] == "onsuccess")) k = 3
			action = n >= k ? tok[k] : ""; name = n >= k + 1 ? tok[k + 1] : ""
			if (!inset(action, "set append merge add setifempty unset")) return "a Header action outside set|append|merge|add|setifempty|unset"
			if (!inset(tolower(name), "access-control-allow-origin access-control-allow-credentials access-control-allow-methods access-control-allow-headers access-control-expose-headers access-control-max-age timing-allow-origin vary cache-control")) return "a Header name outside the CORS/caching names"
			if (action == "unset") { cond = n >= k + 2 ? tok[k + 2] : ""; if (n > k + 2) return "a Header with extra arguments" }
			else {
				if (n < k + 2) return "a Header without a value"
				v = tok[k + 2]; if (substr(v, 1, 1) == "\"") v = substr(v, 2)
				if (tolower(substr(v, 1, 5)) == "expr=") return "a Header expr= value"
				gsub(/%[{]DEDALO_[A-Z0-9_]+[}]e/, "", v)
				if (index(v, "%") > 0) return "a Header % format specifier other than %{DEDALO_*}e"
				cond = n >= k + 3 ? tok[k + 3] : ""
				if (n > k + 3) return "a Header with extra arguments"
			}
			if (cond != "") {
				if (substr(cond, 1, 4) != "env=") return "a Header condition other than env=[!]DEDALO_*"
				cond = substr(cond, 5); sub(/^!/, "", cond)
				if (!env_ok(cond)) return "a Header condition other than env=[!]DEDALO_*"
			}
			return ""
		}
		function if_module(n,   m) {
			m = n == 2 ? tok[2] : ""
			if (n != 2 || substr(m, length(m), 1) != ">") return "an <IfModule> outside mod_headers.c mod_setenvif.c mod_rewrite.c"
			m = substr(m, 1, length(m) - 1)
			return inset(m, "mod_headers.c mod_setenvif.c mod_rewrite.c") ? "" : "an <IfModule> outside mod_headers.c mod_setenvif.c mod_rewrite.c"
		}
		function add_handler(n,   i) {
			if (n < 3 || tok[2] != "default-handler") return "an AddHandler other than default-handler .<ext>..."
			for (i = 3; i <= n; i++) if (tok[i] !~ /^\.[A-Za-z0-9]+$/) return "an AddHandler other than default-handler .<ext>..."
			return ""
		}
		function judge(line,   t, n, d) {
			if (line ~ /[\001-\010\012-\037\177]/) return "a control character"
			if (index(line, "${") > 0) return "a ${...} define expansion"
			if (line ~ /\\[ \t]*$/) return "a line ending in a backslash (Apache joins it with the next)"
			t = line; sub(/^[ \t]+/, "", t); sub(/[ \t]+$/, "", t)
			if (t == "" || substr(t, 1, 1) == "#") return ""
			if (t ~ /[\200-\377]/) return "a non-ASCII byte outside a comment"
			if (index(t, sq) > 0) return "a single quote (Apache reads a quoted word)"
			if (t ~ /\\[ \t"]/) return "a backslash before a blank or a quote (Apache reads it as an escape)"
			split("", tok); n = tokenize(t); d = tok[1]
			if (n < 0) return "a quote inside a word, or an unterminated quote"
			# a RewriteCond waits for the RewriteRule of its own block: still open at an <IfModule>
			# boundary or at the end, Apache would hand it to the rule after the addons, the deny
			if (cond && (d == "<IfModule" || d == "</IfModule>")) return dangling
			if (d == "RewriteRule") { cond = 0; return rewrite_rule(n) }
			if (d == "RewriteCond") { cond = 1; return rewrite_cond(n) }
			if (d == "SetEnvIf") return set_env_if(n)
			if (d == "Header") return header(n)
			if (d == "<IfModule") { depth++; return if_module(n) }
			if (d == "</IfModule>") { if (--depth < 0) return "a </IfModule> with no <IfModule>"; return n == 1 ? "" : "a malformed </IfModule>" }
			if (d == "AddHandler") return add_handler(n)
			return "the directive outside RewriteRule AddHandler RewriteCond SetEnvIf Header <IfModule </IfModule>"
		}
		{ why = judge($0); if (why != "") { print NR ": " why; bad = 1; exit } }
		END { if (!bad && (depth != 0 || cond)) print "end: " (cond ? dangling : "an <IfModule> that is never closed") }' "$1"
}
# END addon grammar

# addons_of <copy> <addons out> — the MEDIA_HTACCESS_ADDONS block (its trailing blank line dropped).
addons_of() {
	LC_ALL=C awk '
		$0 == "# MEDIA_HTACCESS_ADDONS (from config)" { on = 1; next }
		on && index($0, "# End of MEDIA_HTACCESS_ADDONS.") == 1 { exit }
		on { lines[n++] = $0 }
		END { if (n > 0 && lines[n - 1] == "") n--; for (i = 0; i < n; i++) print lines[i] }' "$1" > "$2"
}

# match_any <copy> <out> <candidates…> — the first candidate whose render equals the copy.
match_any() {
	copy=$1; out=$2; shift 2
	for candidate in "$@"; do
		render "$candidate" "$WORK/render.$candidate"
		if cmp -s "$WORK/render.$candidate" "$copy"; then
			cp "$WORK/render.$candidate" "$out"
			return 0
		fi
	done
	return 1
}

export DD_ROOT="$ROOT" DD_MEDIADIR="$MEDIA_DIR" DD_HASH="" DD_QUALITIES="" DD_PREFIX=""
DEFAULT_TYPEFOLDERS=$(template default_typefolders) || refuse "no template default_typefolders in this script"
DEFAULT_MASTERS=$(template default_masters) || refuse "no template default_masters in this script"
export DD_TYPEFOLDERS="$DEFAULT_TYPEFOLDERS" DD_MASTERS="$DEFAULT_MASTERS"
export DD_ADDONS_FILE="$WORK/addons"
: > "$WORK/addons"

# The default SVG envelope prefix (the engine's default image folder) of an ABSENT file.
DEFAULT_PREFIX="$MEDIA_DIR/image"

# server_copy <out> — root's render of the server-scope rules (nginx) or the .htaccess (Apache).
server_copy() {
	out=$1
	src="$SOURCE/$SERVER_FILE"
	if [ "$CLOSED" = 1 ]; then
		export DD_HASH="$ZERO_HASH"
		render "${SERVER_KIND}_private" "$out"
		return 0
	fi
	if ! take "$src" "$WORK/server.source"; then
		[ "$REQUIRE_SOURCE" = 0 ] || refuse "$src is absent — a booted engine writes it in every mode, so the media volume is not reachable or the file was lost; the previous copies stay (start the engine with the media tree mounted, then run this again)"
		export DD_HASH="$ZERO_HASH" DD_PREFIX="$DEFAULT_PREFIX"
		render "${SERVER_KIND}_off" "$out"
		echo "dedalo-media-rules: $src is absent — the OFF rules (hardening, no access gate) rendered"
		return 0
	fi
	DD_HASH=$(hash_of "$WORK/server.source" "$src") || exit 1
	if [ "$APACHE" = 1 ]; then
		DD_QUALITIES=$(qualities_of "$WORK/server.source" apache_publication "$src") || exit 1
		export DD_QUALITIES
		DD_TYPEFOLDERS=$(typefolders_of "$WORK/server.source" apache_private "$src") || exit 1
		export DD_TYPEFOLDERS
		DD_MASTERS=$(masters_of "$WORK/server.source" apache_publication "$src") || exit 1
		DD_PREFIX=$(prefix_of "$WORK/server.source" 'm#^/dedalo/' "$src") || exit 1
		addons_of "$WORK/server.source" "$WORK/addons"
		bad=$(addon_refusal "$WORK/addons")
		[ -z "$bad" ] || refuse "$src: MEDIA_HTACCESS_ADDONS is outside the closed grammar (line $bad) — the engine refuses the same set (MEDIA_HTACCESS_ADDONS, docs: media_protection)"
		set -- apache_off apache_private apache_private_addons apache_publication apache_publication_addons
	else
		DD_QUALITIES=$(qualities_of "$WORK/server.source" nginx_publication "$src") || exit 1
		export DD_QUALITIES
		DD_TYPEFOLDERS=$(typefolders_of "$WORK/server.source" nginx_private "$src") || exit 1
		export DD_TYPEFOLDERS
		DD_MASTERS=$(masters_of "$WORK/server.source" nginx_publication "$src") || exit 1
		set -- nginx_off nginx_private nginx_publication
	fi
	export DD_HASH DD_QUALITIES DD_PREFIX DD_TYPEFOLDERS DD_MASTERS
	match_any "$WORK/server.source" "$out" "$@" ||
		refuse "$src is not this release's media rules (byte for byte, holes aside) — regenerate it with this release (log in once, or restart the engine)"
}

# map_copy <out> — root's render of the host-wide nginx map (RCX-248).
map_copy() {
	src="$SOURCE/$MAP_FILE"
	if [ "$CLOSED" = 1 ]; then
		export DD_HASH="$ZERO_HASH" DD_PREFIX="$DEFAULT_PREFIX"
		render nginx_map "$1"
		return 0
	fi
	if ! take "$src" "$WORK/map.source"; then
		[ "$REQUIRE_SOURCE" = 0 ] || refuse "$src is absent — a booted engine writes it in every mode; the previous copies stay"
		export DD_HASH="$ZERO_HASH" DD_PREFIX="$DEFAULT_PREFIX"
		render nginx_map "$1"
		echo "dedalo-media-rules: $src is absent — the default map rendered"
		return 0
	fi
	DD_HASH=$(hash_of "$WORK/map.source" "$src") || exit 1
	DD_PREFIX=$(prefix_of "$WORK/map.source" '"~*^/dedalo/' "$src") || exit 1
	export DD_HASH DD_PREFIX
	match_any "$WORK/map.source" "$1" nginx_map ||
		refuse "$src is not this release's media map (only the config-hash and the media URL prefix may differ — regenerate it with this release, or keep same-host instances at one release)"
}

server_copy "$WORK/media_protection.conf"
[ "$APACHE" = 1 ] || map_copy "$WORK/media_protection_map.conf"

[ -L "$DEST" ] && refuse "$DEST is a symbolic link"
# Folder and copies are world-readable, whatever umask root has (077 above): an Apache
# instance's backend reads them as its own account. They hold the rules' paths, no secret.
(umask 022 && mkdir -p "$DEST") || refuse "cannot create $DEST"
chmod 0755 "$DEST"

# Keep the previous copies (a failed test puts them back; a copy that was absent is removed).
for name in $COPIES; do
	if [ -f "$DEST/$name" ]; then cp -p "$DEST/$name" "$WORK/$name.previous"; fi
done

# place <from> <name> — THE one door into $DEST: beside (with the mode and owner of
# <from>: the umask decides neither), fsync, rename,
# fsync the directory (GNU `sync FILE`; elsewhere a plain sync). A crash never
# leaves a renamed but EMPTY include (XFS has no rename-flush heuristic): an empty
# Apache copy is a media <Directory> with no gate (review C7a round 3 #3).
# A production host is Linux (GNU coreutils `sync FILE` fsyncs that file); a BSD
# `sync` ignores its arguments and flushes the WHOLE machine, so off GNU (the
# developer's machine, where the gate runs — never a supported host) none is issued.
GNU_SYNC=0
sync --version 2>/dev/null | grep -q GNU && GNU_SYNC=1
durable() { [ "$GNU_SYNC" = 0 ] || sync "$1"; }
place() {
	cp -p "$1" "$DEST/.$2.new" || return 1
	durable "$DEST/.$2.new"
	mv -f "$DEST/.$2.new" "$DEST/$2" || return 1
	durable "$DEST"
}
install_copy() { # install_copy <name> — atomic and durable (place)
	chmod 0644 "$WORK/$1" && place "$WORK/$1" "$1"
}
# The ONE way back, for a failed install and a failed test alike: every copy is put
# back as it was (a copy that was absent is removed) and no `.new` is left, so the
# pair is never half new, half old (review: a failed SECOND install left the first
# new copy beside the old map while saying nothing was installed).
restore_previous() {
	for name in $COPIES; do
		rm -f "$DEST/.$name.new" 2>/dev/null
		if [ -f "$WORK/$name.previous" ]; then
			# the install's own door (place): a reader (another instance's
			# reload) or a crash never sees a torn or empty include
			place "$WORK/$name.previous" "$name"
		else
			rm -f "$DEST/$name"
		fi
	done
}
for name in $COPIES; do
	install_copy "$name" || {
		restore_previous
		refuse "cannot install $DEST/$name (the previous copies are back)"
	}
done
if [ "$CLOSED" = 1 ]; then
	echo "dedalo-media-rules: $DEST/{$(printf '%s' "$COPIES" | tr ' ' ',')} are this release's PRIVATE gate"
else
	echo "dedalo-media-rules: $DEST/{$(printf '%s' "$COPIES" | tr ' ' ',')} rendered from $SOURCE (byte-equal to this release's rules)"
fi

[ -n "$WEB_BIN" ] || exit 0

# bounded <command…> — under a 60 s bound where `timeout` exists (review C7a R3 #10):
# a test or reload that hangs is ended HERE, so a failed test still puts the
# previous copies back — the caller's own bound (120 s, a SIGKILL of the whole
# group) would end this script before restore_previous, leaving untested copies
# for the next reload of the web server to load.
bounded() {
	if command -v timeout >/dev/null 2>&1; then timeout 60 "$@"; else "$@"; fi
}
web_test() {
	if [ -n "$CONFIG" ]; then bounded "$WEB_BIN" -t -f "$CONFIG"; else bounded "$WEB_BIN" -t; fi
}
if [ -n "$CONFIG" ] && [ -n "$SERVICE" ] && ! systemctl is-active --quiet "$SERVICE"; then
	echo "dedalo-media-rules: $SERVICE is not running — not tested here (its runtime dir exists only while it runs) and not reloaded; its next start tests the copies (ExecStartPre): systemctl start $SERVICE" >&2
	exit 0
fi
if ! web_test >&2; then
	restore_previous
	echo "dedalo-media-rules: the web server configuration test FAILED (or did not finish) — the previous copies are back; nothing reloaded" >&2
	exit 1
fi
[ -n "$SERVICE" ] || exit 0
# nginx can refuse, at the reload, a configuration its own test passed: "reloaded" is said
# only when it runs on it (nginx_takes). Apache is not judged.
if [ "$APACHE" = 1 ]; then
	bounded systemctl reload "$SERVICE"
else
	nginx_takes "$SERVICE" bounded systemctl reload "$SERVICE"
fi || {
	echo "dedalo-media-rules: reload of $SERVICE failed (or did not finish, or was not taken: above); the tested copies are in place" >&2
	exit 1
}
echo "dedalo-media-rules: $SERVICE reloaded"
