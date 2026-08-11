import type { CiContext, CiRunnerResult } from '@cloudflare/ci';

/** A source-preloaded root or snapshot-bearing result that can start a runner. */
export type CiRunnerParent = Pick<CiContext | CiRunnerResult, 'runner'>;
