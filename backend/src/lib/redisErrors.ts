/** True for the errors ioredis raises when Redis is unreachable, slow, or the connection is down. */
export function isRedisUnavailableError(err: unknown): boolean {
  const e = err as { name?: string; message?: string; code?: string } | null;
  if (!e) return false;
  if (e.name === 'MaxRetriesPerRequestError') return true;
  const msg = String(e.message ?? '');
  return (
    /Command timed out|Connection is closed|Stream isn't writeable|Connection is in closed state|ECONNREFUSED|ECONNRESET|ETIMEDOUT|Redis is unavailable/i.test(msg) ||
    ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(String(e.code))
  );
}
