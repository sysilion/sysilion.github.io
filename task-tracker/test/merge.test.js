import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyResets, createDefaultState, createList, moveTask, normalizeState, toExport } from '../data.js';
import {
    MAX_TOMBSTONES, TOMBSTONE_MS, combineStates, emptyDoc, isUntouched, lastStamp, mergeDocs, parseDoc, pruneDoc, recordState,
    rescueUnsent, serialize, toState
} from '../merge.js';
import { allTasks, findTask, randomFrom, shared } from './helpers.js';

const at = (...parts) => new Date(2026, 11, ...parts);
const now = at(22, 12); // 화요일
const [A, B, C] = ['aaaaaa', 'bbbbbb', 'cccccc'];
const HOUR = 3600 * 1000;

function sample(ids = ['a', 'b', 'c'], time = now) {
    const state = createDefaultState(time);
    state.lists[0].tasks = ids.map(id => ({ id, name: id, done: false, categoryId: state.lists[0].categories[0].id }));
    return state;
}
/** 문서를 화면 상태로 바꿔 고친 뒤 다시 적는다 */
function edit(doc, device, time, mutate) {
    const state = toState(doc, createDefaultState(time), time);
    mutate(state);
    return recordState(doc, state, time, device);
}
const stateOf = (doc, time = now) => toState(doc, createDefaultState(time), time);
const ids = (doc, time) => stateOf(doc, time).lists[0].tasks.map(({ id }) => id).join('');
const remove = id => state => { state.lists.forEach(list => { list.tasks = list.tasks.filter(task => task.id !== id); }); };
const change = (id, values) => state => { Object.assign(findTask(state, id), values); };

test('문서: 상태를 적었다 되돌리면 그대로이고, 다시 적어도 바뀌지 않는다', () => {
    const state = sample();
    state.title = '내 목록';
    state.lists[1].overrides.alarm = { enabled: true, time: '21:00' };
    state.lists[0].tasks[1].done = true;
    state.lists[0].categories.push({ id: 'game', name: '게임' });
    const doc = recordState(emptyDoc(), state, now, A);
    assert.deepEqual(toState(doc, state, now), state);
    assert.equal(recordState(doc, state, now, A), doc);
    assert.deepEqual(parseDoc(serialize(doc)), doc);
});

test('합치기: 다른 항목, 같은 항목의 다른 칸은 모두 남고 같은 칸은 나중 것이 남는다', () => {
    const base = recordState(emptyDoc(), sample(), now, A);
    const one = edit(base, A, at(22, 13), change('a', { name: 'A 에서 고침', done: true }));
    let two = edit(base, B, at(22, 14), change('a', { name: 'B 에서 고침' }));
    two = edit(two, B, at(22, 14, 1), change('b', { name: '둘째' }));
    const merged = stateOf(mergeDocs(one, two), at(22, 15));
    assert.deepEqual(allTasks(merged).map(({ name, done }) => [name, done]), [['B 에서 고침', true], ['둘째', false], ['c', false]]);
});

test('합치기: 양쪽에서 추가하고 순서를 바꿔도 모두 남는다', () => {
    const base = recordState(emptyDoc(), sample(), now, A);
    const one = edit(base, A, at(22, 13), state => { state.lists[0] = moveTask(state.lists[0], 'c', 'a', false); });
    const two = edit(base, B, at(22, 13), state => { state.lists[0].tasks.push({ ...state.lists[0].tasks[0], id: 'd', name: 'd' }); });
    assert.equal(ids(mergeDocs(one, two)), 'cabd');
});

test('합치기: 탭, 카테고리, 탭별 설정, 전체 설정도 칸마다 합친다', () => {
    const base = recordState(emptyDoc(), sample(), now, A);
    const one = edit(base, A, at(22, 13), state => {
        state.lists[0].name = '아침';
        state.lists[0].overrides.alarm.time = '07:00';
        state.settings.display.hideDone = true;
    });
    const two = edit(base, B, at(22, 14), state => {
        state.lists[0].categories.push({ id: 'game', name: '게임' });
        state.lists[0].overrides.alarm.enabled = true;
        state.settings.alarm.time = '10:00';
        state.lists.push(createList('새 탭', now));
        state.lists.reverse();
    });
    const merged = stateOf(mergeDocs(one, two));
    assert.deepEqual(merged.lists.map(({ name }) => name), ['새 탭', '매주', '아침']);
    assert.deepEqual(merged.lists[2].overrides.alarm, { enabled: true, time: '07:00' });
    assert.deepEqual(merged.lists[2].categories.map(({ name }) => name), ['기본', '게임']);
    assert.deepEqual([merged.settings.display.hideDone, merged.settings.alarm.time], [true, '10:00']);
});

test('삭제: 오래 꺼져 있던 기기의 수정이 지운 항목을 되살리지 않는다', () => {
    const base = recordState(emptyDoc(), sample(), now, A);
    const deleted = edit(base, A, at(22, 13), remove('a'));
    const stale = edit(base, B, at(22, 20), change('a', { name: '늦은 수정' }));
    assert.equal(ids(mergeDocs(deleted, stale)), 'bc');
    const cleaned = pruneDoc(deleted, new Date(now.getTime() + TOMBSTONE_MS + 24 * HOUR));
    assert.equal(cleaned.tasks.a, undefined, '오래된 삭제 표시는 정리한다');
    assert.equal(ids(mergeDocs(stale, cleaned)), 'bc', '삭제 표시를 정리한 뒤에도 되살아나지 않는다');
});

test('삭제: 실행 취소하면 다른 기기에서도 내용 그대로 돌아온다', () => {
    const base = recordState(emptyDoc(), sample(), now, A);
    const deleted = edit(base, A, at(22, 13), remove('b'));
    const other = mergeDocs(base, deleted);
    assert.equal(ids(other), 'ac');
    const undone = edit(deleted, A, at(22, 13, 0, 5), state => { state.lists[0].tasks.splice(1, 0, { ...findTask(stateOf(base), 'b') }); });
    assert.equal(ids(mergeDocs(other, undone)), 'abc');
    assert.equal(ids(mergeDocs(mergeDocs(undone, other), deleted)), 'abc', '늦게 도착한 삭제가 다시 지우지 않는다');
});

test('삭제: 지운 탭에 다른 기기가 넣은 항목은 남은 탭으로 옮긴다', () => {
    const base = recordState(emptyDoc(), sample(), now, A);
    const deleted = edit(base, A, at(22, 13), state => { state.lists.shift(); });
    const added = edit(base, B, at(22, 13), state => { state.lists[0].tasks.push({ ...state.lists[0].tasks[0], id: 'new', name: '새 항목' }); });
    const merged = mergeDocs(deleted, added);
    assert.deepEqual(stateOf(merged).lists.map(({ name, tasks }) => [name, tasks.map(task => task.name)]), [['매주', ['새 항목']]]);
    const healed = recordState(merged, stateOf(merged), at(22, 14), A);
    assert.equal(recordState(healed, stateOf(healed), at(22, 15), A), healed, '한 번 적으면 더 바뀌지 않는다');
});

test('삭제: 두 기기가 서로 다른 탭을 지워 하나도 안 남으면 어느 기기에서나 같은 탭이 남는다', () => {
    const base = recordState(emptyDoc(), sample([]), now, A);
    const one = edit(base, A, at(22, 13), state => { state.lists.shift(); });
    const two = edit(base, B, at(22, 14), state => { state.lists.pop(); });
    const [left, right] = [stateOf(mergeDocs(one, two)), stateOf(mergeDocs(two, one))];
    assert.equal(left.lists.length, 1);
    assert.deepEqual(shared(left), shared(right));
});

test('삭제 표시: 개수가 넘치면 오래된 것부터 정리한다', () => {
    let doc = recordState(emptyDoc(), sample(Array.from({ length: MAX_TOMBSTONES + 5 }, (_, i) => `t${i}`)), now, A);
    for (let i = 0; i < 5; i += 1) doc = edit(doc, A, new Date(now.getTime() + i + 1), remove(`t${i}`));
    doc = edit(doc, A, at(22, 13), state => { state.lists[0].tasks = []; });
    const pruned = pruneDoc(doc, at(22, 13));
    assert.equal(Object.keys(pruned.tasks).length, MAX_TOMBSTONES);
    assert.equal(pruneDoc(pruned, at(22, 13)), pruned);
});

test('삭제 표시: 정리한 뒤 돌아온 기기가 아직 올리지 못한 항목은 남는다', () => {
    const base = recordState(emptyDoc(), sample(), now, A);
    const offline = edit(base, B, at(22, 13), state => { state.lists[0].tasks.push({ ...state.lists[0].tasks[0], id: 'x', name: '못 올림' }); });
    const later = new Date(now.getTime() + 2 * TOMBSTONE_MS);
    const remote = pruneDoc(edit(edit(base, A, at(22, 14), remove('a')), A, new Date(later - HOUR), change('b', { name: 'b2' })), later);
    assert.notEqual(remote.gc, '');
    const merged = mergeDocs(rescueUnsent(offline, remote, lastStamp(base), later, B), remote);
    assert.equal(ids(merged, later), 'bcx', '지운 a 는 안 돌아오고, 올리지 못한 x 는 남는다');
});

// --- 초기화와 체크 ---

test('초기화: 넘긴 것만으로는 문서가 바뀌지 않는다', () => {
    const state = sample();
    state.lists[0].tasks[0].done = true;
    const doc = recordState(emptyDoc(), state, now, A);
    const next = at(23, 5, 0, 1);
    const reset = applyResets(toState(doc, state, now), next).state;
    assert.equal(findTask(reset, 'a').done, false);
    assert.equal(recordState(doc, reset, next, A), doc);
});

test('초기화: 경계 전의 체크가 늦게 올라와도 새 주기에서 살아나지 않는다', () => {
    const base = recordState(emptyDoc(), sample(), now, A);
    const late = edit(base, B, at(23, 4, 50), change('a', { done: true }));
    const fresh = edit(base, A, at(23, 6), change('b', { done: true }));
    const merged = stateOf(mergeDocs(fresh, late), at(23, 7));
    assert.deepEqual(allTasks(merged).map(({ done }) => done), [false, true, false]);
});

test('초기화: 체크를 매일 초기화하던 탭의 시각을 바꿔도 지난 주기의 늦은 체크는 살아나지 않는다', () => {
    const base = recordState(emptyDoc(), sample(), at(21, 12), A);
    const late = edit(base, B, at(21, 20), change('a', { done: true }));
    let doc = edit(base, A, at(22, 6), change('b', { done: true }));
    const state = stateOf(doc, at(22, 12));
    state.settings.reset.time = '11:00';
    state.lists.forEach(list => { list.lastResetAt = at(22, 12).getTime(); });
    doc = recordState(doc, state, at(22, 12), A);
    const checks = time => allTasks(stateOf(mergeDocs(doc, late), time)).map(({ done }) => done);
    assert.deepEqual(checks(at(22, 13)), [false, true, false], '바꾼 직후 오늘 체크는 그대로');
    assert.deepEqual(checks(at(23, 10, 59)), [false, true, false]);
    assert.deepEqual(checks(at(23, 11)), [false, false, false], '다음 경계에 풀린다');
});

test('초기화: 시계가 크게 앞선 기기의 체크도 다음 초기화에 풀린다', () => {
    const base = recordState(emptyDoc(), sample(), now, A);
    const wrong = edit(base, B, new Date(2027, 11, 22), change('a', { done: true }));
    const state = stateOf(mergeDocs(base, wrong));
    const fixed = recordState(mergeDocs(base, wrong), state, now, A);
    assert.equal(findTask(stateOf(fixed), 'a').done, true);
    assert.equal(findTask(stateOf(fixed, at(23, 6)), 'a').done, false);
});

test('시계: 느린 기기에서 고쳐도 그 기기가 본 값보다 나중이 된다', () => {
    const base = recordState(emptyDoc(), sample(), now, A);
    const slow = edit(base, B, new Date(now - 10 * 60 * 1000), change('a', { name: '느린 시계' }));
    assert.equal(findTask(stateOf(mergeDocs(base, slow)), 'a').name, '느린 시계');
});

// --- 읽기 검증 ---

test('읽기: 비었거나 깨졌거나 새 형식인 문서는 이유를 구별해 거부한다', () => {
    for (const text of ['', '{', 'null', '[]', '{}', '{"app":"x","format":1}', serialize(emptyDoc()), '{"app":"task-tracker-sync","format":1,"lists":{"a":{}}}']) {
        assert.throws(() => parseDoc(text), { code: 'broken' }, text);
    }
    assert.throws(() => parseDoc('{"app":"task-tracker-sync","format":2}'), { code: 'newer' });
});

test('읽기: 잘못된 칸은 버리고, 나온 상태는 가져오기 검증을 그대로 통과한다', () => {
    const doc = JSON.parse(serialize(recordState(emptyDoc(), sample(), now, A)));
    const [listId] = Object.keys(doc.lists);
    const stamp = doc.tasks.a.x[1];
    doc.settings = { 'reset.time': ['99:99', stamp], 'x.y': [1, stamp], title: [5, stamp], background: ['neon', stamp] };
    Object.assign(doc.lists[listId], { since: 'x', cats: null });
    Object.assign(doc.tasks.a, { name: 7, pos: ['1', stamp], done: [-1, stamp], at: [[listId], stamp] });
    doc.tasks.b.name[1] = '~~~~';
    doc.tasks.bad = { x: [0, 'nope'] };
    doc.tasks.constructor = doc.tasks.c;
    doc.gc = 5;
    const state = stateOf(parseDoc(JSON.stringify(doc)));
    assert.deepEqual(normalizeState(JSON.parse(JSON.stringify(state)), now), state);
    assert.equal(allTasks(state).length, 3);
    assert.equal(state.settings.reset.time, '05:00');
});

// --- 처음 만나는 두 상태 ---

test('첫 연결: 손대지 않은 기본 데이터를 알아본다', () => {
    const state = createDefaultState(now);
    assert.equal(isUntouched(state), true);
    assert.equal(isUntouched({ ...state, theme: 'dark', activeListId: state.lists[1].id }), true, '기기별 값은 보지 않는다');
    assert.equal(isUntouched(sample(['a'])), false);
    assert.equal(isUntouched({ ...state, title: '내 목록' }), false);
});

test('첫 연결: 합치면 이름이 같은 탭은 하나가 되고 기본 탭과 기본 설정은 섞이지 않는다', () => {
    const stored = sample(['a', 'b']);
    stored.title = '저장된 제목';
    stored.settings.reset.time = '06:00';
    stored.lists[1].name = '게임';
    const local = sample(['b', 'c']);
    local.lists[0].tasks[0].name = '이 기기의 b';
    local.settings.alarm.time = '10:00';
    local.lists.push(createList('운동', now));
    const merged = normalizeState(combineStates(local, stored), now);
    assert.deepEqual(merged.lists.map(({ name, tasks }) => [name, tasks.map(task => task.name)]), [['매일', ['a', '이 기기의 b', 'c']], ['게임', []], ['운동', []]]);
    assert.deepEqual([merged.title, merged.settings.reset.time, merged.settings.alarm.time], ['저장된 제목', '06:00', '10:00']);
    assert.equal(merged.lists[0].categories.length, 1);
});

test('첫 연결: 내보내기 파일로 옮겨 쓰던 두 기기는 겹치지 않고 합쳐진다', () => {
    const stored = sample(['a', 'b']);
    const local = normalizeState(JSON.parse(toExport(stored, now)), now);
    local.lists[0].tasks.push({ ...local.lists[0].tasks[0], id: 'c', name: 'c' });
    const merged = combineStates(local, stored);
    assert.deepEqual(allTasks(merged).map(({ id }) => id), ['a', 'b', 'c']);
    assert.equal(merged.lists.length, 2);
});

// --- 합치기 법칙 ---

test('합치기: 어떤 순서로 몇 번을 합쳐도 같다', () => {
    for (let seed = 1; seed <= 60; seed += 1) {
        const random = randomFrom(seed);
        const start = recordState(emptyDoc(), sample(['a', 'b', 'c', 'd']), now, A);
        const docs = [A, B, C].map((device, index) => {
            let doc = start;
            let time = now.getTime() + random(3) * HOUR;
            for (let step = 0; step < 12; step += 1) {
                time += random(20) * HOUR;
                doc = edit(doc, device, new Date(time), state => {
                    const tasks = allTasks(state);
                    const list = state.lists[random(state.lists.length)];
                    const task = tasks[random(tasks.length || 1)];
                    const action = random(8);
                    if (action === 0 || !task) list.tasks.push({ id: `${index}-${step}`, name: 'n', done: false, categoryId: list.categories[0].id });
                    else if (action === 1) task.name = `${index}-${step}`;
                    else if (action === 2) task.done = !task.done;
                    else if (action <= 4) remove(task.id)(state);
                    else if (action === 5) list.tasks.reverse();
                    else if (action === 6 && state.lists.length > 1) state.lists.splice(random(state.lists.length), 1);
                    else list.overrides.reset.time = `0${random(9)}:00`;
                });
                if (random(6) === 0) doc = pruneDoc(doc, new Date(time + TOMBSTONE_MS - random(48) * HOUR));
            }
            return doc;
        });
        const [a, b, c] = docs;
        const text = serialize(mergeDocs(mergeDocs(a, b), c));
        assert.equal(serialize(mergeDocs(a, mergeDocs(b, c))), text, `결합 ${seed}`);
        assert.equal(serialize(mergeDocs(c, mergeDocs(b, a))), text, `교환 ${seed}`);
        assert.equal(serialize(mergeDocs(mergeDocs(mergeDocs(c, a), b), mergeDocs(a, a))), text, `반복 ${seed}`);
    }
});
