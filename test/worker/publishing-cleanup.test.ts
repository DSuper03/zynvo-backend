import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ findMany: vi.fn(), updateMany: vi.fn(), disconnect: vi.fn() }));
vi.mock('../../src/worker/db', () => ({ createPrismaClient: () => ({
  event: { findMany: db.findMany, updateMany: db.updateMany }, $disconnect: db.disconnect,
}) }));
import { publishScheduledEvents } from '../../src/worker/event-publish';
const env = { HYPERDRIVE: { connectionString: 'postgres://test' } } as any;

beforeEach(() => {
  vi.resetAllMocks();
  db.disconnect.mockResolvedValue(undefined);
  db.updateMany.mockResolvedValue({ count: 0 });
});

describe('scheduled publishing cleanup', () => {
  it('disconnects when nothing is due', async () => {
    db.findMany.mockResolvedValue([]);
    await publishScheduledEvents(env);
    expect(db.disconnect).toHaveBeenCalledOnce();
  });
  it('disconnects after processing due events', async () => {
    db.findMany.mockResolvedValue([{ id: 'due-event', publishAt: new Date(0) }]);
    await publishScheduledEvents(env);
    expect(db.updateMany).toHaveBeenCalled();
    expect(db.disconnect).toHaveBeenCalledOnce();
  });
  it('disconnects and preserves query failures', async () => {
    db.findMany.mockRejectedValue(new Error('unavailable'));
    await expect(publishScheduledEvents(env)).rejects.toThrow('unavailable');
    expect(db.disconnect).toHaveBeenCalledOnce();
  });
});
