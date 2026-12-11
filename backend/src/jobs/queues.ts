import { Queue, JobsOptions } from 'bullmq';
import { redisConnection } from '../config/redis';
import { createLogger } from '../config/logger';
import { ApiError } from '../lib/apiError';

const log = createLogger('queues');

/**
 * Five logically distinct queues, each with its own retry/priority
 * characteristics (architecture doc §11.1) — never one generic queue for
 * everything, because billing correctness matters more than throughput,
 * while notifications are cheap and high-volume, and derivative AI jobs
 * sit somewhere in between.
 */
export type QueueName = 'ai-derivative' | 'persona-ingestion' | 'billing' | 'notifications' | 'maintenance';

const QUEUE_NAMES: QueueName[] = ['ai-derivative', 'persona-ingestion', 'billing', 'notifications', 'maintenance'];

const _queues = new Map<QueueName, Queue>();

export function getQueue(name: QueueName): Queue {
  if (!_queues.has(name)) {
    // Cast: BullMQ bundles its own ioredis typings internally, which can
    // drift from the top-level ioredis package's types even when the
    // actual runtime versions are compatible. This is a well-known,
    // harmless friction point between the two libraries — the connection
    // object works correctly at runtime.
    _queues.set(name, new Queue(name, { connection: redisConnection() as any }));
  }
  return _queues.get(name)!;
}

const DEFAULT_JOB_OPTIONS: Record<QueueName, JobsOptions> = {
  'ai-derivative': { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: { count: 500 }, removeOnFail: { count: 1000 } },
  'persona-ingestion': { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: { count: 500 }, removeOnFail: { count: 1000 } },
  // Billing follows its own dunning schedule at the call-site (attemptRenewalCharge.worker.ts)
  // rather than generic exponential backoff — attempts here bounds webhook-processing retries specifically.
  billing: { attempts: 5, backoff: { type: 'exponential', delay: 10000 }, removeOnComplete: { count: 2000 }, removeOnFail: { count: 5000 } },
  notifications: { attempts: 3, backoff: { type: 'exponential', delay: 3000 }, removeOnComplete: { count: 1000 }, removeOnFail: { count: 500 } },
  maintenance: { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: { count: 100 }, removeOnFail: { count: 200 } },
};

/**
 * The single enqueue entry point used everywhere in the codebase.
 * `idempotencyKey`, when supplied, becomes the BullMQ job ID — BullMQ
 * treats a duplicate job ID as a no-op, which is how job-level idempotency
 * (architecture doc §11.2's "keyed on X" column) is actually implemented.
 */
const ENQUEUE_TIMEOUT_MS = Number(process.env.ENQUEUE_TIMEOUT_MS ?? 3_000);

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(ApiError.serviceUnavailable('Background processing is temporarily unavailable. Please retry shortly.')), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Maps an idempotency key to a BullMQ job ID. BullMQ (5.x) rejects custom IDs
 * that contain ':' ("Custom Id cannot contain :") because it uses ':' as its
 * Redis key separator, and every caller builds keys like `debrief:<sessionId>`.
 * Without this, debriefs, scoring, summaries and renewals were never enqueued.
 * The mapping is injective ('%' is escaped first), so distinct keys can never
 * collapse onto the same job ID.
 */
export function toJobId(idempotencyKey: string): string {
  return idempotencyKey.replace(/%/g, '%25').replace(/:/g, '%3A');
}

export async function enqueue(
  queueName: QueueName,
  jobName: string,
  data: Record<string, unknown>,
  options: JobsOptions & { idempotencyKey?: string; priority?: number } = {}
): Promise<string> {
  const { idempotencyKey, ...rest } = options;
  const queue = getQueue(queueName);
  // AUDIT FIX (AW-11): the queue connection waits out Redis outages indefinitely (BullMQ requires it),
  // so a request that enqueues would hang with it. Bound the wait; the caller sees a retryable 503. If the
  // add still lands later it is harmless: job ids are idempotency keys, and callers sweep unenqueued work.
  const job = await withTimeout(
    queue.add(jobName, data, {
      ...DEFAULT_JOB_OPTIONS[queueName],
      ...rest,
      ...(idempotencyKey ? { jobId: toJobId(idempotencyKey) } : {}),
    }),
    ENQUEUE_TIMEOUT_MS
  );
  log.debug({ queueName, jobName, jobId: job.id }, 'Job enqueued');
  return job.id ?? '';
}

export async function getAllQueueDepths(): Promise<Record<string, { waiting: number; active: number; failed: number; delayed: number }>> {
  const result: Record<string, any> = {};
  for (const name of QUEUE_NAMES) {
    const queue = getQueue(name);
    const counts = await queue.getJobCounts('waiting', 'active', 'failed', 'delayed');
    result[name] = counts;
  }
  return result;
}

/**
 * NOTE: the unpaginated getDeadLetterJobs() that used to live here has been
 * replaced by jobs/deadLetterPagination.ts's fetchDeadLetterPage(), which
 * merges all five queues' failed-job sets into one cursor-paginated feed.
 * getQueue() (above) is exported specifically so that module can reach
 * each queue without duplicating the Queue-instance-caching logic here.
 */

/**
 * FIX (backend-takeover audit, Task #15): admin.routes.ts's
 * POST /jobs/:id/retry only validated `req.body.queue` as `z.string()`,
 * then passed it straight through to `getQueue(queueName as QueueName)`.
 * BullMQ's `Queue` constructor does no validation of its own against any
 * fixed set of names — any string is accepted and silently namespaces a
 * new Redis-backed Queue object, which getQueue()'s `_queues` Map then
 * caches forever (verified directly: `new Queue('totally-not-a-real-
 * queue-name', ...)` constructs successfully with no error). An admin
 * (even one just fat-fingering the queue field) could accumulate
 * unbounded bogus Queue instances over the life of the process, and would
 * get a confusing "Job not found" error instead of a clear "that queue
 * doesn't exist" one. Gated here instead, against the real QueueName set.
 *
 * Also switched both error paths from a plain Error (which errorHandler.ts
 * masks into a generic 500 "Something went wrong on our end" for the
 * caller) to ApiError, matching the rest of the codebase's convention and
 * giving this admin-only diagnostic endpoint an actually useful response
 * instead of hiding the real cause from the admin who needs it.
 */
export async function retryJob(queueName: string, jobId: string): Promise<void> {
  if (!QUEUE_NAMES.includes(queueName as QueueName)) {
    throw ApiError.badRequest(`Unknown queue: ${queueName}`);
  }
  const queue = getQueue(queueName as QueueName);
  const job = await queue.getJob(jobId);
  if (!job) {
    throw ApiError.notFound(`Job ${jobId} not found in queue ${queueName}.`);
  }
  await job.retry();
}
