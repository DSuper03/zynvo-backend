import type { MiddlewareHandler } from 'hono';
import type { HonoEnv } from './types';

const RETRY_AFTER_SECONDS = 120;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * During a database cutover, keep reads available while stopping every path
 * that would write to the old or new database. Webhooks must fail retryably so
 * their providers deliver them again after maintenance.
 */
export const maintenanceMiddleware: MiddlewareHandler<HonoEnv> = async (c, next) => {
  if (c.env.MAINTENANCE_MODE !== 'true') return next();

  const path = c.req.path;
  const isWebhook = path === '/webhooks' || path.startsWith('/webhooks/');
  const isApiWrite = path === '/api' || path.startsWith('/api/');
  if (isWebhook || (isApiWrite && WRITE_METHODS.has(c.req.method.toUpperCase()))) {
    c.header('Retry-After', String(RETRY_AFTER_SECONDS));
    return c.json(
      { error: 'Service temporarily unavailable', code: 'MAINTENANCE_MODE' },
      503,
    );
  }

  return next();
};
