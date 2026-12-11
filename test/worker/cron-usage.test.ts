import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const jobs = vi.hoisted(() => ({ publish: vi.fn(), reminders: vi.fn(), drop: vi.fn(), lunch: vi.fn() }));
vi.mock('../../src/worker/event-publish', async (original) => ({ ...await original<any>(), publishScheduledEvents: jobs.publish }));
vi.mock('../../src/worker/registration-reminders', async (original) => ({ ...await original<any>(), sendRegistrationOpenReminders: jobs.reminders }));
vi.mock('../../src/worker/campus-drop/run', () => ({ runCampusDrop: jobs.drop }));
vi.mock('../../src/worker/kolkata-lunch', () => ({ deliverKolkataLunchAlerts: jobs.lunch }));
import worker from '../../src/worker/index';

beforeEach(() => {
  vi.clearAllMocks();
  for (const job of Object.values(jobs)) job.mockResolvedValue(undefined);
});

async function run(cron: string, maintenance = false) {
  const tasks: Promise<unknown>[] = [];
  await worker.scheduled({ cron } as any, { MAINTENANCE_MODE: String(maintenance) } as any,
    { waitUntil: (task: Promise<unknown>) => tasks.push(task) } as any);
  await Promise.all(tasks);
}

describe('database polling schedule', () => {
  it('keeps minute-sensitive jobs running without polling the event tables', async () => {
    await run('* * * * *');
    expect(jobs.drop).toHaveBeenCalledOnce();
    expect(jobs.lunch).toHaveBeenCalledOnce();
    expect(jobs.publish).not.toHaveBeenCalled();
    expect(jobs.reminders).not.toHaveBeenCalled();
  });

  it('runs publishing and registration reminders on the five-minute trigger', async () => {
    await run('*/5 * * * *');
    expect(jobs.publish).toHaveBeenCalledOnce();
    expect(jobs.reminders).toHaveBeenCalledOnce();
    expect(jobs.drop).not.toHaveBeenCalled();
    expect(jobs.lunch).not.toHaveBeenCalled();
  });

  it('preserves the maintenance gate', async () => {
    await run('*/5 * * * *', true);
    for (const job of Object.values(jobs)) expect(job).not.toHaveBeenCalled();
  });

  it('configures both triggers in Wrangler', () => {
    const config = readFileSync(new URL('../../wrangler.toml', import.meta.url), 'utf8');
    expect(config).toMatch(/crons\s*=\s*\[[^\]]*"\*\/5 \* \* \* \*"/);
    expect(config).toMatch(/crons\s*=\s*\[[^\]]*"\* \* \* \* \*"/);
  });
});
