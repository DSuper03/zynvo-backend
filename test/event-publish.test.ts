import { describe, expect, it } from 'vitest';
import { isScheduled, parsePublishAt, publishedWhere } from '../src/worker/event-publish';

const now = Date.parse('2026-12-08T10:00:00Z');

describe('parsePublishAt', () => {
  it('treats an empty value as publish now', () => {
    expect(parsePublishAt(undefined, '2026-12-20', now)).toEqual({ ok: true, value: null });
    expect(parsePublishAt('', '2026-12-20', now)).toEqual({ ok: true, value: null });
    expect(parsePublishAt(null, '2026-12-20', now)).toEqual({ ok: true, value: null });
  });

  it('accepts a future time before the event starts', () => {
    const result = parsePublishAt('2026-12-10T12:30:00.000Z', '2026-12-20', now);
    expect(result).toEqual({ ok: true, value: new Date('2026-12-10T12:30:00.000Z') });
  });

  it('rejects past, garbage, far-off and after-start times', () => {
    expect(parsePublishAt('2026-12-08T09:00:00Z', '2026-12-20', now).ok).toBe(false);
    expect(parsePublishAt('2026-12-08T10:00:30Z', '2026-12-20', now).ok).toBe(false);
    expect(parsePublishAt('tomorrow', '2026-12-20', now).ok).toBe(false);
    expect(parsePublishAt(12345, '2026-12-20', now).ok).toBe(false);
    expect(parsePublishAt('2027-12-01T00:00:00Z', '2028-01-01', now).ok).toBe(false);
    // 2026-12-20 starts at 00:00 IST = 2026-12-19T18:30Z.
    expect(parsePublishAt('2026-12-19T19:00:00Z', '2026-12-20', now).ok).toBe(false);
    expect(parsePublishAt('2026-12-19T18:00:00Z', '2026-12-20', now).ok).toBe(true);
  });
});

describe('isScheduled', () => {
  it('is only true while publishAt is in the future', () => {
    expect(isScheduled({ publishAt: null }, now)).toBe(false);
    expect(isScheduled({ publishAt: new Date(now + 1000) }, now)).toBe(true);
    expect(isScheduled({ publishAt: new Date(now - 1000).toISOString() }, now)).toBe(false);
  });
});

describe('publishedWhere', () => {
  it('lets through unscheduled and due events, but never drafts', () => {
    const at = new Date(now);
    expect(publishedWhere(at)).toEqual({
      AND: [
        { applicationStatus: { not: 'draft' } },
        { OR: [{ publishAt: null }, { publishAt: { lte: at } }] },
      ],
    });
  });
});
