import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dueAlarm, formatRemaining, needsReset, nextReset, parseTime, periodStart } from '../schedule.js';

const at = (...parts) => new Date(...parts);
const daily = { cycle: 'daily', time: '05:00', weekday: 1, monthday: 1 };
const weekly = { ...daily, cycle: 'weekly' };
const monthly = { ...daily, cycle: 'monthly' };

test('시각은 00:00~23:59 만 받는다', () => {
    assert.deepEqual(parseTime('05:09'), { hour: 5, minute: 9 });
    for (const bad of ['24:00', '5:00', '12:60', '', null, undefined]) assert.equal(parseTime(bad), null);
});

test('매일: 04:59 는 전날, 05:00 부터 오늘', () => {
    assert.deepEqual(periodStart(daily, at(2026, 11, 22, 4, 59, 59)), at(2026, 11, 21, 5));
    assert.deepEqual(periodStart(daily, at(2026, 11, 22, 5, 0, 0)), at(2026, 11, 22, 5));
    assert.deepEqual(nextReset(daily, at(2026, 11, 22, 4, 59, 59)), at(2026, 11, 22, 5));
    assert.deepEqual(nextReset(daily, at(2026, 11, 22, 5, 0, 0)), at(2026, 11, 23, 5));
});

test('페이지를 켜 둔 채 05:00 을 넘기면 초기화한다', () => {
    const lastResetAt = at(2026, 11, 21, 9).getTime();
    assert.equal(needsReset(daily, lastResetAt, at(2026, 11, 22, 4, 59, 59)), false);
    assert.equal(needsReset(daily, lastResetAt, at(2026, 11, 22, 5, 0, 0)), true);
    assert.equal(needsReset(daily, at(2026, 11, 22, 5, 0, 0).getTime(), at(2026, 11, 22, 5, 0, 1)), false);
});

test('며칠 절전했다 깨어나도 초기화한다', () => {
    assert.equal(needsReset(daily, at(2026, 11, 18, 23).getTime(), at(2026, 11, 22, 3)), true);
    assert.equal(needsReset(weekly, at(2026, 11, 11, 23).getTime(), at(2026, 11, 22, 3)), true);
});

test('매주: 월요일 05:00 이 경계이고 요일을 바꿀 수 있다', () => {
    // 2026-12-21 은 월요일
    assert.deepEqual(periodStart(weekly, at(2026, 11, 21, 4, 59)), at(2026, 11, 14, 5));
    assert.deepEqual(periodStart(weekly, at(2026, 11, 21, 5, 0)), at(2026, 11, 21, 5));
    assert.deepEqual(periodStart(weekly, at(2026, 11, 27, 23, 59)), at(2026, 11, 21, 5));
    assert.deepEqual(nextReset(weekly, at(2026, 11, 21, 5, 0)), at(2026, 11, 28, 5));
    const sunday = { ...weekly, weekday: 0 };
    assert.deepEqual(periodStart(sunday, at(2026, 11, 21, 12)), at(2026, 11, 20, 5));
});

test('연말: 해를 넘겨도 하루, 한 주, 한 달로 센다', () => {
    assert.deepEqual(periodStart(daily, at(2027, 0, 1, 4, 59)), at(2026, 11, 31, 5));
    assert.deepEqual(nextReset(daily, at(2026, 11, 31, 5)), at(2027, 0, 1, 5));
    // 2027-01-01(금)은 2026-12-28(월)에 시작한 주에 속한다
    assert.deepEqual(periodStart(weekly, at(2027, 0, 1, 12)), at(2026, 11, 28, 5));
    assert.equal(needsReset(weekly, at(2026, 11, 28, 6).getTime(), at(2027, 0, 1, 12)), false);
    assert.deepEqual(periodStart(monthly, at(2027, 0, 1, 4, 59)), at(2026, 11, 1, 5));
    assert.deepEqual(nextReset(monthly, at(2026, 11, 15)), at(2027, 0, 1, 5));
});

test('월말: 없는 날짜는 그 달의 마지막 날로 당긴다', () => {
    const last = { ...monthly, monthday: 31 };
    assert.deepEqual(periodStart(last, at(2027, 1, 28, 4, 59)), at(2027, 0, 31, 5));
    assert.deepEqual(periodStart(last, at(2027, 1, 28, 5, 0)), at(2027, 1, 28, 5));
    assert.deepEqual(nextReset(last, at(2027, 1, 28, 5, 0)), at(2027, 2, 31, 5));
    assert.deepEqual(periodStart(last, at(2028, 1, 29, 5, 0)), at(2028, 1, 29, 5));
    assert.deepEqual(nextReset(last, at(2027, 2, 31, 5)), at(2027, 3, 30, 5));
});

test('안 함: 초기화하지 않는다', () => {
    const none = { ...daily, cycle: 'none' };
    assert.equal(nextReset(none, at(2026, 11, 22)), null);
    assert.equal(needsReset(none, 0, at(2026, 11, 22)), false);
});

test('알람: 자정에 잠들어 있었어도 다음 날 다시 울린다', () => {
    const fired = at(2026, 11, 21, 9, 0, 3).getTime();
    assert.equal(dueAlarm('09:00', fired, at(2026, 11, 21, 9, 0, 13)), null);
    assert.equal(dueAlarm('09:00', fired, at(2026, 11, 22, 8, 59, 59)), null);
    assert.equal(dueAlarm('09:00', fired, at(2026, 11, 22, 9, 0, 0)), at(2026, 11, 22, 9).getTime());
});

test('알람: 00:00 알람도 매일 울린다', () => {
    const fired = at(2026, 11, 21, 0, 0, 5).getTime();
    assert.equal(dueAlarm('00:00', fired, at(2026, 11, 22, 0, 0, 5)), at(2026, 11, 22).getTime());
});

test('알람: 놓친 지 10분 안이면 늦게라도 울리고, 자정을 넘긴 경우도 센다', () => {
    assert.notEqual(dueAlarm('09:00', undefined, at(2026, 11, 22, 9, 10, 0)), null);
    assert.equal(dueAlarm('09:00', undefined, at(2026, 11, 22, 9, 10, 1)), null);
    assert.equal(dueAlarm('23:55', undefined, at(2026, 11, 23, 0, 3)), at(2026, 11, 22, 23, 55).getTime());
});

test('알람: 시계를 되돌려 미래에 남은 발동 기록은 무시한다', () => {
    assert.notEqual(dueAlarm('09:00', at(2027, 0, 1).getTime(), at(2026, 11, 22, 9, 0)), null);
});

test('남은 시간 문구', () => {
    const minute = 60000;
    assert.equal(formatRemaining(1000), '1분');
    assert.equal(formatRemaining(59.5 * minute), '1시간');
    assert.equal(formatRemaining(61 * minute), '1시간 1분');
    assert.equal(formatRemaining(24 * 60 * minute), '1일');
    assert.equal(formatRemaining(27 * 60 * minute), '1일 3시간');
});
