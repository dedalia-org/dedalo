# Dédalo v7 — SIMPLE nginx configuration WITH TLS (no media access control).
#
# TEMPLATE — not used directly. `install.sh` substitutes the three @@…@@ markers
# and writes deploy/nginx.simple.generated.conf, which docker-compose.simple.yml
# mounts. Edit this file to change every future generation; edit the generated
# one for a one-off (it is overwritten on the next install).
#
#   @@SERVER_NAME@@   the domain, or `_` for "any name" (local-CA / IP access)
#   @@SSL_CERT@@      full-chain certificate path, as seen INSIDE the container
#   @@SSL_KEY@@       private key path, as seen INSIDE the container
#
# Differs from deploy/nginx.conf (the full stack) in exactly one way: media is
# served OPENLY by the block below instead of through the engine-generated access
# rules. No per-record and no per-project checks — anyone who can reach this
# server reads every media file. TLS protects it in transit; it does not gate it.
#
# THE ROOT RULE: the media location carries no root/alias of its own, so the
# server `root` MUST satisfy
#     <root> + /dedalo/<DEDALO_MEDIA_DIR>/…  ==  MEDIA_PATH/…
# With MEDIA_PATH=/srv/dedalo/media and media dir 'media', that is `root /srv;`.

# ---------------------------------------------------------------------------
# REQUEST-RATE CEILING ON THE API DOOR (audit 2026-08-26 SEC-21).
#
# The engine's own login throttle is keyed by username and by (username, IP), so
# a caller that ROTATES the username minted a fresh bucket on every request, and
# nothing here bounded the RATE at all: with the 300m body limit this file used to allow,
# ONE unauthenticated client could keep the engine writing megabytes of audit
# rows for as long as it liked (measured 67 MB stored from a single request).
# The engine now bounds the payload and adds a source-global login bucket; this
# is the hop in front of it, and it is the one that costs the engine nothing.
#
# 20 r/s sustained with a burst of 40, per SOURCE ADDRESS, released as fast as
# nginx can (`nodelay`) so a legitimate page — which fans out into a dozen
# parallel component reads — is never delayed, only a flood is refused. 10 MB of
# shared state holds ~160k addresses.
#
# A multipart upload (each chunk of one — the server-scope rewrite sends every
# multipart API request to /__dedalo_upload/) counts against its OWN zone instead
# — 100 r/s, burst 100 — because the client sends up to
# DEDALO_UPLOAD_SERVICE_MAX_CONCURRENT (50) at once: under the API's burst of 40 a
# large upload lost chunks to 503. Each location limits by ONE zone, both keyed by
# the source address, so every request is counted whatever headers it carries (a
# key taken from a client header — Content-Range — let any API request out of the
# API zone: RCY-427).
#
# It sits in the `http` context, beside `upstream`, because that is the only
# context `limit_req_zone` is valid in; the `limit_req` that USES it is on the
# API location.
# ---------------------------------------------------------------------------
limit_req_zone $binary_remote_addr zone=dedalo_api:10m rate=20r/s;
limit_req_zone $binary_remote_addr zone=dedalo_upload:10m rate=100r/s;

upstream dedalo_ts {
	server unix:/run/dedalo/dedalo_ts.sock;
}

# --- Port 80: ACME challenges, and a redirect for everything else ------------
# The challenge location must stay on plain HTTP and must NOT redirect: that is
# how Let's Encrypt proves you still control the domain at every renewal. It is
# harmless in the other TLS modes — the directory is simply always empty.
server {
	listen 80;
	listen [::]:80;
	server_name @@SERVER_NAME@@;
	disable_symlinks if_not_owner;   # the challenge root serves files too (RCX-085)

	location /.well-known/acme-challenge/ {
		root /var/www/certbot;
	}

	location / {
		return 301 https://$host$request_uri;
	}
}

server {
	listen 443 ssl;
	listen [::]:443 ssl;
	http2 on;                       # multiplexes the 36-module client boot graph
	server_name @@SERVER_NAME@@;

	ssl_certificate     @@SSL_CERT@@;
	ssl_certificate_key @@SSL_KEY@@;
	ssl_protocols       TLSv1.2 TLSv1.3;
	ssl_prefer_server_ciphers off;
	ssl_session_cache   shared:SSL:10m;
	ssl_session_timeout 1d;

	# See THE ROOT RULE above.
	root /srv;
	# The engine user writes the media volume: a link it plants to a file it does
	# not own (another tree's media, this container's TLS key) is refused, while the
	# client volume's own release link still resolves (RCX-085, RCY-187). Same line
	# as the installer's sites (src/core/install/host/web/nginx.ts NGINX_SYMLINK_POLICY).
	disable_symlinks if_not_owner;

	# Request bodies (body_limits.ts): 9m everywhere = the engine's
	# authenticated API JSON cap (SERVER_MAX_JSON_BODY_AUTH_BYTES) + headroom; an API
	# multipart upload is moved to /__dedalo_upload/ (SERVER_MAX_BODY_BYTES + headroom).
	client_max_body_size 9m;
	if ($http_content_type ~* "^multipart/form-data") {
		rewrite ^/(api/v1/|dedalo/core/api/)(.*)$ /__dedalo_upload/$1$2 last;
	}

	add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
	add_header X-Content-Type-Options    "nosniff"    always;
	add_header X-Frame-Options           "SAMEORIGIN" always;
	add_header Referrer-Policy           "strict-origin-when-cross-origin" always;

	# --- Media: SERVED OPENLY ------------------------------------------------
	# deploy/nginx.conf `include`s root's copy of the engine-generated rules here instead.
	# This block is their replacement, and it enforces nothing.
	location /dedalo/media/ {
		# No `alias`: the root rule above already resolves this to MEDIA_PATH.
		# A stat() cache would delay a deletion taking effect. Keep it off.
		open_file_cache off;
	}

	# --- Liveness probe → the Bun socket -------------------------------------
	location = /health {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
	}

	# --- API + dynamic routes → the Bun socket -------------------------------
	# A regex location beats every prefix location, so this keeps precedence over
	# the /dedalo/ static alias.
	location ~ ^/(api/v1/|dedalo/core/api/) {
		# The rate ceiling declared at the top of this file. `nodelay` releases
		# the burst immediately: a page load is a burst by nature.
		limit_req zone=dedalo_api burst=40 nodelay;
		# Stream the request body to the engine (RCY-197): buffered, nginx would store
		# up to the location's body limit in client_body_temp BEFORE the engine could
		# refuse it on its headers (anonymous: 404 / 64 KiB).
		proxy_request_buffering off;
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host              $host;
		proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		# >= SERVER_IDLE_TIMEOUT_S (255). A lower value kills slow exports,
		# long searches and tool actions one hop before the engine would.
		proxy_read_timeout 300s;
		proxy_send_timeout 300s;
		# SSE + NDJSON streaming (assistant chat, diffusion, export).
		proxy_buffering off;
	}

	# --- API multipart upload (one chunk) → the Bun socket --------------------
	# Reached only through the server-scope rewrite above; the original path is
	# restored before proxying. Its own, larger body limit (body_limits.ts).
	location ^~ /__dedalo_upload/ {
		internal;
		client_max_body_size 288m;
		rewrite ^/__dedalo_upload(/.*)$ $1 break;
		limit_req zone=dedalo_upload burst=100 nodelay;
		# Stream the request body to the engine (RCY-197): buffered, nginx would store
		# up to the location's body limit in client_body_temp BEFORE the engine could
		# refuse it on its headers (anonymous: 404 / 64 KiB).
		proxy_request_buffering off;
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host              $host;
		proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		proxy_read_timeout 300s;
		proxy_send_timeout 300s;
		proxy_buffering off;
	}

	# --- Dynamic routes that live UNDER /dedalo/ but are NOT static files ----
	location /dedalo/lib/ {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
	}
	location /dedalo/tools/ {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
	}
	location /dedalo/core/tools_common/ {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
	}
	location = /dedalo/core/component_text_area/tag/ {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
	}
	location /dedalo/install/import/ontology/ {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
	}

	# Code-master release archives — only if this instance is a code master
	# (IS_A_CODE_SERVER=true). This is the URL the update manifest ADVERTISES to
	# remote installs; unrouted, every code update dies on a 404 from the client
	# alias below. Harmless otherwise: the engine 404s.
	location /dedalo/install/code/ {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
	}

	# Install-seed build downloads (maintenance-area session-gated).
	location /dedalo/install/seed_build/ {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
	}

	# Hierarchy export downloads (admin-session-gated).
	location /dedalo/install/import/hierarchy/ {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
	}

	# The local AI model store — ONNX weights the BROWSER fetches from the page
	# origin (transformers.js `env.remoteHost`). Served from the private dir, so
	# no client subtree answers it.
	location /dedalo/ai_models/ {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
	}

	# Staged-upload previews (the browser shows the file it just uploaded, before
	# the record is saved). Session-gated and owner-scoped by the engine.
	location /dedalo/upload_tmp/ {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
	}

	# tool_export's built files (csv/xlsx/ods/html/ndjson/media zip) — owner-only,
	# session-gated by the engine, 404 for anyone else. Multi-GB files: stream them
	# (no buffering to proxy temp files, which caps at proxy_max_temp_file_size).
	location /dedalo/export/artifact/ {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_buffering off;
	}

	# --- Entry points --------------------------------------------------------
	location = /dedalo      { return 302 /dedalo/core/page/; }
	location = /dedalo/     { return 302 /dedalo/core/page/; }
	location = /dedalo/core { return 302 /dedalo/core/page/; }
	location = /dedalo/core/ { return 302 /dedalo/core/page/; }

	# --- The app page and every HTML document → the engine ------------------
	# The engine serves them with its Content-Security-Policy (APP_CSP — the XSS-02
	# control; RCY-057): served from the alias below they would carry none. The same
	# pattern as the installer's sites (src/core/install/host/web/site.ts
	# enginePagePattern); the media folder stays the web server's.
	location ~ "^/dedalo/(?!media/)(?:[^/]+/)*(?:[^/]*\.x?html?)?$" {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
	}

	# --- Client static files -------------------------------------------------
	# nginx does not inherit a server-level add_header into a location that declares
	# its own (Cache-Control): each repeats the security set (RCY-188).
	# The client tree is served IN PLACE (not content-hashed), so text assets
	# must revalidate — never mark them immutable.
	location /dedalo/ {
		alias /opt/dedalo/master_dedalo/client/dedalo/;
		etag on;
		add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
		add_header X-Content-Type-Options "nosniff" always;
		add_header X-Frame-Options "SAMEORIGIN" always;
		add_header Referrer-Policy "strict-origin-when-cross-origin" always;
		add_header Cache-Control "no-cache";
		gzip on;
		gzip_types text/css application/javascript application/json image/svg+xml;
		gzip_min_length 1024;

		location ~* \.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf)$ {
			add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
			add_header X-Content-Type-Options "nosniff" always;
			add_header X-Frame-Options "SAMEORIGIN" always;
			add_header Referrer-Policy "strict-origin-when-cross-origin" always;
			add_header Cache-Control "public, max-age=3600";
		}
	}

	location = / { return 302 /dedalo/core/page/; }
	location   / { return 404; }
}
