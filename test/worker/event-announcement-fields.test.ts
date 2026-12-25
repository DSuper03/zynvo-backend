import { expect, it } from 'vitest';
import { announcementFields } from '../../src/worker/routes/events';

it('reads the app fields (Title/Description)', () => {
  expect(announcementFields({ Title: ' Venue ', Description: 'Hall 2' })).toEqual({ title: 'Venue', description: 'Hall 2' });
});

it('reads the website fields (title/description) and the deadline prompt (content)', () => {
  expect(announcementFields({ title: 'Venue', description: 'Hall 2', isImportant: true })).toEqual({ title: 'Venue', description: 'Hall 2' });
  expect(announcementFields({ Title: 'Deadline Extended!', content: 'Now Friday' })).toEqual({ title: 'Deadline Extended!', description: 'Now Friday' });
});

it('returns empty strings for missing or non-string fields', () => {
  expect(announcementFields({})).toEqual({ title: '', description: '' });
  expect(announcementFields(null)).toEqual({ title: '', description: '' });
  expect(announcementFields({ Title: 5, Description: '   ' })).toEqual({ title: '', description: '' });
});
