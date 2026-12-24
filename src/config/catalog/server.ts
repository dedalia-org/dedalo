/**
 * CONFIG CATALOG — domain: server
 *
 * GENERATED SCAFFOLD (probe_emit_catalog.ts). Hand-edit from here on.
 */

import type { CatalogEntry } from '../catalog_types.ts';

export const SERVER_KEYS = {
	DEDALO_SUPERVISED: {
		// Read as the literal string `'true'` from the PROCESS environment only
		// (src/core/update/supervision.ts); anything else, including unset, is
		// "not supervised". type:'string' because a 'bool' would imply a default
		// and a .env reading, and this key has neither.
		type: 'string',
		scope: 'operator',
		// Operator-facing (the manual documents it), but install/sample.env must not
		// offer a `#DEDALO_SUPERVISED=` line: ../private/.env is the one place it is
		// ignored, and the installer copies the template there as the key census.
		processEnvironmentOnly: true,
		default: undefined,
		heading: 'Declaring that a process supervisor is present',
		typeLabel: 'true',
		typeSuffix: '(process environment only; unset = not supervised)',
		doc: `A code update replaces the installation tree and then exits the server process, so that
it comes back up running the new code. That only works if **something restarts it**. To
avoid taking the server down for good, the update refuses to run unless the process was
started with \`DEDALO_SUPERVISED=true\`.

The key is **declared by the process manager that restarts the server**, never written into
the configuration file. Every shipped runtime definition already carries it: the reference
systemd unit (\`Environment=DEDALO_SUPERVISED=true\`), the Docker Compose stacks
(\`environment:\`), and the \`start:supervised\`, \`dev\` and \`dev:server\` scripts, which
relaunch the server when it asks for a restart. A unit or stack you wrote yourself needs the
same line.

A value in \`../private/.env\` is **ignored**: that file is read by every launch method,
including \`bun run start\`, which is deliberately unsupervised — nothing relaunches it. The
refusal names the ignored line when it finds one. Nor is supervision guessed from the service
manager's own variables: those are inherited by every process started under it, terminal
shells included.

Declaring \`true\` on a process that nothing restarts is the one dangerous mistake here:
the update will swap the code, exit, and the server will stay down until you start it
by hand.

\`\`\`bash
# systemd unit, [Service] section:   Environment=DEDALO_SUPERVISED=true
# compose service, environment: map: DEDALO_SUPERVISED: "true"
# inside a shell loop that relaunches the server when it exits:
DEDALO_SUPERVISED=true bun run src/server.ts
\`\`\``,
	},
	DEDALO_SMOKE_BOOT: {
		// Read as the literal string `'true'` (anything else, including unset, is
		// "not a smoke boot"), so type:'string' is right and a 'bool' LABEL would
		// be the same lie DEDALO_SUPERVISED's was.
		type: 'string',
		scope: 'environment',
		default: undefined,
		heading: 'Pre-swap boot check of a candidate code tree',
		typeLabel: 'true',
		typeSuffix: '(set by the updater; never by hand)',
		doc: `Set by the code updater on a CHILD process, never by an administrator.

Before a code update replaces the installation tree, it boots the downloaded tree once —
in place, in its quarantine directory — to prove the new release can actually start. That
child is spawned with this flag and a throwaway socket of its own.

Under the flag the server is **read-only by construction**: boot migrations, schedulers,
diffusion, watchers and media-tree provisioning are all skipped, and the process only binds
its socket and answers \`/health\` until it is asked to stop. If it never answers, the update
is refused and nothing is swapped.

Setting it by hand on the real server yields a process that serves \`/health\` and nothing
else — never do it. See \`engineering/PRODUCTION.md\` for the update pipeline.`,
	},
	DEDALO_SMOKE_PROCESSES_DIR: {
		// Read only under DEDALO_SMOKE_BOOT (src/core/media/processes_mount.ts
		// verifySmokeProcessesDirMount): the smoke child's own private dir is a
		// throwaway, so the updater names the LIVE processes dir explicitly.
		type: 'string',
		scope: 'environment',
		default: undefined,
		heading: 'Live media processes dir, for the pre-swap boot check',
		typeLabel: 'absolute path',
		typeSuffix: '(set by the updater; never by hand)',
		doc: `Set by the code updater on its pre-swap boot CHILD (see \`DEDALO_SMOKE_BOOT\`), never by an
administrator: the media processes directory the RUNNING installation uses.

The new release's real boot refuses a processes directory on an NFS mount that caches
lookups or attributes (\`engineering/PRODUCTION.md\` §8.1). The pre-swap boot reads the same
verdict on this directory — read only, nothing is created — so an update that would not start
is refused before the installation tree is replaced. Ignored outside that boot.`,
	},
	DEDALO_SMOKE_ENV_FILE: {
		// Read only under DEDALO_SMOKE_BOOT (src/config/env_retired_rename.ts
		// smokeVerdict): the smoke child's own private dir is a throwaway, so the
		// updater names the LIVE .env explicitly, for a read-only verdict.
		type: 'string',
		scope: 'environment',
		default: undefined,
		heading: 'Live private .env, for the pre-swap boot check',
		typeLabel: 'absolute path',
		typeSuffix: '(set by the updater; never by hand)',
		doc: `Set by the code updater on its pre-swap boot CHILD (see \`DEDALO_SMOKE_BOOT\`), never by an
administrator: the \`.env\` file the RUNNING installation reads.

A key RETIRED by a rename is renamed by the real boot of the new release (it appends the
new key's line, keeping the old one). The pre-swap boot reads this file — read only — to give
the same verdict: a retired key the real boot can rename is accepted, one it cannot (set in
the process environment, or an unwritable file) refuses the update before the installation
tree is replaced. Ignored outside that boot.`,
	},
	DEDALO_CLIENT_PUBLISH_DIR: {
		// Read from the PROCESS environment only (src/core/install/client_publish.ts):
		// it names a mount of the container the launcher built, which a value in
		// ../private/.env — a file that outlives every container — cannot know.
		type: 'string',
		scope: 'environment',
		default: undefined,
		heading: 'Directory the engine publishes its own client into',
		typeLabel: 'absolute path',
		typeSuffix: '(set by the container stack; unset = publish nothing)',
		doc: `Set by the container stacks, never by hand. At every start the engine copies the
client files of the code it is running into this directory and switches \`<dir>/dedalo\` to
the new copy in one step; the reverse proxy serves the client from there. The proxy therefore
always serves the client that belongs to the running engine — never the one from a checkout of
another version, which the engine would not understand.

Unset (every installation that is not a container): nothing is published, and the proxy serves
the client from the installation tree as before. Never set in a pre-swap boot check.`,
	},
	DEDALO_WRITABLE_ROOTS_MANIFEST: {
		// Written into the server's systemd drop-in by the production installer
		// (src/core/install/host/systemd/render.ts serverDropin); read at boot by
		// src/core/install/writable_roots.ts, never set by hand.
		type: 'string',
		scope: 'environment',
		default: undefined,
		heading: 'The manifest of the paths the service unit lets the engine write',
		typeLabel: 'absolute path',
		typeSuffix: '(set by the installer’s systemd drop-in; unset = no check)',
		doc: `Set by the production installer in the instance's systemd drop-in, never by hand. The
server unit runs with \`ProtectSystem=strict\`: the whole file system is read-only to the engine
except the roots the drop-in lists in \`ReadWritePaths=\` — the install folder, the backup
directory, the media root and the published client, the socket directories and the temp
directories. The installer writes that same list, derived from the install answers, into a small
JSON file beside the drop-in and names it here.

At boot the engine checks every path it is configured to write (the private directory,
\`MEDIA_PATH\`, \`DEDALO_BACKUP_DIR\`, the export artifacts, the ontology IO directory, the
client publish directory, the socket directory…) against that list and **refuses to start**
(exit 78, which the unit never restarts) when one lies outside it, naming the command that
re-renders the units from the install's plan. Without the check a path moved in \`.env\` to a
place the unit does not allow would fail at its first write, in the middle of an upload or a
backup. Unset (every installation that is not a production systemd instance): no check.`,
	},
	DEDALO_PROXY_BODY_LIMITS: {
		// Written by whoever renders the web server's body limits
		// (src/core/api/proxy_body_limits.ts PROXY_LIMITS_KEY): the production
		// installer's server drop-in, the container stacks' compose environment. Read by
		// check_config (area_maintenance/widgets/proxy_body_limits_check.ts). Empty = unset
		// (no check): a compose line with no value, and the gate's way to shadow the
		// ../private/.env fallback of readEnv.
		type: 'string',
		scope: 'environment',
		default: undefined,
		emptyIsUnset: true,
		heading: 'The request-body limits the web server in front was given',
		typeLabel: 'api=<bytes>,upload=<bytes>',
		typeSuffix: '(set by the installer’s systemd drop-in or the container stack; unset = no check)',
		doc: `Set by whoever wrote the web server's request-body limits, never by hand: the
production installer puts it in the instance's systemd drop-in, from the same values it wrote
into the site; the container stacks set it in their compose file to the limits their nginx
files carry. It records those two limits in bytes — \`api\`, every request but an API upload,
and \`upload\`, one API multipart upload chunk.

The engine derives the limits the web server NEEDS from its own caps
(\`SERVER_MAX_JSON_BODY_AUTH_BYTES\` and \`SERVER_MAX_BODY_BYTES\`, each plus an eighth, at
least 1 MiB, rounded up to whole MiB) and the Maintenance **Check config** card reports an
error when they differ from this record: a cap raised after the site was written means the
web server refuses, with a bare 413, bodies the engine would accept. Raise the web server's
limit to the value the error names, then this record with it — on a production instance both
at once with the installer's \`--refresh-units\` (the site, this drop-in record and the install
record re-rendered from \`private/.env\`; then restart the instance), on the full Docker stack
by setting \`DEDALO_PROXY_BODY_LIMITS\` in \`.dedalo.env\` and running
\`./deploy/dedalo-image-update.sh --site\`, which renders the nginx site again with those limits
and restarts it. On a container stack that serves its own nginx file, set the same limits in that
file and in \`.dedalo.env\`, then recreate the stack. A host set up by hand carries it in
the server drop-in its Install by hand page writes (the defaults, like that page's site): raise
the site's limit and this line together, then \`systemctl daemon-reload\` and restart. A value
not in the \`api=<bytes>,upload=<bytes>\` form is reported too. Unset (an engine with no web
server in front: a developer checkout): no check.`,
	},
	DEDALO_CONTAINER_IMAGE: {
		// Read from the PROCESS environment only (src/core/update/image_source.ts):
		// the container stack declares the image it runs. Not DEDALO_IMAGE_*: that
		// prefix is the media-image configuration family.
		type: 'string',
		scope: 'environment',
		default: undefined,
		heading: 'Image repository this container runs',
		typeLabel: 'repository',
		typeSuffix: '(set by the container stack from .dedalo.env)',
		doc: `Set by the container stacks from the \`DEDALO_IMAGE\` line of \`.dedalo.env\`, never by
hand: the image repository (no tag) this engine runs — one of Dédalo's registries, a registry
of the operator's own, or \`localhost/dedalo\` for an image built on the Docker host. The
code-update panel shows it, and whether it is an official registry, next to the command that
updates the installation. A value that is not a repository reference is ignored.`,
	},
	DEDALO_CONTAINER_IMAGE_MODE: {
		// Read from the PROCESS environment only (src/core/update/image_source.ts).
		type: 'string',
		scope: 'environment',
		default: undefined,
		heading: 'How this container gets its image',
		typeLabel: 'pull | build',
		typeSuffix: '(set by the container stack from .dedalo.env)',
		doc: `Set by the container stacks from the \`DEDALO_IMAGE_MODE\` line of \`.dedalo.env\`, never
by hand: \`pull\` when updates pull a published image, \`build\` when the Docker host builds it
from its checkout. The code-update panel uses it to describe how an update will be fetched. Any
other value is ignored.`,
	},
	NODE_TLS_REJECT_UNAUTHORIZED: {
		type: 'string',
		scope: 'internal',
		default: undefined,
		heading: 'TLS verification switch (engine guard — never set it)',
		typeLabel: 'string',
		doc: `**Not a Dédalo setting: a runtime variable Dédalo defends against.** Setting it to \`0\`
turns OFF certificate verification for *every* outgoing connection the process makes —
ontology master servers, code-release downloads, external services — leaving them open to
interception.

The engine treats it as a hazard rather than an option: the ontology import **refuses to
run at all** while \`NODE_TLS_REJECT_UNAUTHORIZED=0\` is in the environment, and stops with
an explicit error.

If a server you must reach presents a private or self-signed certificate, trust its
authority instead of disabling verification — point \`NODE_EXTRA_CA_CERTS\` at the
certificate-authority bundle.`,
	},
	SERVER_IDLE_TIMEOUT_S: {
		type: 'number',
		timerUnit: 's',
		scope: 'operator',
		default: 255,
		clamp: { min: 1, max: 255 },
		heading: 'Defining the request idle timeout',
		typeLabel: 'int',
		doc: `How many seconds a request may stay idle before the engine drops the connection. It
applies to both listeners, and it is clamped to the range 1–255.

Default \`255\` (the maximum): deliberately generous, because the previous silent 10-second
default killed slow but perfectly legitimate work — large exports, wide searches, long tool
actions — in the middle of the handler.

Whatever you choose, **the web server in front must be at least as patient**: a reverse-proxy
read timeout shorter than your slowest legitimate request re-introduces exactly the same
failure one hop earlier (in nginx, \`proxy_read_timeout\`).

\`\`\`bash
SERVER_IDLE_TIMEOUT_S=255
\`\`\``,
	},
	SERVER_MAX_BODY_BYTES: {
		type: 'number',
		scope: 'operator',
		default: 256 * 1024 * 1024,
		clamp: { min: 1 },
		heading: 'Defining the maximum request body size',
		typeLabel: 'int',
		doc: `The ceiling, in bytes, on the body of any single request the engine accepts. Every body
is buffered whole in a long-lived process, so an unbounded one is a memory-exhaustion
hazard — this is the cap that bounds it.

Default \`268435456\` (256 MiB). With chunking on (the default) it does **not** limit the size
of a media file: the client uploads a large file in chunks, so a single request only ever
carries one chunk. The per-file limit is \`DEDALO_UPLOAD_MAX_SIZE_BYTES\`, and the chunk size
is \`DEDALO_UPLOAD_SERVICE_CHUNK_FILES\`. With chunking switched off
(\`DEDALO_UPLOAD_SERVICE_CHUNK_FILES=0\`) every file is one request, and this cap (and the web
server's upload limit) becomes the largest file anyone can upload.

Raise it only if a legitimate single request genuinely needs more. The web server has its own
limit on an upload request, which refuses it first if it is lower. The production installer writes the web server's limit
from the value in this instance's \`private/.env\` when it plans the install (its Review), so an
install over an instance that already sets it follows it. On a production instance, a value
raised AFTER the install has ONE path: run the installer's \`--refresh-units\` as root, which
re-renders the site, the server drop-in's \`DEDALO_PROXY_BODY_LIMITS\` and the install record
together from this \`private/.env\`, then restart the instance. A \`deploy/\` file or the Docker
stack's nginx site carries the default: the Maintenance **Check config** card then reports the
mismatch (\`DEDALO_PROXY_BODY_LIMITS\`) and names the web server limit to set — the new value
plus headroom (an eighth, at least 1 MiB, rounded up to whole MiB). On the full Docker stack, set
both limits in \`DEDALO_PROXY_BODY_LIMITS\` in \`.dedalo.env\` and run
\`./deploy/dedalo-image-update.sh --site\`, which renders the nginx site again and restarts it.

\`\`\`bash
SERVER_MAX_BODY_BYTES=268435456
\`\`\``,
	},
	SERVER_MAX_JSON_BODY_ANON_BYTES: {
		type: 'number',
		scope: 'operator',
		default: 64 * 1024,
		clamp: { min: 1024 },
		heading: 'Defining the maximum API body size for a caller without a session',
		typeLabel: 'int',
		doc: `The ceiling, in bytes, on the JSON body of an API request sent WITHOUT a live
session (the login form, the language picker, anything a visitor can reach). It is checked
before the body is read into memory and before it is parsed, so a large anonymous body costs
the server nothing: it is refused with \`request.body_too_large\`.

Default \`65536\` (64 KiB): a login carries a user name and a password, nothing more.
Lower it if you like; there is no legitimate reason to raise it.

\`\`\`bash
SERVER_MAX_JSON_BODY_ANON_BYTES=65536
\`\`\``,
	},
	SERVER_MAX_JSON_BODY_AUTH_BYTES: {
		type: 'number',
		scope: 'operator',
		default: 8 * 1024 * 1024,
		clamp: { min: 64 * 1024 },
		heading: 'Defining the maximum API body size for a logged-in user',
		typeLabel: 'int',
		doc: `The ceiling, in bytes, on the JSON body of an API request sent WITH a live session.
It is checked before the body is read into memory and before it is parsed; a larger body is
refused with \`request.body_too_large\`. Media uploads do not count against it: they travel
as multipart chunks, bounded by \`SERVER_MAX_BODY_BYTES\`.

Default \`8388608\` (8 MiB), far above any record save the client sends. Raise it only if a
legitimate save of one record genuinely needs more. The web server allows this value plus
headroom (9 MiB with the default) on every request that is not an upload, and refuses anything
larger before the engine sees it. The production installer writes the web server's limit
from the value in this instance's \`private/.env\` when it plans the install (its Review), so an
install over an instance that already sets it follows it. On a production instance, a value
raised AFTER the install has ONE path: run the installer's \`--refresh-units\` as root, which
re-renders the site, the server drop-in's \`DEDALO_PROXY_BODY_LIMITS\` and the install record
together from this \`private/.env\`, then restart the instance. A \`deploy/\` file or the Docker
stack's nginx site carries the default: the Maintenance **Check config** card then reports the
mismatch (\`DEDALO_PROXY_BODY_LIMITS\`) and names the web server limit to set — the new value
plus headroom (an eighth, at least 1 MiB, rounded up to whole MiB). On the full Docker stack, set
both limits in \`DEDALO_PROXY_BODY_LIMITS\` in \`.dedalo.env\` and run
\`./deploy/dedalo-image-update.sh --site\`, which renders the nginx site again and restarts it.

\`\`\`bash
SERVER_MAX_JSON_BODY_AUTH_BYTES=8388608
\`\`\``,
	},
	SERVER_JSON_BODY_READ_TIMEOUT_MS: {
		type: 'number',
		timerUnit: 'ms',
		scope: 'operator',
		default: 120_000,
		// max: one hour, inside setTimeout's 2^31-1 ms range (a larger delay fires at once).
		clamp: { min: 1000, max: 3_600_000 },
		heading: 'Defining how long an API request may take to send its body',
		typeLabel: 'int',
		doc: `The most time, in milliseconds, the server waits for the WHOLE JSON body of an API
request to arrive. A body still arriving after it is refused with \`request.body_timeout\`.
The server's idle timeout does not cover this: it restarts with every byte, so a client sending
one byte at a time could otherwise hold a connection open indefinitely. Media uploads do not
count against it: they travel as multipart chunks on their own path.

Default \`120000\` (2 minutes): the largest body a logged-in user may send
(\`SERVER_MAX_JSON_BODY_AUTH_BYTES\`, 8 MiB) arrives well within it on any working link.
Raise it only for installations reached over very slow connections; values are kept between
\`1000\` and \`3600000\` (one hour).

\`\`\`bash
SERVER_JSON_BODY_READ_TIMEOUT_MS=120000
\`\`\``,
	},
	SERVER_REQUEST_MAX_NODES: {
		type: 'number',
		scope: 'operator',
		default: 10_000,
		clamp: { min: 100 },
		heading: 'Defining how many values one API request may carry',
		typeLabel: 'int',
		doc: `The most JSON values (objects, arrays, numbers, strings…) one API request body may hold in
all. It is checked on the parsed body BEFORE the request is validated, so the cost of validating
a body is bounded by this number rather than by the body's size. A request past it is refused with \`request.budget_exceeded\` before any validation or
work runs, and the refusal names this key.

What it counts is the request's STRUCTURE (RCZ-211): the values a save carries in \`data\` and the
parameters inside \`options\` are checked for nesting depth only. Their size is bounded by the body
size limits (\`SERVER_MAX_JSON_BODY_AUTH_BYTES\`, \`SERVER_MAX_JSON_BODY_ANON_BYTES\`) and what the
engine does with them by \`SERVER_REQUEST_WORK_UNITS\`, so raising this key does not admit a larger
save.

Default \`10000\`: an ordinary read or save carries a few hundred.

\`\`\`bash
SERVER_REQUEST_MAX_NODES=10000
\`\`\``,
	},
	SERVER_REQUEST_MAX_DEPTH: {
		type: 'number',
		scope: 'operator',
		default: 64,
		clamp: { min: 8 },
		heading: 'Defining how deeply one API request may nest',
		typeLabel: 'int',
		doc: `The deepest nesting of objects and arrays one API request body may have (the body itself
is level 1). A request past it is refused with \`request.budget_exceeded\` before any validation or
work runs, and the refusal names this key.

Default \`64\`: real search filters nest a handful of levels.

\`\`\`bash
SERVER_REQUEST_MAX_DEPTH=64
\`\`\``,
	},
	SERVER_REQUEST_MAX_ARRAY: {
		type: 'number',
		scope: 'operator',
		default: 2000,
		clamp: { min: 16 },
		heading: 'Defining how many items one list in an API request may hold',
		typeLabel: 'int',
		doc: `The most items one list (and the most fields one object) in an API request body may hold:
a list of changes in a save, the columns of a read, the sections of a search. A request past it is refused with \`request.budget_exceeded\` before any validation or
work runs, and the refusal names this key.

What it counts is the request's STRUCTURE (RCZ-211): the values a save carries in \`data\` and the
parameters inside \`options\` are checked for nesting depth only. Their size is bounded by the body
size limits (\`SERVER_MAX_JSON_BODY_AUTH_BYTES\`, \`SERVER_MAX_JSON_BODY_ANON_BYTES\`) and what the
engine does with them by \`SERVER_REQUEST_WORK_UNITS\`, so raising this key does not admit a larger
save.

Default \`2000\`.

\`\`\`bash
SERVER_REQUEST_MAX_ARRAY=2000
\`\`\``,
	},
	SERVER_REQUEST_MAX_STRING_BYTES: {
		type: 'number',
		scope: 'operator',
		default: 4 * 1024 * 1024,
		clamp: { min: 64 * 1024 },
		heading: 'Defining how much text one API request may carry',
		typeLabel: 'int',
		doc: `The most text, in bytes, one API request body may carry across all its values and field
names together. The image attachments of the assistant and of identification by photograph are
not counted here: they have their own limits. A request past it is refused with \`request.budget_exceeded\` before any validation or
work runs, and the refusal names this key.

What it counts is the request's STRUCTURE (RCZ-211): the values a save carries in \`data\` and the
parameters inside \`options\` are checked for nesting depth only. Their size is bounded by the body
size limits (\`SERVER_MAX_JSON_BODY_AUTH_BYTES\`, \`SERVER_MAX_JSON_BODY_ANON_BYTES\`) and what the
engine does with them by \`SERVER_REQUEST_WORK_UNITS\`, so raising this key does not admit a larger
save.

Default \`4194304\` (4 MiB), far above the text of any record save.

\`\`\`bash
SERVER_REQUEST_MAX_STRING_BYTES=4194304
\`\`\``,
	},
	SERVER_REQUEST_WORK_UNITS: {
		type: 'number',
		scope: 'operator',
		default: 1_000_000,
		clamp: { min: 10_000 },
		heading: 'Defining how much work one API request may ask for',
		typeLabel: 'int',
		doc: `The work budget of one API request, in work units. Each step the engine takes over what a
request asked for — one column of one row, one change applied, one search condition checked —
costs a unit, and a costly step (building the configuration of a component) costs more. Each
step is charged just BEFORE it runs, as the request proceeds (RCZ-211, RCZ-262): a request
that asks for too much is refused with \`request.budget_exceeded\` at the first step past the
budget, instead of running for minutes, and the refusal names this key. It is not refused before
validation: the steps already taken have run. A save refuses inside its transaction, so its
writes roll back; a tool that commits in stages may have committed the stages before the
refusal.

Default \`1000000\`: the widest list page the client asks for uses a small part of it.

\`\`\`bash
SERVER_REQUEST_WORK_UNITS=1000000
\`\`\``,
	},
	SERVER_REQUEST_EMIT_BYTES_PER_UNIT: {
		type: 'number',
		scope: 'operator',
		// Owner ruling 2026-12-17: 128 (RCZ-001/005 remainder; WC-2026-12-17-emission-weight).
		default: 128,
		clamp: { min: 16 },
		heading: 'Defining how much response one unit of request work buys',
		typeLabel: 'int',
		doc: `How many bytes of response data one work unit pays for. Every item a read puts in its
response — a field's value, a list of options, a page of related records — is charged to
\`SERVER_REQUEST_WORK_UNITS\` by its size, at this many bytes a unit (at least one unit an item),
as it enters the response. So the data of one response weighs at most
\`SERVER_REQUEST_WORK_UNITS\` × this many bytes, and a read that would build more is refused
with \`request.budget_exceeded\` while it is being built, never after the whole response exists
in memory. The refusal names \`SERVER_REQUEST_WORK_UNITS\`.

The records a read loads to build its response are charged the same way, at the same rate, before
they are loaded. A list loads only the kinds of data its columns show (texts, dates, links, media…),
and all the texts of a record count together: a list that shows a title also pays for the
transcriptions, one that shows only dates does not. The history of Time Machine is the exception: its
page is charged right after it is loaded.

The weight is the UTF-8 size of the values and their keys. The bytes on the wire can be larger:
escaped characters (quotes, line breaks inside a text), the field descriptions and the envelope
are not counted, so plan proxy buffers for some headroom above this ceiling.

Default \`128\` (owner ruling 2026-12-17): with the default work budget of 1,000,000 units, the
data of a response, together with the records loaded for it, weighs at most about 128 MB. The
weight of the responses alone, measured on a copy of a real installation:

| Read | Weight | Units at 128 | Share of the default budget |
|---|---|---|---|
| One record in edit mode | 0.2–0.5 MB | under 1,000 | under 0.1% |
| A 1000-row list page | 1.3–9 MB | up to about 76,000 | up to 8% |
| A 1000-row list page with every column of a 57- or 145-column section | 21–32 MB | up to about 265,000 | up to 27% |

The value is derived from the budget: the widest legitimate read (every column of a wide section,
1000 rows) passes with ample headroom, while one response stays at a size the single server process
can still serialize. A read that multiplies distinct heavy columns (long transcripts, large option
lists) is refused before it grows past it. Raise this key, or the work budget, only if your
installation legitimately serves larger responses.

\`\`\`bash
SERVER_REQUEST_EMIT_BYTES_PER_UNIT=128
\`\`\``,
	},
	SERVER_SHUTDOWN_GRACE_MS: {
		type: 'number',
		timerUnit: 'ms',
		scope: 'operator',
		default: 10000,
		clamp: { min: 0 },
		heading: 'Defining the shutdown grace period',
		typeLabel: 'int',
		doc: `When the server is asked to stop — a service restart, a deploy, a Ctrl-C — it stops
accepting new connections and then **drains the requests already in flight** for up to this
many milliseconds before it closes the database pool, removes the socket file and exits.
Users mid-save are not cut off by a routine restart.

Default \`10000\` (10 seconds). Raise it if your slowest legitimate request is longer and you
want it to survive a restart; \`0\` exits immediately and abandons whatever was running.

Keep it **below** the stop timeout of whatever supervises the process, or the supervisor
will kill the server before the drain has finished — which defeats the purpose.

\`\`\`bash
SERVER_SHUTDOWN_GRACE_MS=10000
\`\`\``,
	},
	SERVER_TCP_PORT: {
		type: 'number',
		scope: 'operator',
		default: undefined,
		heading: 'Defining the development TCP port',
		typeLabel: 'int',
		typeSuffix: '(optional; development only)',
		doc: `When set, the engine opens an **additional** listener on this port, on top of the unix
socket, and the client is reachable at \`http://localhost:<port>/dedalo/core/page/\` — or
\`https://…\` when \`SERVER_TCP_TLS_CERT_FILE\` and \`SERVER_TCP_TLS_KEY_FILE\` give it a
certificate. It exists because a browser cannot talk to a unix socket directly, so a
developer would otherwise need a web server in front of every local checkout.

Leave it **unset in production**. This listener is the only one that will serve media
straight from the engine when media protection is unconfigured — with no per-record access
control. A production install serves on the socket only, behind the
reverse proxy that owns TLS, the static files and the media.

\`\`\`bash
SERVER_TCP_PORT=3000
\`\`\`

The listener binds to \`SERVER_TCP_HOST\`, which defaults to this machine only (\`127.0.0.1\`).

The developer route of the installer writes it (\`3500\` unless you choose another port) and,
before it reports the install complete, starts \`bun run dev\` once and checks that this
listener answers \`/health\` and a root login.`,
	},
	SERVER_TCP_HOST: {
		type: 'string',
		scope: 'operator',
		default: '127.0.0.1',
		heading: 'Defining the development TCP address',
		typeLabel: 'string',
		typeSuffix: '(optional; development only)',
		doc: `The address the development TCP listener (\`SERVER_TCP_PORT\`) binds to. Default
\`127.0.0.1\`: only a browser on the same machine reaches it. A development install also
shows full error details to the browser (\`DEDALO_DEBUG_API_ERRORS\`), and this listener
has no web server in front of it (and no TLS unless \`SERVER_TCP_TLS_CERT_FILE\` is set),
so it is not opened to the network unless you say so.

Set \`0.0.0.0\` (every IPv4 address) or one address of this machine only when another
machine must reach the development server, and only on a network you trust. Ignored
without \`SERVER_TCP_PORT\`.

\`\`\`bash
SERVER_TCP_HOST=0.0.0.0
\`\`\``,
	},
	SERVER_TCP_TLS_CERT_FILE: {
		// Read with its pair by src/config/tcp_listener.ts (devTcpListener), which
		// refuses a half pair and an unreadable file at boot — never a silent
		// fall back to plain HTTP.
		type: 'string',
		scope: 'operator',
		default: undefined,
		heading: 'Serving the development listener over HTTPS',
		typeLabel: 'path',
		typeSuffix: '(optional; development only; set with SERVER_TCP_TLS_KEY_FILE)',
		doc: `The certificate (PEM, the leaf first and then any intermediate certificate) the
development TCP listener (\`SERVER_TCP_PORT\`) presents. With it and
\`SERVER_TCP_TLS_KEY_FILE\` set, the listener speaks HTTPS and the boot log prints an
\`https://\` address; with neither, it serves plain HTTP as before.

Set **both or neither**: one without the other, a file the server cannot read, a file that
is not a certificate, or a key that does not belong to the certificate refuses the boot
with the key and the path named — the listener never falls back to plain HTTP behind your
back. While the certificate has less than 30 days left, every boot warns and names
\`bun run tls:renew\`. Ignored without \`SERVER_TCP_PORT\`: a server with no development
listener does not read the pair, so a leftover line never stops it.

The developer route of the installer writes both, pointing at the certificate it issues
from the local certificate authority in \`../private/tls/\`. Leave both **unset in
production**: there the reverse proxy owns TLS and the engine listens on its socket only.

\`\`\`bash
SERVER_TCP_TLS_CERT_FILE=/home/me/dedalo/private/tls/fullchain.pem
\`\`\``,
	},
	SERVER_TCP_TLS_KEY_FILE: {
		type: 'string',
		scope: 'operator',
		default: undefined,
		heading: 'The private key of the development listener',
		typeLabel: 'path',
		typeSuffix: '(optional; development only; set with SERVER_TCP_TLS_CERT_FILE)',
		doc: `The private key (PEM) of the certificate in \`SERVER_TCP_TLS_CERT_FILE\`. Keep the file
readable by the account that runs the server and by nobody else (mode \`0600\`).

Set **both or neither** — see \`SERVER_TCP_TLS_CERT_FILE\` for what a half pair, an
unreadable file or a key of another certificate does at boot.

\`\`\`bash
SERVER_TCP_TLS_KEY_FILE=/home/me/dedalo/private/tls/privkey.pem
\`\`\``,
	},
	SERVER_UNIX_SOCKET: {
		type: 'string',
		scope: 'operator',
		default: '/tmp/dedalo_ts.sock',
		heading: 'Defining the server socket',
		typeLabel: 'string',
		doc: `The unix socket the engine listens on. In production this is the **only** listener: the web
server owns TCP and TLS, serves the client files and the media, and forwards the API and the
dynamic routes to this socket.

Default \`/tmp/dedalo_ts.sock\`. The installer always writes it: the developer route
\`/tmp/dedalo_ts_<entity>.sock\` (one socket per checkout), the production route
\`/run/dedalo-<instance>/dedalo_ts.sock\`. On a system that cleans \`/tmp\`, prefer a directory
of your own (\`/run/dedalo/\`). The path must be writable by the user the engine runs as and reachable
by the user the web server runs as — a socket neither can open is the usual cause of a
"bad gateway" that looks like the engine is down.

If the file already exists at start-up the engine probes it: when a live instance answers,
it **refuses to start** rather than quietly steal the running server's socket; a leftover
file from an unclean stop is removed.

The socket is created with mode \`0660\`: the engine's account and the socket's group may
connect, nobody else (\`SERVER_UNIX_SOCKET_GROUP\`).

\`\`\`bash
SERVER_UNIX_SOCKET="/run/dedalo/dedalo_ts.sock"
\`\`\``,
	},
	SERVER_UNIX_SOCKET_GROUP: {
		type: 'string',
		scope: 'operator',
		default: '',
		emptyIsUnset: true,
		heading: 'Defining who may connect to the server socket',
		typeLabel: 'string (group name or numeric id)',
		typeSuffix: '(optional)',
		doc: `The group whose members may connect to the engine's unix socket
(\`SERVER_UNIX_SOCKET\`): the group the reverse proxy runs in. The socket is mode \`0660\`,
so its owner (the engine) and this group can open it, and no other account on the host.

Empty (**default**): the socket keeps the group it is created with — the service group under
the installer's systemd unit (the web server is a member of it), the engine account's group in
the container stack (the proxy container is added to it). Set it only when the proxy runs in
another group. The group must exist (\`/etc/group\` or the host's name service — LDAP/sssd —
or give the numeric gid) and hold the engine's account, unless it runs as root: otherwise the
server refuses to start, because the proxy could not open the socket.

Who can open the socket matters because the engine believes the \`X-Forwarded-For\` header
that arrives over it (\`TRUSTED_PROXY_TRANSPORT=socket\`). Until 2026-12-20 the socket was
world-writable: any local account could connect, write its own address into that header,
escape the per-address login limit and put any address in an audit record. After binding, the
engine checks who can reach the socket; if any account can (the mode could not be set, or the
file sits under directories everyone can enter), the header is **not** believed and the
start-up log says why.

\`\`\`bash
SERVER_UNIX_SOCKET_GROUP=www-data
\`\`\``,
	},
	TRUSTED_PROXY_TRANSPORT: {
		type: 'string',
		scope: 'operator',
		default: 'socket',
		choices: ['socket', 'tcp', 'none'],
		// empty = the default (socket), as it always read
		emptyIsUnset: true,
		heading: 'Defining which transport may be believed about the client address',
		typeLabel: 'socket | tcp | none',
		doc: `Which of this engine's listeners sits behind the reverse proxy, and therefore
whose \`X-Forwarded-For\` header may be believed.

\`X-Forwarded-For\` is a request **header**: anything that can open a connection can write
it. It is trustworthy only because a proxy is known to have rewritten it — so it is read
on one transport and ignored on the other, and on the other the connection's own peer
address is used instead.

* \`socket\` (**default**) — the unix socket (\`SERVER_UNIX_SOCKET\`), which only the engine's
  account and the socket's group can open (\`SERVER_UNIX_SOCKET_GROUP\`). This is the
  documented production topology. A socket any local account can open is not believed.
* \`tcp\` — a proxy really does stand in front of \`SERVER_TCP_PORT\`. The header is believed
  only from the peers listed in \`TRUSTED_PROXY_ADDRESSES\`; with none listed, the server
  refuses to start.
* \`none\` — never read the header. Every request is attributed to its peer address. The
  unix socket has none: there, every request is \`local\`, which is no address, so the
  per-address login and recovery limits do not apply to it (the per-account ones still do).

Any other value refuses to start the server.

Until 2026-08-24 the header was read on every listener, so on the direct TCP port a client
could pick the address used for the login throttle (a fresh brute-force bucket per
request), for \`dd544\` activity rows, and for any check that matches a literal loopback
address. The address is used for throttling and audit; the hop arithmetic is
\`TRUSTED_PROXY_HOPS\`.

\`\`\`bash
TRUSTED_PROXY_TRANSPORT=socket
\`\`\``,
	},
	TRUSTED_PROXY_ADDRESSES: {
		type: 'string_list',
		scope: 'operator',
		default: [],
		heading: 'Defining the reverse proxy in front of the TCP listener',
		typeLabel: 'array (addresses or CIDR blocks)',
		typeSuffix: '(optional)',
		doc: `With \`TRUSTED_PROXY_TRANSPORT=tcp\` only: the address or addresses of the reverse proxy in
front of \`SERVER_TCP_PORT\`. The \`X-Forwarded-For\` header is believed only on a connection
that comes from one of them; from any other peer the connection's own address is used. Each
entry is an address (\`127.0.0.1\`, \`::1\`) or a CIDR block (\`10.0.0.0/24\`). An IPv4 peer
reported in its IPv6-mapped form (\`::ffff:127.0.0.1\`) matches its IPv4 entry.

With \`tcp\` and no entry, or with an entry that is neither an address nor a block, the server
refuses to start. Ignored for the other transports.

\`\`\`bash
TRUSTED_PROXY_ADDRESSES=127.0.0.1,::1
\`\`\``,
	},
	TRUSTED_PROXY_HOPS: {
		type: 'number',
		scope: 'operator',
		default: 1,
		clamp: { min: 1 },
		heading: 'Defining the number of trusted proxy hops',
		typeLabel: 'int',
		doc: `How many reverse proxies stand between the internet and the engine. Each one **appends**
the address it received the request from to the \`X-Forwarded-For\` header, so the genuine
client address is the entry this many positions **from the right**. Everything further to the
left was supplied by the caller and can be forged freely.

The engine uses that address for the login throttle and for audit records — never as an
authorization input. Set it to exactly the number of proxies that append the header; the
default \`1\` matches the standard single web server in front. Both mistakes hurt:

* **Too high** — you start trusting an entry the caller wrote. An attacker sends a new forged
  address on every attempt, gets a fresh login-throttle bucket each time, and the brute-force
  protection is gone. A request whose header has fewer entries than this count (every honest
  browser, behind one proxy) has no address at all: the per-address login and recovery limits
  do not apply to it, only the per-account ones.
* **Too low** — every request appears to come from your own proxy. All users share one throttle
  bucket, so one person's wrong passwords lock out everybody.

Your proxy must *append* rather than replace (in nginx,
\`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\`), or the count is meaningless.

\`\`\`bash
TRUSTED_PROXY_HOPS=1
\`\`\``,
	},
	DEDALO_TEST_FAULT_WRITE_REFUSAL: {
		type: 'string',
		scope: 'test_seam',
		default: '',
		heading: 'Suite-only write-refusal fault injection seam (test seam)',
		typeLabel: 'string',
		doc: `Test seam, not an administrator setting. Strictly inert outside a test or suite-database
process (\`isTestProcess()\` or \`DEDALO_TEST_DATABASE\` matching \`isSuiteDatabaseName\`).
Inside a suite process, \`all\` refuses every mutating action with \`internal.unexpected\`,
\`<apiClass>:<action>\` refuses that mutating action, and \`header\` refuses a mutating action
only when the request carries \`x-dedalo-test-fault-write-refusal\` set to \`1\`, \`all\`, or
\`<apiClass>:<action>\`. Used by the \`write_refusal\` crawl journey (Q8.3) and unit gates;
leave unset everywhere else.`,
	},
} as const satisfies Record<string, CatalogEntry>;
