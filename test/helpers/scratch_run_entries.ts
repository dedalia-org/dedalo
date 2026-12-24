/**
 * THE SCRATCH RUN LISTING — the entry names a gate's OWN publication run left in
 * a scratch directory the gate itself created (a run directory, a files
 * target). Shared by the diffusion outcome gates (diffusion_resume_ledger_native:
 * the published tree hashed file by file, then its leftover temps;
 * diffusion_target_fence_native: the per-record files a fenced run published), and
 * publication_host_bundle_twin_tripwire (the files the agent's reader extracted from an
 * engine-written bundle into the gate's own mkdtemp dir), image_update_script_native and
 * operator_image_pin_tripwire (the scratch stack dir a script ran in), client_publish_native (the
 * published-client tree), stack_ops_policy_tripwire (the scratch /backups a stack's loop
 * wrote), install_sh_image_source (the scratch stack dir) and
 * raw_roundtrip_native (the archive tree it writes, walked for its modes, and a
 * restored media directory's leftover temp siblings).
 *
 * NOT a corpus: the CALLER hands its own scratch root, and this module never
 * names a repo tree — registered in census_derivation_tripwire SHARED_LISTERS
 * with no roots, like test/helpers/zzarc_media_digests.ts.
 */

import { readdirSync } from 'node:fs';

/** Every entry name directly under `dir`, sorted (a missing directory throws, as readdirSync does). */
export function scratchRunEntries(dir: string): string[] {
	return readdirSync(dir).sort();
}
