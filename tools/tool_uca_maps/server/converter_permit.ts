/**
 * The tool's one way into core's converter pool: a free permit or a refusal,
 * never core's queue. An action runs inside core's idle timeout, and a wait for
 * a permit (up to `DEDALO_MEDIA_CONVERT_QUEUE_SECONDS`) could outlast it.
 */

import { DedaloError } from '../../../src/core/errors/index.ts';
import { converterAdmission, withConverterSlot } from '../../../src/core/media/engine/admission.ts';

/** Run `work` holding a converter permit, or refuse with `rate.limited` when
 * none is free. The check and the take share one synchronous turn, so a permit
 * seen free is the one granted. */
export async function withFreeConverterSlot<T>(
	context: string,
	work: () => Promise<T>,
): Promise<T> {
	const admission = converterAdmission();
	if (admission.active >= admission.concurrency) {
		throw new DedaloError('rate.limited', {
			message: `${context}: every converter permit is in use, and the tool does not queue`,
		});
	}
	return withConverterSlot(context, work);
}
