import { describe, expect, it } from 'vitest';
import { acceptsRegistrationReminders, reminderAction } from '../src/worker/registration-reminders';

const base = {
  id: 'e1',
  EventName: 'Fest',
  endDate: '2027-03-10',
  applicationStatus: 'open',
  applicationStartDate: '2027-02-01',
  applicationEndDate: '2027-03-01',
};

describe('registration open reminders', () => {
  const before = Date.parse('2027-01-15T10:00:00+05:30');
  const opened = Date.parse('2027-02-01T00:01:00+05:30');

  it('accepts sign-ups only while registration opens later', () => {
    expect(acceptsRegistrationReminders(base, before)).toBe(true);
    expect(acceptsRegistrationReminders(base, opened)).toBe(false);
    expect(acceptsRegistrationReminders({ ...base, applicationStartDate: '' }, before)).toBe(false);
    expect(acceptsRegistrationReminders({ ...base, applicationStatus: 'cancelled' }, before)).toBe(false);
  });

  it('waits before the open date and sends once it passes', () => {
    expect(reminderAction(base, before)).toBe('wait');
    expect(reminderAction(base, opened)).toBe('send');
  });

  it('honours a time on the open date, read as India time', () => {
    const timed = { ...base, applicationStartDate: '2027-02-01T18:00' };
    expect(reminderAction(timed, Date.parse('2027-02-01T17:59:00+05:30'))).toBe('wait');
    expect(reminderAction(timed, Date.parse('2027-02-01T18:00:00+05:30'))).toBe('send');
  });

  it('keeps waiting while the organiser has registration closed', () => {
    expect(reminderAction({ ...base, applicationStatus: 'closed' }, opened)).toBe('wait');
  });

  it('drops reminders for cancelled, ended or past-deadline events', () => {
    expect(reminderAction({ ...base, applicationStatus: 'cancelled' }, opened)).toBe('drop');
    expect(reminderAction(base, Date.parse('2027-03-02T00:00:00+05:30'))).toBe('drop');
    expect(reminderAction(base, Date.parse('2027-03-11T00:00:00+05:30'))).toBe('drop');
  });
});
