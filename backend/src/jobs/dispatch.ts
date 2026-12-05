import { Job, UnrecoverableError } from 'bullmq';
import { createLogger } from '../config/logger';

const log = createLogger('jobs-dispatch');

export type Handler = (job: Job) => Promise<void>;

/**
 * AUDIT FIX (JC-04): runs the handler registered for `job.name`. An unknown name is a deploy/typo bug: it fails
 * the job permanently (UnrecoverableError, so no pointless retries) and shows up in the failed/dead-letter feed,
 * instead of "completing" silently. Handler errors propagate so BullMQ's backoff applies.
 */
export async function dispatchJob(handlers: Record<string, Handler>, queueName: string, job: Job): Promise<void> {
  const handler = Object.prototype.hasOwnProperty.call(handlers, job.name) ? handlers[job.name] : undefined;
  if (!handler) {
    log.error({ queueName, jobName: job.name }, 'No handler registered for job');
    throw new UnrecoverableError(`No handler registered for job "${job.name}"`);
  }
  const start = Date.now();
  await handler(job);
  log.info({ queueName, jobName: job.name, jobId: job.id, durationMs: Date.now() - start }, 'Job completed');
}
