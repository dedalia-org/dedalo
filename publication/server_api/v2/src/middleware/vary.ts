/**
 * Adds a token to `Vary` without dropping the ones already there. Both response-shaping layers
 * (http-cache, compress) name what a cache must key on; a plain `headers.set('Vary', …)` in the
 * outer one silently erased the inner one's tokens — `X-API-Key` among them (RCD-29).
 * Comparison is case-insensitive, as RFC 9110 defines field names.
 */
export function appendVary(headers: Headers, token: string): void {
	const current = (headers.get('Vary') || '')
		.split(',')
		.map((t) => t.trim())
		.filter(Boolean);
	if (current.some((t) => t === '*' || t.toLowerCase() === token.toLowerCase())) return;
	headers.set('Vary', [...current, token].join(', '));
}
