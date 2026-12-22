/*
 * 동기화 문서의 모양과 합치기. DOM·저장소·네트워크를 쓰지 않는 순수 함수만 둔다. Firebase 와 Gist 가 함께 쓴다.
 *
 * 문서는 [값, 도장] 칸의 모음이고, 같은 칸은 도장이 큰(나중) 쪽이 남는다. 도장은 시각과 기기 번호를 이은 글자다.
 * 항목·탭·카테고리의 x 칸은 [지워졌는지, 도장] 이다. x 가 다르면 큰 쪽의 내용 전체를 쓰므로,
 * 지운 뒤 늦게 도착한 옛 수정은 버려지고 실행 취소로 다시 넣은 것은 통째로 돌아온다.
 *
 * 체크는 참·거짓이 아니라 '체크한 시각'으로 적는다. 풀렸는지는 기기마다 초기화 시각과 견줘 계산하므로
 * 초기화 때문에 쓸 것이 없고, 초기화 전의 체크가 늦게 도착해도 새 주기의 체크로 살아나지 않는다.
 */
import { needsReset, periodStart } from './schedule.js';
import {
    BACKGROUNDS, DEFAULT_SETTINGS, DEFAULT_TITLE, VERSION, createDefaultState, effectiveSettings, isValidSetting, normalizeState
} from './data.js';

export const APP = 'task-tracker-sync';
export const FORMAT = 1;
// Firestore 문서 한도 1 MiB, Gist API 가 자르지 않는 한도 1 MB 보다 작게 잡는다. firestore.rules 와 같은 값이다.
export const MAX_BYTES = 512 * 1024;

const DAY_MS = 24 * 60 * 60 * 1000;
export const TOMBSTONE_MS = 180 * DAY_MS;
export const MAX_TOMBSTONES = 2000;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** 읽을 수 없는 원격 데이터. code 는 'broken'(손상) 또는 'newer'(이 앱보다 새 형식) */
export class DocError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
    }
}

// --- 도장 -----------------------------------------------------------------------

const STAMP = /^[0-9a-z]{15}$/;
const TIME_LENGTH = 9;

export const makeStamp = (time, device) => time.toString(36).padStart(TIME_LENGTH, '0') + device;
const stampTime = stamp => (stamp ? parseInt(stamp.slice(0, TIME_LENGTH), 36) : 0);
const later = (a, b) => (a > b ? a : b);

/** 문서에서 가장 나중 도장 */
export function lastStamp(doc) {
    let last = doc.gc;
    const visit = value => {
        if (Array.isArray(value)) last = later(last, value[1]);
        else if (isObject(value)) Object.values(value).forEach(visit);
    };
    [doc.settings, doc.lists, doc.tasks].forEach(visit);
    return last;
}

// 이미 본 도장보다 항상 크게 찍는다. 시계가 느린 기기에서 고쳐도 그 기기가 본 값보다 나중이 된다.
const nextStamp = (now, device, ...docs) => makeStamp(Math.max(now, ...docs.map(doc => stampTime(lastStamp(doc)) + 1)), device);

// --- 합치기 ---------------------------------------------------------------------

const isAlive = item => item?.x[0] === 0;

function mergeCell(a, b) {
    if (!a || !b) return a ?? b;
    if (a[1] !== b[1]) return a[1] > b[1] ? a : b;
    return JSON.stringify(a[0]) >= JSON.stringify(b[0]) ? a : b;
}

function mergeCells(a = {}, b = {}) {
    const result = {};
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) result[key] = mergeCell(a[key], b[key]);
    return result;
}

function mergeItem(a, b, gcA, gcB) {
    if (!same(a.x, b.x)) return a.x[1] > b.x[1] || (a.x[1] === b.x[1] && a.x[0] > b.x[0]) ? a : b;
    const { set, cats, ...cells } = a;
    const { set: otherSet, cats: otherCats, ...otherCells } = b;
    const result = mergeCells(cells, otherCells);
    if (set || otherSet) result.set = mergeCells(set, otherSet);
    if (cats || otherCats) result.cats = mergeItems(cats, otherCats, gcA, gcB);
    return result;
}

function mergeItems(a = {}, b = {}, gcA, gcB) {
    const result = {};
    for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (a[id] && b[id]) result[id] = mergeItem(a[id], b[id], gcA, gcB);
        // 한쪽에만 있는데 그쪽이 이미 정리한 때보다 먼저 생겼으면, 지워진 뒤 삭제 표시까지 정리된 것이다
        else if (a[id] ? a[id].x[1] >= gcB : b[id].x[1] >= gcA) result[id] = a[id] ?? b[id];
    }
    return result;
}

/** 두 문서를 합친다. 순서를 바꾸거나 여러 번 합쳐도 결과가 같다. */
export function mergeDocs(a, b) {
    const gc = later(a.gc, b.gc);
    return {
        app: APP,
        format: FORMAT,
        id: later(a.id, b.id),
        gc,
        settings: mergeCells(a.settings, b.settings),
        lists: sweepItems(mergeItems(a.lists, b.lists, a.gc, b.gc), gc),
        tasks: sweepItems(mergeItems(a.tasks, b.tasks, a.gc, b.gc), gc)
    };
}

/** limit 보다 먼저 찍힌 삭제 표시를 버린다 */
function sweepItems(items, limit) {
    return Object.fromEntries(Object.entries(items)
        .filter(([, item]) => isAlive(item) || item.x[1] >= limit)
        .map(([id, item]) => [id, item.cats ? { ...item, cats: sweepItems(item.cats, limit) } : item]));
}

/** id 는 저장본을 새로 만들 때마다 다르다. id 가 다른 문서끼리는 삭제 기록이 이어지지 않으므로 mergeDocs 로 합치면 안 된다. */
export const emptyDoc = (id = '000000') => ({ app: APP, format: FORMAT, id, gc: '', settings: {}, lists: {}, tasks: {} });

// --- 체크와 초기화 -----------------------------------------------------------------

/** 문서에서 이 탭에 적용되는 초기화 설정 */
function resetOf(doc, list) {
    return Object.fromEntries(Object.entries(DEFAULT_SETTINGS.reset).map(([field, fallback]) => {
        const key = `reset.${field}`;
        return [field, list.set?.[key]?.[0] ?? doc.settings[key]?.[0] ?? fallback];
    }));
}

/**
 * 이 시각 이후의 체크만 살아 있다. since = [설정을 바꾼 때, 그때 살아 있던 체크의 기준].
 * 초기화 설정을 바꿔도 다음 경계까지는 체크가 그대로 남아야 하므로, 바꾼 뒤 첫 경계 전에는 옛 기준을 쓴다.
 */
function checkedFrom(reset, [changedAt, from], time) {
    const start = periodStart(reset, new Date(time))?.getTime() ?? 0;
    return start > changedAt ? start : from;
}

const isDone = (checkedAt, from) => checkedAt > 0 && checkedAt >= from;

/** 이 기기의 초기화가 지금 주기에 한 체크까지 풀지 않도록, 살아 있는 체크인지 문서로 확인한다 */
export function isCheckedNow(doc, taskId, now) {
    const task = doc.tasks[taskId];
    const list = isAlive(task) && doc.lists[task.at[0][0]];
    if (!isAlive(list)) return false;
    return isDone(task.done[0], checkedFrom(resetOf(doc, list), list.since[0], now.getTime()));
}

// --- 상태 → 문서 ------------------------------------------------------------------

/** 순서가 바뀐 것만 새 자리 값을 받는다. ids 는 원하는 순서, current 는 지금 자리 값(없으면 undefined). */
function placeInOrder(ids, current) {
    const before = ids.map(current);
    const inOrder = ids.every((id, i) => before[i] !== undefined
        && (i === 0 || before[i - 1] < before[i] || (before[i - 1] === before[i] && ids[i - 1] < id)));
    if (inOrder) return before;

    // 가장 긴 증가 부분열은 그대로 두고 나머지만 그 사이에 넣는다
    const length = [];
    const previous = [];
    let best = -1;
    before.forEach((value, i) => {
        if (value === undefined) return;
        [length[i], previous[i]] = [1, -1];
        for (let j = 0; j < i; j += 1) {
            if (before[j] < value && length[j] + 1 > length[i]) [length[i], previous[i]] = [length[j] + 1, j];
        }
        if (best === -1 || length[i] > length[best]) best = i;
    });
    const result = ids.map(() => undefined);
    for (let i = best; i >= 0; i = previous[i]) result[i] = before[i];

    for (let i = 0; i < ids.length; i += 1) {
        if (result[i] !== undefined) continue;
        let end = i;
        while (end < ids.length && result[end] === undefined) end += 1;
        const [low, high] = [result[i - 1], result[end]];
        const step = low === undefined || high === undefined ? 1 : (high - low) / (end - i + 1);
        const start = low ?? (high === undefined ? 0 : high - (end - i + 1));
        for (let k = i; k < end; k += 1) result[k] = start + step * (k - i + 1);
    }
    // 같은 틈에 계속 끼워 넣어 소수 자리가 모자라면 전부 다시 매긴다
    const valid = result.every((value, i) => i === 0 || result[i - 1] < value);
    return valid ? result : ids.map((_, i) => i + 1);
}

/**
 * 화면 상태와 문서의 차이를 '이 기기에서 지금 바꾼 것'으로 적는다. 바뀐 것이 없으면 같은 객체를 돌려준다.
 * 무엇을 바꿨는지 따로 알릴 필요가 없어, 동기화를 모르는 옛 창이 저장한 변경도 놓치지 않는다.
 */
export function recordState(doc, state, now, device) {
    const time = now.getTime();
    const next = structuredClone(doc);
    let stamp = null;
    const mark = () => { stamp ??= nextStamp(time, device, doc); return stamp; };
    const set = (holder, key, value) => {
        if (!same(holder[key]?.[0], value)) holder[key] = [value, mark()];
    };
    // 기본값 그대로인 설정은 적지 않는다. 새 기기의 기본값이 다른 기기에서 정한 값을 이기지 않는다.
    const setSetting = (holder, key, value, fallback) => {
        if (holder[key] || value !== fallback) set(holder, key, value);
    };
    const open = (items, id, extra) => {
        if (!isAlive(items[id])) items[id] = { x: [0, mark()], ...extra };
        return items[id];
    };
    const close = (items, keep) => {
        for (const id of Object.keys(items)) if (isAlive(items[id]) && !keep.has(id)) items[id] = { x: [1, mark()] };
    };
    const order = (items, ids) => placeInOrder(ids, id => items[id].pos?.[0]).forEach((pos, i) => set(items[ids[i]], 'pos', pos));

    setSetting(next.settings, 'title', state.title, DEFAULT_TITLE);
    setSetting(next.settings, 'background', state.background, 'dots');
    for (const [group, fields] of Object.entries(DEFAULT_SETTINGS)) {
        for (const field of Object.keys(fields)) setSetting(next.settings, `${group}.${field}`, state.settings[group][field], fields[field]);
    }

    for (const list of state.lists) {
        const old = isAlive(doc.lists[list.id]) ? doc.lists[list.id] : null;
        const item = open(next.lists, list.id, { set: {}, cats: {} });
        set(item, 'name', list.name);
        for (const [group, fields] of Object.entries(DEFAULT_SETTINGS)) {
            for (const field of Object.keys(fields)) setSetting(item.set, `${group}.${field}`, list.overrides[group][field] ?? null, null);
        }
        const { reset } = effectiveSettings(state, list);
        if (!old) set(item, 'since', [0, 0]);
        else if (!same(resetOf(doc, old), resetOf(next, item))) {
            set(item, 'since', [list.lastResetAt, checkedFrom(resetOf(doc, old), old.since[0], list.lastResetAt)]);
        }

        for (const category of list.categories) set(open(item.cats, category.id), 'name', category.name);
        order(item.cats, list.categories.map(({ id }) => id));
        close(item.cats, new Set(list.categories.map(({ id }) => id)));

        // 화면의 체크는 마지막 초기화 시점의 모습이므로 그 시점 기준으로 견준다
        const from = checkedFrom(reset, item.since[0], list.lastResetAt);
        for (const task of list.tasks) {
            const record = open(next.tasks, task.id);
            set(record, 'name', task.name);
            set(record, 'at', [list.id, task.categoryId]);
            const checkedAt = record.done?.[0] ?? 0;
            if (isDone(checkedAt, from) !== task.done) set(record, 'done', task.done ? time : 0);
            else if (!record.done) set(record, 'done', 0);
        }
        order(next.tasks, list.tasks.map(({ id }) => id));
    }
    order(next.lists, state.lists.map(({ id }) => id));
    close(next.lists, new Set(state.lists.map(({ id }) => id)));
    close(next.tasks, new Set(state.lists.flatMap(({ tasks }) => tasks.map(({ id }) => id))));
    return stamp ? next : doc;
}

// --- 문서 → 상태 ------------------------------------------------------------------

// 두 기기가 서로 다른 것을 지워 하나도 남지 않으면 가장 나중에 지운 것을 살린다. 어느 기기에서 계산해도 같다.
function livingItems(items, fallbackName) {
    const entries = Object.entries(items);
    const living = entries.filter(([, item]) => isAlive(item));
    if (living.length) return living.sort(([a, { pos: [p] }], [b, { pos: [q] }]) => p - q || (a < b ? -1 : 1));
    const [id] = entries.sort(([, a], [, b]) => (a.x[1] < b.x[1] ? 1 : -1))[0] ?? ['default'];
    return [[id, { name: [fallbackName], set: {}, cats: {}, since: [[0, 0]] }]];
}

/** 문서를 화면 상태로 바꾼다. 기기별로 두는 값(테마, 보고 있는 탭, 마지막 카테고리)은 local 에서 가져온다. */
export function toState(doc, local, now) {
    const time = now.getTime();
    const lists = livingItems(doc.lists, '매일');
    const tasks = new Map(lists.map(([id]) => [id, []]));
    const living = Object.entries(doc.tasks).filter(([, item]) => isAlive(item));
    // 다른 기기가 지운 탭에 넣은 항목은 버리지 않고 첫 탭으로 보낸다
    for (const [id, item] of living) (tasks.get(item.at[0][0]) ?? tasks.get(lists[0][0])).push([id, item]);

    const settings = structuredClone(DEFAULT_SETTINGS);
    const unpack = (cells, target) => {
        for (const [key, [value]] of Object.entries(cells)) {
            const [group, field] = key.split('.');
            if (field && value !== null) (target[group] ??= {})[field] = value;
        }
        return target;
    };
    unpack(doc.settings, settings);

    return normalizeState({
        version: VERSION,
        title: doc.settings.title?.[0],
        theme: local.theme,
        background: doc.settings.background?.[0],
        settings,
        activeListId: local.activeListId,
        lists: lists.map(([id, item]) => {
            const mine = local.lists.find(list => list.id === id);
            const reset = resetOf(doc, item);
            const from = checkedFrom(reset, item.since[0], time);
            const upToDate = mine && mine.lastResetAt <= time && !needsReset(reset, mine.lastResetAt, now);
            return {
                id,
                name: item.name[0],
                categories: livingItems(item.cats, '기본').map(([categoryId, { name }]) => ({ id: categoryId, name: name[0] })),
                lastCategoryId: mine?.lastCategoryId,
                overrides: unpack(item.set, {}),
                lastResetAt: upToDate ? mine.lastResetAt : time,
                tasks: tasks.get(id)
                    .sort(([a, { pos: [p] }], [b, { pos: [q] }]) => p - q || (a < b ? -1 : 1))
                    .map(([taskId, task]) => ({ id: taskId, name: task.name[0], done: isDone(task.done[0], from), categoryId: task.at[0][1] }))
            };
        })
    }, now);
}

// --- 읽기와 쓰기 -------------------------------------------------------------------

/** 키 순서를 고정한 글자. 같은 내용이면 어느 기기에서든 같다. */
export function serialize(doc) {
    const sorted = value => (isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value);
    return JSON.stringify(sorted(doc));
}

export const byteLength = text => new TextEncoder().encode(text).length;

const isPair = check => value => Array.isArray(value) && value.length === 2 && value.every(check);
const isText = value => typeof value === 'string';
const CELLS = {
    name: isText,
    pos: Number.isFinite,
    since: isPair(value => Number.isFinite(value) && value >= 0),
    at: isPair(isText),
    done: value => Number.isFinite(value) && value >= 0
};
const isCell = check => cell => Array.isArray(cell) && cell.length === 2 && STAMP.test(cell[1]) && check(cell[0]);

function parseItems(raw, defaults) {
    const result = {};
    for (const [id, item] of Object.entries(isObject(raw) ? raw : {})) {
        if (!id || id in Object.prototype || !isObject(item) || !isCell(value => value === 0 || value === 1)(item.x)) continue;
        result[id] = { x: [item.x[0], item.x[1]] };
        if (!isAlive(item)) continue;
        for (const [key, fallback] of Object.entries(defaults)) {
            if (key === 'set') result[id].set = parseSettings(item.set, true);
            else if (key === 'cats') result[id].cats = parseItems(item.cats, fallback);
            else result[id][key] = isCell(CELLS[key])(item[key]) ? [item[key][0], item[key][1]] : [fallback, item.x[1]];
        }
    }
    return result;
}

function parseSettings(raw, isOverride) {
    const isValid = (key, value) => {
        const [group, field] = key.split('.');
        if (field) return (isOverride && value === null) || isValidSetting(group, field, value);
        return !isOverride && (key === 'title' ? isText(value) : key === 'background' && BACKGROUNDS.includes(value));
    };
    return Object.fromEntries(Object.entries(isObject(raw) ? raw : {})
        .filter(([key, cell]) => isCell(value => isValid(key, value))(cell)));
}

/** 저장된 글자를 검증한다. 우리 문서가 아니거나 탭이 하나도 없으면 손상으로 보고 예외를 던진다. */
export function parseDoc(text) {
    let raw;
    try {
        raw = JSON.parse(text);
    } catch {
        throw new DocError('broken');
    }
    if (!isObject(raw) || raw.app !== APP || !Number.isInteger(raw.format)) throw new DocError('broken');
    if (raw.format > FORMAT) throw new DocError('newer');
    if (!isText(raw.id) || !/^[0-9a-z]{6}$/.test(raw.id)) throw new DocError('broken');
    const doc = {
        ...emptyDoc(raw.id),
        gc: STAMP.test(raw.gc) ? raw.gc : '',
        settings: parseSettings(raw.settings, false),
        lists: parseItems(raw.lists, { name: '이름 없음', pos: 0, since: [0, 0], set: null, cats: { name: '이름 없음', pos: 0 } }),
        tasks: parseItems(raw.tasks, { name: '이름 없음', pos: 0, at: ['', ''], done: 0 })
    };
    if (!Object.keys(doc.lists).length) throw new DocError('broken');
    return doc;
}

// --- 삭제 표시 정리 ------------------------------------------------------------------

/** 오래됐거나 너무 많은 삭제 표시를 버리고, 어디까지 버렸는지 gc 에 남긴다. 버릴 것이 없으면 같은 객체. */
export function pruneDoc(doc, now) {
    const dead = [];
    const collect = items => Object.values(items).forEach(item => {
        if (!isAlive(item)) dead.push(item.x[1]);
        else if (item.cats) collect(item.cats);
    });
    collect(doc.lists);
    collect(doc.tasks);
    dead.sort();
    let limit = makeStamp(Math.max(0, now.getTime() - TOMBSTONE_MS), '000000');
    if (dead.length > MAX_TOMBSTONES) limit = later(limit, dead[dead.length - MAX_TOMBSTONES]);
    if (!dead.length || dead[0] >= limit) return doc;
    return { ...doc, gc: later(doc.gc, limit), lists: sweepItems(doc.lists, limit), tasks: sweepItems(doc.tasks, limit) };
}

/**
 * 오래 꺼져 있던 기기에서 만들고 아직 올리지 못한 것은 '이미 정리된 삭제'로 오해받지 않게 새 도장을 찍는다.
 * uploaded: 이 기기가 마지막으로 맞춘 문서의 가장 나중 도장
 */
export function rescueUnsent(local, remote, uploaded, now, device) {
    if (!remote.gc) return local;
    let stamp = null;
    const restamp = value => {
        if (Array.isArray(value)) return [value[0], stamp];
        return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, restamp(inner)]));
    };
    const visit = (items, others = {}) => Object.fromEntries(Object.entries(items).map(([id, item]) => {
        if (isAlive(item) && !others[id] && item.x[1] > uploaded && item.x[1] < remote.gc) {
            stamp ??= nextStamp(now.getTime(), device, local, remote);
            return [id, restamp(item)];
        }
        return [id, item.cats && others[id] ? { ...item, cats: visit(item.cats, others[id].cats) } : item];
    }));
    const result = { ...local, lists: visit(local.lists, remote.lists), tasks: visit(local.tasks, remote.tasks) };
    return stamp ? result : local;
}

// --- 첫 연결 ----------------------------------------------------------------------

export const countState = state => ({ lists: state.lists.length, tasks: state.lists.reduce((sum, { tasks }) => sum + tasks.length, 0) });

// 기기별 값과 id 를 뺀 내용. 손대지 않은 기본 데이터인지, 양쪽이 이미 같은지 볼 때 쓴다.
const listContent = ({ name, categories, tasks, overrides }) => [name, categories.map(category => category.name), tasks, overrides];
const settingsContent = ({ title, background, settings }) => [title, background, settings];

/** 손대지 않은 기본 데이터인지 */
export function isUntouched(state) {
    const initial = createDefaultState(new Date(0));
    return same([settingsContent(state), state.lists.map(listContent)], [settingsContent(initial), initial.lists.map(listContent)]);
}

export function isSameContent(a, b) {
    const content = state => [settingsContent(state), state.lists.map(({ id, name, categories, tasks, overrides }) => [id, name, categories, tasks, overrides])];
    return same(content(a), content(b));
}

/**
 * 처음 만나는 두 상태를 하나로 모은다. 이름이 같은 탭과 카테고리는 하나로 보고, id 가 같은 항목은 이 기기 것을 쓴다.
 * 이 기기에서 손대지 않은 기본 탭과 기본 설정은 넣지 않는다.
 */
export function combineStates(local, stored) {
    const result = structuredClone(stored);
    const initial = createDefaultState(new Date(0));
    const pick = (value, fallback, other) => (value === fallback ? other : value);
    result.title = pick(local.title, initial.title, stored.title);
    result.background = pick(local.background, initial.background, stored.background);
    for (const [group, fields] of Object.entries(initial.settings)) {
        for (const field of Object.keys(fields)) result.settings[group][field] = pick(local.settings[group][field], fields[field], stored.settings[group][field]);
    }

    const defaults = initial.lists.map(list => JSON.stringify(listContent(list)));
    const taken = new Set(local.lists.map(({ id }) => id));
    for (const list of local.lists) {
        let target = result.lists.find(({ id }) => id === list.id);
        if (!target && defaults.includes(JSON.stringify(listContent(list)))) continue;
        target ??= result.lists.find(({ id, name }) => name === list.name && !taken.has(id));
        if (!target) {
            target = { ...structuredClone(list), tasks: [] };
            result.lists.push(target);
        }
        taken.add(target.id);
        target.name = list.name;
        for (const group of Object.keys(target.overrides)) Object.assign(target.overrides[group], list.overrides[group]);
        const categoryIds = new Map(list.categories.map(category => {
            let match = target.categories.find(({ id }) => id === category.id) ?? target.categories.find(({ name }) => name === category.name);
            if (!match) {
                match = { ...category };
                target.categories.push(match);
            }
            return [category.id, match.id];
        }));
        for (const task of list.tasks) {
            const copy = { ...task, categoryId: categoryIds.get(task.categoryId) };
            const index = target.tasks.findIndex(({ id }) => id === task.id);
            if (index !== -1) {
                target.tasks[index] = copy;
                continue;
            }
            for (const other of result.lists) other.tasks = other.tasks.filter(({ id }) => id !== task.id);
            target.tasks.push(copy);
        }
    }
    return result;
}
