/**
 * FACADE: cancel every active run of one account — what a revocation asks
 * (src/core/diffusion_bridge/account_runs.ts, RDA-915). Defined once, in jobs/queue.ts.
 */
export { cancelRunsOfOwner } from '../jobs/queue.ts';
