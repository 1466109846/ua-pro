import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSchedule, scheduleOccurrence, scheduleDate, ScheduleValidationError } from '../src/schedule.mjs';

const defaults = { enabled: false, time: '09:00', timeZone: 'UTC' };
const instant = (value) => Date.parse(value);
const enabled = (time, timeZone = 'UTC') => ({ enabled: true, time, timeZone });

function invalid(action, field) {
  assert.throws(action, (error) => {
    assert.ok(error instanceof ScheduleValidationError);
    assert.equal(error.name, 'ScheduleValidationError');
    assert.equal(error.message, 'Invalid schedule.');
    assert.deepEqual(error.fields, { [field]: 'Invalid value.' });
    return true;
  });
}

test('defaults and partial schedules are fresh and never mutate input', () => {
  const first = normalizeSchedule();
  assert.deepEqual(first, defaults);
  assert.notStrictEqual(first, normalizeSchedule());
  first.time = '12:00';
  assert.deepEqual(normalizeSchedule(), defaults);
  assert.deepEqual(normalizeSchedule({}), defaults);
  assert.deepEqual(normalizeSchedule({ enabled: true }), { ...defaults, enabled: true });
  assert.deepEqual(normalizeSchedule({ enabled: undefined, time: undefined, timeZone: undefined }), defaults);
  const input = Object.freeze({ enabled: true, time: '23:59', timeZone: 'asia/shanghai' });
  const result = normalizeSchedule(input);
  assert.deepEqual(result, enabled('23:59', 'Asia/Shanghai'));
  assert.equal(input.timeZone, 'asia/shanghai');
  assert.notStrictEqual(result, input);
  assert.deepEqual(normalizeSchedule({ timeZone: 'Etc/UTC' }), defaults);
  assert.equal(normalizeSchedule({ timeZone: 'US/Eastern' }).timeZone,
    new Intl.DateTimeFormat('en', { timeZone: 'US/Eastern' }).resolvedOptions().timeZone);
});

test('only plain schedule objects and known own keys are accepted', () => {
  for (const value of [null, [], 'secret', 1, true, () => {}, new Date(), new Map()]) {
    invalid(() => normalizeSchedule(value), 'schedule');
  }
  invalid(() => normalizeSchedule({ token: 'secret-value' }), 'schedule');
  invalid(() => normalizeSchedule({ ['secret-key']: 'secret-value' }), 'schedule');
  invalid(() => normalizeSchedule({ [Symbol('secret-key')]: true }), 'schedule');
  invalid(() => normalizeSchedule(Object.create({ enabled: true })), 'schedule');
  assert.deepEqual(normalizeSchedule(Object.create(null)), defaults);
});

test('enabled must be a boolean without coercion', () => {
  for (const value of [null, 0, 1, '', 'true', 'false', [], {}]) {
    invalid(() => normalizeSchedule({ enabled: value }), 'schedule.enabled');
  }
  assert.equal(normalizeSchedule({ enabled: false }).enabled, false);
  assert.equal(normalizeSchedule({ enabled: true }).enabled, true);
});

test('time accepts only exact HH:mm from 00:00 through 23:59', () => {
  for (const time of ['00:00', '09:00', '12:34', '23:59']) {
    assert.equal(normalizeSchedule({ time }).time, time);
  }
  for (const time of [null, 900, true, {}, [], '9:00', '09:0', '24:00', '23:60', '-1:00',
    '09:00:00', ' 09:00', '09:00 ', '09:00\n', '09:00\r', '09:00\u0000', '０９:００', 'secret-value']) {
    invalid(() => normalizeSchedule({ time }), 'schedule.time');
  }
});

test('timeZone requires an Intl-supported IANA name, never an offset or control characters', () => {
  for (const timeZone of ['UTC', 'Asia/Shanghai', 'America/New_York', 'Europe/Berlin', 'Etc/GMT+8']) {
    assert.equal(normalizeSchedule({ timeZone }).timeZone,
      new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone);
  }
  for (const timeZone of [null, 8, true, {}, [], '', 'Mars/Olympus', '+08:00', '-0500', '+08',
    'UTC+08:00', 'GMT+8', ' Asia/Shanghai', 'UTC ', 'UTC\n', 'UTC\r', 'UTC\u0000', 'UTC\u007f', 'UTC\u0085']) {
    invalid(() => normalizeSchedule({ timeZone }), 'schedule.timeZone');
  }
  invalid(() => scheduleDate(0, 'secret-value'), 'schedule.timeZone');
});

test('disabled and absent schedules return null without evaluating the instant', () => {
  assert.equal(scheduleOccurrence(null, NaN), null);
  assert.equal(scheduleOccurrence(undefined, NaN), null);
  assert.equal(scheduleOccurrence(defaults, NaN), null);
});

test('only the exact selected local minute is due, including all its seconds', () => {
  const schedule = enabled('09:00', 'Asia/Shanghai');
  const expected = { date: '2026-01-02', time: '09:00', timeZone: 'Asia/Shanghai' };
  assert.equal(scheduleOccurrence(schedule, instant('2026-01-02T00:59:59.999Z')), null);
  assert.deepEqual(scheduleOccurrence(schedule, instant('2026-01-02T01:00:00Z')), expected);
  assert.deepEqual(scheduleOccurrence(schedule, new Date('2026-01-02T01:00:59.999Z')), expected);
  assert.equal(scheduleOccurrence(schedule, instant('2026-01-02T01:01:00Z')), null);
  assert.deepEqual(scheduleOccurrence(enabled('09:00', 'Etc/UTC'), instant('2026-01-02T09:00:00Z')),
    { date: '2026-01-02', time: '09:00', timeZone: 'UTC' });
});

test('midnight, 23:59 and ledger dates use the requested zone rather than the host zone', () => {
  assert.deepEqual(scheduleOccurrence(enabled('00:00'), instant('2026-01-01T00:00:00Z')),
    { date: '2026-01-01', time: '00:00', timeZone: 'UTC' });
  assert.deepEqual(scheduleOccurrence(enabled('00:00', 'Asia/Shanghai'), instant('2025-12-31T16:00:00Z')),
    { date: '2026-01-01', time: '00:00', timeZone: 'Asia/Shanghai' });
  assert.deepEqual(scheduleOccurrence(enabled('23:59', 'America/New_York'), instant('2026-01-01T04:59:59Z')),
    { date: '2025-12-31', time: '23:59', timeZone: 'America/New_York' });
  assert.equal(scheduleDate(instant('2026-01-01T00:00:00Z'), 'America/New_York'), '2025-12-31');
  assert.equal(scheduleDate(new Date('2025-12-31T23:59:00Z'), 'Asia/Shanghai'), '2026-01-01');
  assert.equal(scheduleDate(0, 'UTC'), '1970-01-01');
  assert.equal(scheduleDate(instant('2024-02-29T12:00:00Z'), 'Europe/Berlin'), '2024-02-29');
  assert.equal(scheduleDate(instant('0001-01-01T12:00:00Z'), 'UTC'), '0001-01-01');
});

for (const [timeZone, time, springStart, springEnd, autumnInstants, date] of [
  ['America/New_York', '02:30', '2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z',
    ['2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z'], '2026-11-01'],
  ['Europe/Berlin', '02:30', '2026-03-28T23:00:00Z', '2026-03-29T22:00:00Z',
    ['2026-10-25T00:30:00Z', '2026-10-25T01:30:00Z'], '2026-10-25'],
]) {
  test(`${timeZone}: spring-forward never invents a skipped minute`, () => {
    for (let at = instant(springStart); at < instant(springEnd); at += 60_000) {
      assert.equal(scheduleOccurrence(enabled(time, timeZone), at), null);
    }
  });
  test(`${timeZone}: repeated DST minutes produce the same ledger date`, () => {
    const repeatedTime = timeZone === 'America/New_York' ? '01:30' : '02:30';
    const schedule = enabled(repeatedTime, timeZone);
    for (const at of autumnInstants) {
      assert.deepEqual(scheduleOccurrence(schedule, instant(at)), { date, time: repeatedTime, timeZone });
      assert.equal(scheduleDate(instant(at), timeZone), date);
    }
  });
}

test('instant accepts only valid Date objects or numeric milliseconds', () => {
  for (const at of [NaN, Infinity, -Infinity, new Date(NaN), null, undefined, true, {}, [],
    '2026-01-01T09:00:00Z', 8.64e15 + 1]) {
    invalid(() => scheduleDate(at, 'UTC'), 'schedule.at');
    if (at !== undefined) invalid(() => scheduleOccurrence(enabled('09:00'), at), 'schedule.at');
  }
  const at = new Date('2026-01-01T09:00:00Z');
  scheduleOccurrence(enabled('09:00'), at);
  assert.equal(at.toISOString(), '2026-01-01T09:00:00.000Z');
});

test('default instant uses Date.now without installing a timer', (t) => {
  t.mock.method(Date, 'now', () => instant('2026-01-01T09:00:30Z'));
  assert.deepEqual(scheduleOccurrence(enabled('09:00')),
    { date: '2026-01-01', time: '09:00', timeZone: 'UTC' });
});

test('bounded formatter cache preserves date behavior across more than 64 zones', () => {
  for (const timeZone of Intl.supportedValuesOf('timeZone').slice(0, 70)) {
    assert.match(scheduleDate(instant('2026-01-01T12:00:00Z'), timeZone), /^2026-01-0[12]$/);
  }
  assert.equal(scheduleDate(0, 'UTC'), '1970-01-01');
});
