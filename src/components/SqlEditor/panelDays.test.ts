// Self-test for the History time labels: run with `npx tsx` (no test runner needed).
import assert from 'node:assert/strict';
import { relativeTime } from './panelDays';

const now = new Date(2026, 5, 15, 12, 0, 0);
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
const MIN = 60_000;

assert.equal(relativeTime(ago(10_000), now), 'just now');
assert.equal(relativeTime(ago(5 * MIN), now), '5 minutes ago');
assert.equal(relativeTime(ago(3 * 60 * MIN), now), '3 hours ago');
assert.equal(relativeTime(new Date(2026, 5, 14, 23, 0).toISOString(), now), 'yesterday');
assert.equal(relativeTime(new Date(2026, 5, 12, 9, 0).toISOString(), now), '3 days ago');
assert.equal(relativeTime('not a date', now), 'not a date');
console.log('panelDays relativeTime: all assertions passed');
