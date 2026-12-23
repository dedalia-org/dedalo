/** The filesystem's answer about ONE local file (EACCES, EIO, …): that file's failure, not the host's. */
export function isLocalFileError(error: unknown): boolean {
	const { code, syscall } = (error ?? {}) as { code?: unknown; syscall?: unknown };
	return typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) && typeof syscall === 'string';
}
