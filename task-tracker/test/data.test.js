import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    applyResets, collectAlarms, createDefaultState, createList, effectiveSettings, legacyDayKeyToTime,
    legacyWeekKeyToTime, migrateLegacy, moveTask, normalizeState, parseImport, rebaseResets, removeTask, restoreTask, toExport, UNDO_MS, canUndo
} from '../data.js';
import { KEYS, listBackups, loadState, writeBackup } from '../store.js';

const now = new Date(2026, 11, 22, 12); // 화요일
const dayKey = (...parts) => new Date(...parts).toLocaleDateString('ko-KR');
const names = list => list.tasks.map(task => task.name);

// 카테고리 기능까지 들어간 마지막 v2 형식
const legacy = () => ({
    tasks: [
        { id: 11, name: '둘째', done: true, type: 'daily', categoryId: 'c1', order: 1 },
        { id: 12, name: '첫째', done: false, type: 'daily', categoryId: 'c1', order: 0 },
        { id: 13, name: '주간 일', done: true, type: 'weekly', categoryId: 'default', order: 0 },
        { id: 14, name: '고정 일', done: true, type: 'fixed', categoryId: 'gone', order: 0 }
    ],
    categories: [{ id: 'c1', name: '게임', order: 1 }, { id: 'default', name: '기본', order: 0 }],
    lastDailyReset: '2026. 12. 22.',
    lastWeeklyReset: '2026-W52',
    alarmSchedule: { hour: 9, minute: 5, label: '09:05' }
});

function fakeStorage(initial = {}, { failOn = () => false } = {}) {
    const map = new Map(Object.entries(initial));
    return {
        map,
        getItem: key => map.get(key) ?? null,
        setItem: (key, value) => {
            if (failOn(key)) throw new Error('QuotaExceededError');
            map.set(key, value);
        }
    };
}

test('이전: 일간·주간·고정이 탭이 되고 카테고리, 순서, 체크, 알람이 남는다', () => {
    const state = migrateLegacy(legacy(), now, { category: 'c1', background: 'off' });
    assert.deepEqual(state.lists.map(list => list.name), ['일간', '주간', '고정']);
    assert.deepEqual(state.lists.map(list => effectiveSettings(state, list).reset.cycle), ['daily', 'weekly', 'none']);
    assert.deepEqual(names(state.lists[0]), ['첫째', '둘째']);
    assert.deepEqual(state.lists[0].tasks.map(task => task.done), [false, true]);
    for (const list of state.lists) assert.deepEqual(list.categories.map(category => category.name), ['기본', '게임']);
    assert.equal(state.lists[0].tasks[0].categoryId, 'c1');
    assert.equal(state.lists[2].tasks[0].categoryId, 'default', '사라진 대분류의 항목은 첫 카테고리로');
    assert.equal(state.lists[0].lastCategoryId, 'c1');
    assert.equal(state.background, 'plain');
    assert.deepEqual(state.settings.alarm, { enabled: true, time: '09:05', sound: 'beep' });
    assert.equal(applyResets(state, now).changed, false, '오늘 체크한 내용은 옮긴 직후 풀리지 않는다');
});

test('이전: 카테고리와 order 가 없던 첫 버전 데이터', () => {
    const state = migrateLegacy({
        tasks: [{ id: 1, name: 'A', done: true, type: 'daily' }, { id: 2, name: 'B', done: true, type: 'fixed' }],
        lastDailyReset: '2026. 12. 21.', lastWeeklyReset: '2026-W52'
    }, now);
    assert.deepEqual(state.lists.map(list => [list.name, names(list)]), [['일간', ['A']], ['고정', ['B']]]);
    const reset = applyResets(state, now).state;
    assert.equal(reset.lists[0].tasks[0].done, false, '어제 체크는 풀린다');
    assert.equal(reset.lists[1].tasks[0].done, true, '고정은 그대로');
});

test('이전: 옛 날짜 키를 경계 시각으로 바꾼다', () => {
    assert.equal(legacyDayKeyToTime(dayKey(2026, 11, 22)), new Date(2026, 11, 22, 5).getTime());
    assert.equal(legacyWeekKeyToTime('2026-W52'), new Date(2026, 11, 21, 5).getTime());
    assert.equal(legacyWeekKeyToTime('2026-W01'), new Date(2025, 11, 29, 5).getTime());
    assert.equal(legacyWeekKeyToTime('2026-W53'), new Date(2026, 11, 28, 5).getTime());
    assert.equal(legacyDayKeyToTime(undefined), null);
    assert.equal(legacyWeekKeyToTime('?'), null);
});

test('저장소: 옮기기 전에 원본을 백업하고 원본 키도 지우지 않는다', () => {
    const raw = JSON.stringify(legacy());
    const storage = fakeStorage({ [KEYS.legacyState]: raw });
    const { state, notice } = loadState(storage, now);
    assert.equal(notice, 'migrated');
    assert.equal(storage.map.get(KEYS.backupLegacy), raw);
    assert.equal(storage.map.get(KEYS.legacyState), raw);
    assert.deepEqual(JSON.parse(storage.map.get(KEYS.state)), state);
    assert.equal(loadState(storage, now).notice, null, '두 번째부터는 새 형식을 읽는다');
});

test('저장소: 예전 데이터가 깨졌으면 원본을 남기고 새로 시작한다', () => {
    for (const raw of ['{', 'null', '{"tasks":{}}']) {
        const storage = fakeStorage({ [KEYS.legacyState]: raw });
        const { state, notice } = loadState(storage, now);
        assert.equal(notice, 'legacy-failed');
        assert.equal(state.lists.length, 2);
        assert.equal(storage.map.get(KEYS.legacyState), raw);
        assert.equal(storage.map.get(KEYS.backupLegacy), raw);
        assert.equal(storage.map.has(KEYS.state), false);
    }
});

test('저장소: 새 형식 저장본이 깨져도 멈추지 않고 원본을 백업한다', () => {
    for (const raw of ['oops', '[]', '{"version":3,"lists":[{"tasks":null}]}']) {
        const storage = fakeStorage({ [KEYS.state]: raw });
        const { notice, canSave } = loadState(storage, now);
        assert.deepEqual([notice, canSave], ['broken', true]);
        assert.equal(storage.map.get(KEYS.backupBroken), raw);
    }
});

test('저장소: 백업을 남기지 못하면 덮어쓰기를 막는다', () => {
    const broken = fakeStorage({ [KEYS.state]: 'oops' }, { failOn: () => true });
    assert.equal(loadState(broken, now).canSave, false);
    const old = fakeStorage({ [KEYS.legacyState]: JSON.stringify(legacy()) }, { failOn: key => key === KEYS.backupLegacy });
    const loaded = loadState(old, now);
    assert.deepEqual([loaded.notice, loaded.canSave], ['write-failed', false]);
    assert.equal(old.map.has(KEYS.state), false);
    assert.equal(loaded.state.lists[0].tasks.length, 2, '화면에는 데이터를 보여 준다');
});

test('가져오기: 내보낸 파일을 그대로 되살린다', () => {
    const state = migrateLegacy(legacy(), now);
    assert.deepEqual(parseImport(toExport(state, now), createDefaultState(now), now), state);
});

test('가져오기: 예전 내보내기 파일은 제목과 테마를 유지한 채 옮긴다', () => {
    const current = { ...createDefaultState(now), title: '내 목록', theme: 'dark' };
    const state = parseImport(JSON.stringify({ ...legacy(), exportedAt: now.toISOString() }), current, now);
    assert.deepEqual([state.title, state.theme, state.lists.length], ['내 목록', 'dark', 3]);
});

test('가져오기: id 가 없거나 겹치면 새로 만들어 서로 구별한다', () => {
    const tasks = [{ name: 'a' }, { name: 'b' }, { id: 7, name: 'c' }, { id: 7, name: 'd' }, { id: 'x', name: 'e' }]
        .map(task => ({ ...task, type: 'daily' }));
    const [list] = parseImport(JSON.stringify({ tasks }), createDefaultState(now), now).lists;
    assert.deepEqual(names(list), ['a', 'b', 'c', 'd', 'e']);
    assert.equal(new Set(list.tasks.map(task => task.id)).size, 5);
});

test('가져오기: 탭이 달라도 항목 id 는 겹치지 않는다', () => {
    const tasks = ['daily', 'weekly', 'fixed'].map(type => ({ id: 1, name: type, type }));
    const state = parseImport(JSON.stringify({ tasks }), createDefaultState(now), now);
    const ids = lists => new Set(lists.flatMap(list => list.tasks.map(task => task.id))).size;
    assert.equal(ids(state.lists), 3);
    const duplicated = structuredClone(state);
    duplicated.lists.forEach(list => { list.tasks[0].id = 'same'; });
    assert.equal(ids(normalizeState(duplicated, now).lists), 3);
});

test('백업: 최근 3개를 남기고, 같은 내용은 다시 쌓지 않는다', () => {
    const storage = fakeStorage();
    for (const text of ['1', '2', '2', '3']) assert.equal(writeBackup(storage, 'k', text), true);
    assert.deepEqual(listBackups(storage, 'k').map(({ text }) => text), ['3', '2', '1']);
    writeBackup(storage, 'k', '4');
    assert.deepEqual(listBackups(storage, 'k').map(({ text }) => text), ['4', '3', '2']);
});

test('가져오기: 초기화 키가 없는 백업을 새벽에 가져와도 체크가 풀리지 않는다', () => {
    const dawn = new Date(2026, 11, 22, 3);
    const text = JSON.stringify({ tasks: [{ id: 1, name: 'a', type: 'daily', done: true }] });
    const state = parseImport(text, createDefaultState(dawn), dawn);
    assert.equal(applyResets(state, dawn).changed, false);
});

test('가져오기: 쓸 수 없는 파일은 이유를 알려 준다', () => {
    const current = createDefaultState(now);
    const fails = (text, pattern) => assert.throws(() => parseImport(text, current, now), pattern);
    fails('not json', /JSON/);
    fails('null', /탭 목록/);
    fails('{"tasks":3}', /탭 목록/);
    fails('{"version":4,"lists":[]}', /새로운 버전/);
    fails('{"version":3,"lists":[{"name":"x"}]}', /손상된 탭/);
});

test('정리: 잘못된 설정 값은 버리고 기본값을 쓴다', () => {
    const state = normalizeState({
        version: 3, title: '  ', theme: 'neon', background: 5,
        settings: { reset: { cycle: 'hourly', time: '25:00', weekday: 9, monthday: 0 }, alarm: { enabled: 'yes' } },
        lists: [{ name: 'A', tasks: [], overrides: { reset: { time: '07:30', weekday: '1' } }, lastResetAt: null }]
    }, now);
    assert.deepEqual(state.settings, createDefaultState(now).settings);
    assert.deepEqual([state.title, state.theme, state.background], ['Task Tracker', 'system', 'dots']);
    assert.deepEqual(state.lists[0].overrides, { reset: { time: '07:30' }, alarm: {}, display: {} });
    assert.equal(state.activeListId, state.lists[0].id);
});

test('초기화: 탭마다 자기 주기와 시각을 따른다', () => {
    const start = new Date(2026, 11, 22, 4);
    const state = createDefaultState(start);
    state.lists = [
        createList('기본값', start),
        createList('07:00', start, { reset: { time: '07:00' } }),
        createList('안 함', start, { reset: { cycle: 'none' } })
    ];
    state.lists.forEach(list => list.tasks.push({ id: 't', name: 't', done: true, categoryId: list.categories[0].id }));
    const doneAt = (...parts) => applyResets(state, new Date(...parts)).state.lists.map(list => list.tasks[0].done);
    assert.deepEqual(doneAt(2026, 11, 22, 4, 59), [true, true, true]);
    assert.deepEqual(doneAt(2026, 11, 22, 5, 0), [false, true, true]);
    assert.deepEqual(doneAt(2026, 11, 22, 7, 0), [false, false, true]);
    assert.equal(state.lists[0].tasks[0].done, true, '원본 상태는 바뀌지 않는다');
});

test('초기화: 05:00 에 풀린 뒤 다시 체크하면 새로고침해도 남는다', () => {
    const state = createDefaultState(new Date(2026, 11, 21, 9));
    state.lists[0].tasks.push({ id: 't', name: 't', done: true, categoryId: state.lists[0].categories[0].id });
    const after = applyResets(state, new Date(2026, 11, 22, 5, 0, 1)).state;
    assert.equal(after.lists[0].tasks[0].done, false);
    after.lists[0].tasks[0].done = true;
    assert.equal(applyResets(after, new Date(2026, 11, 22, 8)).state.lists[0].tasks[0].done, true);
});

test('초기화: 시각을 바꿔도 그 자리에서 풀리지 않고 다음 경계부터 적용된다', () => {
    const before = createDefaultState(new Date(2026, 11, 22, 6));
    before.lists[0].tasks.push({ id: 't', name: 't', done: true, categoryId: before.lists[0].categories[0].id });
    const changed = structuredClone(before);
    changed.settings.reset.time = '11:00';
    const after = rebaseResets(before, changed, now);
    assert.equal(applyResets(after, now).changed, false);
    assert.equal(applyResets(after, new Date(2026, 11, 23, 11)).state.lists[0].tasks[0].done, false);
});

test('초기화: 시계가 앞서 있던 기록은 지금으로 당긴다', () => {
    const state = createDefaultState(new Date(2027, 5, 1));
    const fixed = applyResets(state, now);
    assert.equal(fixed.state.lists[0].lastResetAt, now.getTime());
    assert.equal(applyResets(fixed.state, new Date(2026, 11, 23, 5)).changed, true);
});

test('알람: 같은 시각은 한 번으로 묶고 꺼진 탭은 뺀다', () => {
    const state = createDefaultState(now);
    state.settings.alarm.enabled = true;
    state.lists = [
        createList('A', now, { alarm: { sound: 'none' } }), createList('B', now),
        createList('C', now, { alarm: { enabled: false } }), createList('D', now, { alarm: { time: '21:00' } })
    ];
    assert.deepEqual(collectAlarms(state).map(({ time, sound, lists }) => [time, sound, lists.map(({ name }) => name)]),
        [['09:00', 'beep', ['A', 'B']], ['21:00', 'beep', ['D']]]);
});

test('순서: 앞뒤로 옮기고, 다른 카테고리로 끌면 그쪽에 속한다', () => {
    const list = { tasks: ['a', 'b', 'c'].map(id => ({ id, categoryId: id === 'c' ? 'y' : 'x' })) };
    const ids = result => result.tasks.map(task => task.id).join('');
    assert.equal(ids(moveTask(list, 'a', 'c', false)), 'bac');
    assert.equal(ids(moveTask(list, 'a', 'c', true)), 'bca');
    assert.equal(moveTask(list, 'a', 'c', true).tasks.at(-1).categoryId, 'y');
    assert.equal(moveTask(list, 'a', 'a', true), list);
    assert.equal(moveTask(list, 'a', 'zzz', true), list);
});

// --- 삭제와 실행 취소 ---

const later = new Date(now.getTime() + 5000);

function undoState(taskNames, categoryOf = () => 0) {
    const state = createDefaultState(now);
    const [list] = state.lists;
    list.categories.push({ id: 'game', name: '게임' });
    list.tasks = taskNames.map((name, index) => ({ id: name, name, done: false, categoryId: list.categories[categoryOf(name, index)].id }));
    return state;
}

function removeAll(state, ids) {
    const removed = [];
    for (const id of ids) {
        const result = removeTask(state, id, removed, now);
        state = result.state;
        removed.push(result.removed);
    }
    return { state, removed };
}

const permutations = items => (items.length < 2 ? [items]
    : items.flatMap((item, index) => permutations(items.toSpliced(index, 1)).map(rest => [item, ...rest])));

test('실행 취소: 모든 값이 원래 탭, 원래 자리로 돌아온다', () => {
    const state = undoState(['A', 'B', 'C'], name => (name === 'B' ? 1 : 0));
    Object.assign(state.lists[0].tasks[1], { done: true, memo: { any: 1 } });
    const { state: after, removed } = removeTask(state, 'B', [], now);
    assert.deepEqual(names(after.lists[0]), ['A', 'C']);
    assert.deepEqual(names(state.lists[0]), ['A', 'B', 'C'], '원본은 바꾸지 않는다');
    const other = { ...after, activeListId: after.lists[1].id };
    const restored = restoreTask(other, removed, later);
    assert.equal(restored.listId, state.lists[0].id);
    assert.deepEqual(restored.state, { ...state, activeListId: state.lists[1].id }, '보고 있는 탭은 그대로 둔다');
});

test('실행 취소: 여러 개를 어떤 순서로 지우고 되돌려도 자리가 맞는다', () => {
    const state = undoState(['A', 'B', 'C', 'D', 'E'], (_, index) => index % 2);
    for (const deleted of [...permutations(['B', 'C', 'D']), ...permutations(['A', 'B', 'E']), ...permutations(['A', 'B', 'C', 'D', 'E'])]) {
        const { state: after, removed } = removeAll(state, deleted);
        for (const order of permutations(removed)) {
            const result = order.reduce((current, item) => restoreTask(current, item, later).state, after);
            assert.deepEqual(result, state, `${deleted} 삭제, ${order.map(({ task }) => task.id)} 되돌리기`);
        }
    }
});

test('실행 취소: 일부만 되돌리고 또 지워도 자리가 맞는다', () => {
    const state = undoState(['A', 'B', 'C', 'D']);
    const { state: after, removed: [b, c] } = removeAll(state, ['B', 'C']);
    const withC = restoreTask(after, c, later).state;
    const again = removeTask(withC, 'D', [b], later);
    const result = restoreTask(restoreTask(again.state, again.removed, later).state, b, later).state;
    assert.deepEqual(names(result.lists[0]), ['A', 'B', 'C', 'D']);
});

test('실행 취소: 그 사이 추가·수정·정렬한 내용을 덮어쓰지 않는다', () => {
    const { state, removed: [removed] } = removeAll(undoState(['A', 'B', 'C']), ['C']);
    const [list] = state.lists;
    list.tasks[0].name = '고침';
    list.tasks[0].done = true;
    list.tasks.push({ id: 'N', name: 'N', done: false, categoryId: list.categories[0].id });
    state.title = '새 제목';
    const result = restoreTask(state, removed, later).state;
    assert.deepEqual(names(result.lists[0]), ['고침', 'B', 'C', 'N']);
    assert.equal(result.lists[0].tasks[0].done, true);
    assert.equal(result.title, '새 제목');

    // 앞에 있던 A 를 맨 뒤로 옮겼어도 B 는 C 앞으로 돌아온다
    const moved = removeAll(undoState(['A', 'B', 'C', 'D']), ['B']);
    moved.state.lists[0] = moveTask(moved.state.lists[0], 'A', 'D', true);
    assert.deepEqual(names(restoreTask(moved.state, moved.removed[0], later).state.lists[0]), ['B', 'C', 'D', 'A']);

    // 다른 카테고리의 이웃이 옮겨 가도 같은 카테고리 안의 순서는 지킨다
    const mixed = removeAll(undoState(['x1', 'y1', 'x2', 'y2'], name => (name[0] === 'y' ? 1 : 0)), ['y2']);
    mixed.state.lists[0] = moveTask(mixed.state.lists[0], 'x2', 'x1', false);
    const order = names(restoreTask(mixed.state, mixed.removed[0], later).state.lists[0]);
    assert.deepEqual(order.filter(name => name[0] === 'y'), ['y1', 'y2']);
});

test('실행 취소: 카테고리가 없어졌으면 같은 이름, 그것도 없으면 첫 카테고리로', () => {
    const { state, removed: [removed] } = removeAll(undoState(['A', 'B'], () => 1), ['B']);
    const [list] = state.lists;
    list.categories = [list.categories[0]];
    list.tasks[0].categoryId = list.categories[0].id;
    let result = restoreTask(state, removed, later).state;
    assert.equal(result.lists[0].tasks[1].categoryId, list.categories[0].id);
    assert.deepEqual(normalizeState(JSON.parse(JSON.stringify(result)), later), result);
    list.categories.push({ id: 'game2', name: '게임' });
    result = restoreTask(state, removed, later).state;
    assert.equal(result.lists[0].tasks[1].categoryId, 'game2');
});

test('실행 취소: 탭이 없어졌으면 보고 있는 탭 끝으로', () => {
    const { state, removed: [removed] } = removeAll(undoState(['A', 'B'], () => 1), ['A']);
    const [, list] = state.lists;
    list.tasks.push({ id: 'N', name: 'N', done: false, categoryId: list.categories[0].id });
    const result = restoreTask({ ...state, lists: [list], activeListId: list.id }, removed, later);
    assert.equal(result.listId, list.id);
    assert.deepEqual(names(result.state.lists[0]), ['N', 'A']);
    assert.equal(result.state.lists[0].tasks[1].categoryId, list.categories[0].id);
    assert.deepEqual(normalizeState(JSON.parse(JSON.stringify(result.state)), later), result.state);
});

test('실행 취소: 이미 있는 항목은 두 번 넣지 않고, 이미 없는 항목은 지울 것이 없다', () => {
    const state = undoState(['A', 'B']);
    const { state: after, removed } = removeTask(state, 'A', [], now);
    assert.deepEqual(restoreTask(state, removed, later), { state, listId: null });
    assert.deepEqual(removeTask(after, 'A', [], now), { state: after, removed: null });
});

test('실행 취소: 지워져 있는 동안 초기화 시각이 지났으면 체크가 풀린 채 돌아온다', () => {
    const before = new Date(2026, 11, 22, 4, 59, 55);
    const after = new Date(2026, 11, 22, 5, 0, 1);
    const state = createDefaultState(before);
    const [daily, weekly] = state.lists;
    for (const list of [daily, weekly]) list.tasks.push({ id: list.name, name: list.name, done: true, categoryId: list.categories[0].id });
    const first = removeTask(state, '매일', [], before);
    const second = removeTask(first.state, '매주', [first.removed], before);
    const reset = applyResets(second.state, after).state;
    assert.equal(restoreTask(reset, first.removed, after).state.lists[0].tasks[0].done, false);
    assert.equal(restoreTask(reset, second.removed, after).state.lists[1].tasks[0].done, true, '경계가 없던 탭은 그대로');
});

test('실행 취소: 10초가 되기 직전까지만 된다', () => {
    const { removed } = removeTask(undoState(['A']), 'A', [], now);
    assert.equal(UNDO_MS, 10000);
    assert.equal(canUndo(removed, now.getTime() + 9999), true);
    assert.equal(canUndo(removed, now.getTime() + 10000), false);
});

test('실행 취소: 지운 항목은 알람의 남은 개수에서 빠졌다가 되돌리면 다시 들어간다', () => {
    const state = undoState(['A', 'B']);
    state.settings.alarm.enabled = true;
    const count = current => collectAlarms(current)[0].lists[0].remaining;
    const { state: after, removed } = removeTask(state, 'A', [], now);
    assert.deepEqual([count(state), count(after), count(restoreTask(after, removed, later).state)], [2, 1, 2]);
});
