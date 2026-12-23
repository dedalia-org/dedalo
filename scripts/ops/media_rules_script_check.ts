/**
 * DOES THIS COPY SCRIPT KNOW THIS IMAGE'S MEDIA RULES? (G2 #2-4) — asked INSIDE THE
 * NEW IMAGE by the image update, before it re-pins:
 *
 *   docker run --rm -i --network none --entrypoint bun <image> run scripts/ops/media_rules_script_check.ts \
 *     < deploy/dedalo-media-rules.sh
 *
 * nginx serves only copies its host-side script accepts as byte-equal to the rules of
 * the release that script belongs to. A checkout older than the image would refuse the
 * new engine's rules after a green update. Exit 0: the script on stdin carries exactly
 * this image's templates; 1 (said on stderr): it does not. Writes nothing.
 */

import { generatedRegion, withRegion } from '../media_rules_templates.ts';

try {
	const script = await Bun.stdin.text();
	if (withRegion(script, generatedRegion()) !== script) {
		throw new Error('the script holds the media rules of another release');
	}
	process.exit(0);
} catch (error) {
	console.error(`media_rules_script_check: ${(error as Error).message}`);
	process.exit(1);
}
