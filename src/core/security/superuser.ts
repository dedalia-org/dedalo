/**
 * DEDALO_SUPERUSER — the root user id (fail-closed gates key on this). A LEAF module
 * (no imports) so the session/media layer can name root without importing the
 * permission engine, which reaches back into it through revocation (the S2-20 static
 * import SCC rule). `permissions.ts` re-exports it: every existing importer is unchanged.
 */
export const SUPERUSER_ID = -1;
