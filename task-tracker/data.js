/*
 * 저장 데이터의 모양, 검증, 예전 데이터 이전. DOM·저장소를 쓰지 않는 순수 함수만 둔다.
 */
import { CYCLES, needsReset, parseTime } from './schedule.js';

export const VERSION = 3;
export const DEFAULT_TITLE = 'Task Tracker';
export const THEMES = ['system', 'light', 'dark'];
export const BACKGROUNDS = ['plain', 'ruled', 'grid', 'dots'];
export const SOUNDS = ['beep', 'chime', 'none'];

export const DEFAULT_SETTINGS = {
    reset: { cycle: 'daily', time: '05:00', weekday: 1, monthday: 1 },
    alarm: { enabled: false, time: '09:00', sound: 'beep' },
    display: { countdown: true, progress: true, hideDone: false }
};

const isBoolean = value => typeof value === 'boolean';
const isTime = value => typeof value === 'string' && parseTime(value) !== null;
const isIntegerIn = (min, max) => value => Number.isInteger(value) && value >= min && value <= max;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const VALIDATORS = {
    reset: {
        cycle: value => CYCLES.includes(value),
        time: isTime,
        weekday: isIntegerIn(0, 6),
        monthday: isIntegerIn(1, 31)
    },
    alarm: { enabled: isBoolean, time: isTime, sound: value => SOUNDS.includes(value) },
    display: { countdown: isBoolean, progress: isBoolean, hideDone: isBoolean }
};

export const isValidSetting = (group, field, value) => Object.hasOwn(VALIDATORS, group)
    && Object.hasOwn(VALIDATORS[group], field) && VALIDATORS[group][field](value);

let idCounter = 0;
export function newId() {
    idCounter += 1;
    return `${Date.now().toString(36)}-${idCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

const cleanName = (value, fallback) => {
    const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
    return text || fallback;
};

// 비었거나 앞에서 이미 나온 id 는 새로 만든다. 같은 id 가 둘이면 체크·삭제가 함께 걸린다.
function uniqueId(value, used) {
    let id = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
    // 'constructor' 같은 이름은 동기화 문서의 키로 쓸 수 없다
    if (!id || id in Object.prototype || used.has(id)) id = newId();
    used.add(id);
    return id;
}

// 올바른 값만 골라 담는다. 빠진 값은 호출하는 쪽에서 기본값과 합친다.
function pickSettings(raw) {
    const result = {};
    for (const [group, fields] of Object.entries(VALIDATORS)) {
        result[group] = {};
        for (const [field, isValid] of Object.entries(fields)) {
            const value = raw?.[group]?.[field];
            if (isValid(value)) result[group][field] = value;
        }
    }
    return result;
}

function mergeSettings(base, overrides) {
    return {
        reset: { ...base.reset, ...overrides.reset },
        alarm: { ...base.alarm, ...overrides.alarm },
        display: { ...base.display, ...overrides.display }
    };
}

/** 전체 기본값 위에 탭별 값을 얹은, 이 탭에 실제로 적용되는 설정 */
export function effectiveSettings(state, list) {
    return mergeSettings(state.settings, list.overrides);
}

export function createList(name, now, overrides = {}) {
    const category = { id: newId(), name: '기본' };
    return {
        id: newId(),
        name,
        categories: [category],
        lastCategoryId: category.id,
        tasks: [],
        overrides: pickSettings(overrides),
        lastResetAt: now.getTime()
    };
}

export function createDefaultState(now) {
    const lists = [createList('매일', now), createList('매주', now, { reset: { cycle: 'weekly' } })];
    return {
        version: VERSION,
        title: DEFAULT_TITLE,
        theme: 'system',
        background: 'dots',
        settings: structuredClone(DEFAULT_SETTINGS),
        lists,
        activeListId: lists[0].id
    };
}

function normalizeCategories(raw) {
    const used = new Set();
    const categories = (Array.isArray(raw) ? raw : []).filter(isObject)
        .map(category => ({ id: uniqueId(category.id, used), name: cleanName(category.name, '이름 없음') }));
    return categories.length ? categories : [{ id: newId(), name: '기본' }];
}

// used 는 모든 탭이 함께 쓴다. 항목을 다른 탭으로 옮겨도 id 가 겹치지 않아야 한다.
function normalizeTasks(raw, categories, used) {
    const known = new Set(categories.map(category => category.id));
    return raw.filter(isObject).map(task => ({
        id: uniqueId(task.id, used),
        name: cleanName(task.name, '이름 없음'),
        done: Boolean(task.done),
        // 소속이 사라진 항목은 첫 카테고리로 회수한다
        categoryId: known.has(String(task.categoryId)) ? String(task.categoryId) : categories[0].id
    }));
}

/** 저장본이나 내보낸 파일을 현재 형식으로 정리한다. 형식이 아니면 예외를 던진다. */
export function normalizeState(raw, now) {
    if (!isObject(raw) || !Array.isArray(raw.lists)) throw new Error('탭 목록이 없는 데이터입니다.');
    if (raw.version !== VERSION) throw new Error('이 앱보다 새로운 버전이거나 알 수 없는 형식입니다.');
    if (raw.lists.some(list => !isObject(list) || !Array.isArray(list.tasks))) {
        throw new Error('항목 목록이 손상된 탭이 있습니다.');
    }

    const used = new Set();
    const usedTasks = new Set();
    const lists = raw.lists.map(list => {
        const categories = normalizeCategories(list.categories);
        const hasCategory = categories.some(category => category.id === list.lastCategoryId);
        return {
            id: uniqueId(list.id, used),
            name: cleanName(list.name, '이름 없음'),
            categories,
            lastCategoryId: hasCategory ? list.lastCategoryId : categories[0].id,
            tasks: normalizeTasks(list.tasks, categories, usedTasks),
            overrides: pickSettings(list.overrides),
            lastResetAt: Number.isFinite(list.lastResetAt) ? list.lastResetAt : now.getTime()
        };
    });
    if (!lists.length) lists.push(createList('매일', now));

    return {
        version: VERSION,
        title: cleanName(raw.title, DEFAULT_TITLE),
        theme: THEMES.includes(raw.theme) ? raw.theme : 'system',
        background: BACKGROUNDS.includes(raw.background) ? raw.background : 'dots',
        settings: mergeSettings(DEFAULT_SETTINGS, pickSettings(raw.settings)),
        lists,
        activeListId: lists.some(list => list.id === raw.activeListId) ? raw.activeListId : lists[0].id
    };
}

// --- 예전 형식(nte_tasks_v2) -------------------------------------------------

const LEGACY_TYPES = [
    { type: 'daily', name: '일간', cycle: 'daily' },
    { type: 'weekly', name: '주간', cycle: 'weekly' },
    { type: 'fixed', name: '고정', cycle: 'none' }
];

// 예전 초기화 기준은 05:00 고정이었다
const LEGACY_HOUR = 5;

/** '2026. 12. 22.' 꼴의 날짜 키 → 그날 05:00 */
export function legacyDayKeyToTime(key) {
    const match = /^(\d{4})\D+(\d{1,2})\D+(\d{1,2})\D*$/.exec(key ?? '');
    if (!match) return null;
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), LEGACY_HOUR).getTime();
}

/** '2026-W52' 꼴의 ISO 주 키 → 그 주 월요일 05:00 */
export function legacyWeekKeyToTime(key) {
    const match = /^(\d{4})-W(\d{2})$/.exec(key ?? '');
    if (!match) return null;
    const year = Number(match[1]);
    // 1월 4일은 항상 1주차에 들어 있다
    const mondayOffset = (new Date(year, 0, 4).getDay() + 6) % 7;
    return new Date(year, 0, 4 - mondayOffset + (Number(match[2]) - 1) * 7, LEGACY_HOUR).getTime();
}

/**
 * 예전 저장본·내보내기를 새 형식으로 옮긴다.
 * 예전의 일간/주간/고정 화면이 각각 탭 하나가 되고, 대분류는 각 탭의 카테고리로 복사된다.
 * extras: 따로 저장돼 있던 { category, background } 값
 */
export function migrateLegacy(raw, now, extras = {}) {
    if (!isObject(raw) || !Array.isArray(raw.tasks)) throw new Error('항목 목록이 없는 데이터입니다.');

    const orderOf = (item, index) => (Number.isFinite(item.order) ? item.order : index);
    const sorted = items => items.filter(isObject)
        .map((item, index) => ({ item, order: orderOf(item, index) }))
        .sort((a, b) => a.order - b.order)
        .map(({ item }) => item);

    const categories = normalizeCategories(sorted(Array.isArray(raw.categories) ? raw.categories : []));
    const tasks = sorted(raw.tasks);
    const typeOf = task => (LEGACY_TYPES.some(({ type }) => type === task.type) ? task.type : 'daily');
    const lastReset = {
        daily: legacyDayKeyToTime(raw.lastDailyReset),
        weekly: legacyWeekKeyToTime(raw.lastWeeklyReset)
    };

    const usedTasks = new Set();
    const lists = LEGACY_TYPES.map(({ type, name, cycle }) => ({
        ...createList(name, now, { reset: { cycle } }),
        categories: categories.map(category => ({ ...category })),
        lastCategoryId: categories.some(({ id }) => id === extras.category) ? extras.category : categories[0].id,
        tasks: normalizeTasks(tasks.filter(task => typeOf(task) === type), categories, usedTasks),
        lastResetAt: lastReset[type] ?? now.getTime()
    })).filter((list, index) => list.tasks.length > 0 || (index === 0 && tasks.length === 0));

    const state = { ...createDefaultState(now), lists, activeListId: lists[0].id };
    if (extras.background === 'off') state.background = 'plain';

    const { hour, minute } = raw.alarmSchedule ?? {};
    const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    if (isTime(time)) state.settings.alarm = { ...state.settings.alarm, enabled: true, time };
    return state;
}

/**
 * 가져올 파일의 내용을 검증해 새 상태를 만든다. 쓸 수 없으면 사용자에게 보여줄 메시지로 예외를 던진다.
 * 예전 형식에는 제목·테마가 없으므로 current 의 값을 유지한다.
 */
export function parseImport(text, current, now) {
    let raw;
    try {
        raw = JSON.parse(text);
    } catch {
        throw new Error('JSON 파일이 아닙니다.');
    }
    if (isObject(raw) && raw.version === undefined && Array.isArray(raw.tasks)) {
        const { title, theme, background } = current;
        return { ...migrateLegacy(raw, now), title, theme, background };
    }
    return normalizeState(raw, now);
}

export function toExport(state, now) {
    return JSON.stringify({ app: 'task-tracker', exportedAt: now.toISOString(), ...state }, null, 2);
}

// --- 상태 계산 ----------------------------------------------------------------

export const remainingCount = list => list.tasks.filter(task => !task.done).length;

/**
 * 경계를 넘긴 탭의 체크를 푼다. 바뀐 것이 없으면 같은 객체를 돌려준다.
 * isChecked: 경계 뒤에 한 체크인지 아는 경우(동기화) 그 체크는 남긴다
 */
export function applyResets(state, now, isChecked = () => false) {
    const time = now.getTime();
    const resetLists = [];
    let changed = false;
    const lists = state.lists.map(list => {
        if (needsReset(effectiveSettings(state, list).reset, list.lastResetAt, now)) {
            changed = true;
            const tasks = list.tasks.map(task => ({ ...task, done: task.done && isChecked(task.id) }));
            if (tasks.some((task, index) => task.done !== list.tasks[index].done)) resetLists.push(list.name);
            return { ...list, lastResetAt: time, tasks };
        }
        // 시계가 앞서 있던 동안의 기록은 지금으로 당겨야 다음 초기화가 밀리지 않는다
        if (list.lastResetAt > time) {
            changed = true;
            return { ...list, lastResetAt: time };
        }
        return list;
    });
    return { state: changed ? { ...state, lists } : state, changed, resetLists };
}

/** 초기화 설정이 바뀐 탭은 지금부터 새 주기로 센다. 설정을 바꿨다고 체크가 풀리면 안 된다. */
export function rebaseResets(before, after, now) {
    const lists = after.lists.map(list => {
        const old = before.lists.find(({ id }) => id === list.id);
        if (!old) return list;
        const [a, b] = [effectiveSettings(before, old).reset, effectiveSettings(after, list).reset];
        const same = Object.keys(a).every(field => a[field] === b[field]);
        return same ? list : { ...list, lastResetAt: now.getTime() };
    });
    return { ...after, lists };
}

/** 켜진 알람을 시각별로 묶는다. 여러 탭이 같은 시각이면 한 번만 울린다. */
export function collectAlarms(state) {
    const byTime = new Map();
    for (const list of state.lists) {
        const { alarm } = effectiveSettings(state, list);
        if (!alarm.enabled) continue;
        const entry = byTime.get(alarm.time) ?? { time: alarm.time, sound: 'none', lists: [] };
        if (entry.sound === 'none') entry.sound = alarm.sound;
        entry.lists.push({ name: list.name, remaining: remainingCount(list) });
        byTime.set(alarm.time, entry);
    }
    return [...byTime.values()];
}

/** 항목을 다른 항목 앞이나 뒤로 옮긴다. 카테고리가 다르면 옮겨 간 쪽을 따른다. */
export function moveTask(list, taskId, targetId, after) {
    const task = list.tasks.find(({ id }) => id === taskId);
    const target = list.tasks.find(({ id }) => id === targetId);
    if (!task || !target || task === target) return list;
    const tasks = list.tasks.filter(({ id }) => id !== taskId);
    tasks.splice(tasks.indexOf(target) + (after ? 1 : 0), 0, { ...task, categoryId: target.categoryId });
    return { ...list, tasks };
}

// --- 삭제와 실행 취소 -----------------------------------------------------------

export const UNDO_MS = 10 * 1000;

export const canUndo = (removed, time) => time - removed.deletedAt < UNDO_MS;

/**
 * order(삭제할 때의 순서)와 가장 덜 어긋나는 자리에 넣는다. 그 사이 순서가 바뀌었거나 이웃이 없어져도 자리를 찾는다.
 * 화면은 카테고리별로 묶어 보여 주므로 같은 카테고리 안의 순서를 먼저 맞춘다.
 */
function insertByOrder(tasks, task, order) {
    const rank = new Map(order.map((id, index) => [id, index]));
    const own = rank.get(task.id);
    // 이 항목이 other 뒤에 와야 하면 양수, 앞에 와야 하면 음수, 삭제 뒤에 생긴 항목이면 0
    const pull = other => (rank.has(other.id) ? Math.sign(own - rank.get(other.id)) : 0)
        * (other.categoryId === task.categoryId ? tasks.length + 1 : 1);
    let best = 0;
    let bestScore = 0;
    let score = 0;
    tasks.forEach((other, index) => {
        score += pull(other);
        if (score > bestScore) [best, bestScore] = [index + 1, score];
    });
    return [...tasks.slice(0, best), task, ...tasks.slice(best)];
}

/**
 * 항목을 지우고, 되돌리는 데 필요한 기록을 함께 돌려준다. 이미 없는 항목이면 removed 는 null.
 * pending: 아직 되돌릴 수 있는 다른 기록. 이들의 자리까지 순서에 남겨야 어떤 순서로 되돌려도 자리가 맞는다.
 */
export function removeTask(state, taskId, pending, now) {
    const list = state.lists.find(({ tasks }) => tasks.some(({ id }) => id === taskId));
    if (!list) return { state, removed: null };
    const task = list.tasks.find(({ id }) => id === taskId);
    const order = pending.filter(({ listId }) => listId === list.id)
        .reduce((tasks, other) => insertByOrder(tasks, other.task, other.order), list.tasks)
        .map(({ id }) => id);
    const removed = {
        task: structuredClone(task),
        order,
        listId: list.id,
        categoryName: list.categories.find(({ id }) => id === task.categoryId)?.name,
        reset: effectiveSettings(state, list).reset,
        lastResetAt: list.lastResetAt,
        deletedAt: now.getTime()
    };
    const next = { ...list, tasks: list.tasks.filter(item => item !== task) };
    return { state: { ...state, lists: state.lists.map(item => (item === list ? next : item)) }, removed };
}

/**
 * 지운 항목 하나만 지금 상태에 다시 넣는다. listId 는 들어간 탭이고, 같은 항목이 이미 있으면 null.
 * 원래 탭이 없으면 보고 있는 탭 끝에, 원래 카테고리가 없으면 같은 이름이나 첫 카테고리에 넣는다.
 */
export function restoreTask(state, removed, now) {
    if (state.lists.some(({ tasks }) => tasks.some(({ id }) => id === removed.task.id))) return { state, listId: null };
    const origin = state.lists.find(({ id }) => id === removed.listId);
    const list = origin ?? state.lists.find(({ id }) => id === state.activeListId);
    const category = (origin && list.categories.find(({ id }) => id === removed.task.categoryId))
        ?? list.categories.find(({ name }) => name === removed.categoryName)
        ?? list.categories[0];
    const task = {
        ...removed.task,
        categoryId: category.id,
        // 지워져 있는 동안 초기화 시각이 지났으면 다른 항목처럼 체크가 풀려야 한다
        done: removed.task.done && !needsReset(removed.reset, removed.lastResetAt, now)
    };
    const tasks = origin ? insertByOrder(list.tasks, task, removed.order) : [...list.tasks, task];
    return { state: { ...state, lists: state.lists.map(item => (item === list ? { ...list, tasks } : item)) }, listId: list.id };
}
