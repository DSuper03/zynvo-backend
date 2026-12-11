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
  it('preserves minute scheduling for publishing and short registration windows', async () => {
    await run('* * * * *');
    expect(jobs.drop).toHaveBeenCalledOnce();
    expect(jobs.lunch).toHaveBeenCalledOnce();
    expect(jobs.publish).toHaveBeenCalledOnce();
    expect(jobs.reminders).toHaveBeenCalledOnce();
  });

  it('preserves the maintenance gate', async () => {
    await run('* * * * *', true);
    for (const job of Object.values(jobs)) expect(job).not.toHaveBeenCalled();
  });

  it('preserves the minute trigger in Wrangler', () => {
    const config = readFileSync(new URL('../../wrangler.toml', import.meta.url), 'utf8');
    expect(config).toMatch(/crons\s*=\s*\[[^\]]*"\* \* \* \* \*"/);
  });
});
