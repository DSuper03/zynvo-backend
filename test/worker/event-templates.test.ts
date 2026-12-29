import { expect, it } from 'vitest';
import { templateDetailsSchema } from '../../src/worker/routes/events';

it('accepts quiz and seminar details and lets editors clear them', () => {
  expect(templateDetailsSchema.parse({'Competition format':' Quiz ', 'Tie-break rules':'Speed'})).toEqual({'Competition format':'Quiz','Tie-break rules':'Speed'});
  expect(templateDetailsSchema.parse({'Q&A details':'After talk'})).toBeTruthy();
  expect(templateDetailsSchema.parse({})).toEqual({});
});
it('rejects nested, oversized or excessive metadata', () => {
  for (const value of [{Speaker:{}},{Topic:'a'.repeat(301)},Object.fromEntries('ABCDEFGHI'.split('').map(k=>[k,'x']))])
    expect(templateDetailsSchema.safeParse(value).success).toBe(false);
});
