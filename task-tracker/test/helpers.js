/* 동기화 테스트용 가짜 기기, 저장소, 서버. */
import { applyResets, createDefaultState, rebaseResets } from '../data.js';
import { KEYS, loadState, writeBackup } from '../store.js';
import { SyncError, createSync } from '../sync.js';

export function fakeStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        map,
        full: false,
        getItem: key => map.get(key) ?? null,
        setItem(key, value) {
            if (this.full) throw new Error('QuotaExceededError');
            map.set(key, String(value));
        },
        removeItem: key => map.delete(key)
    };
}

/** 서버 하나를 여러 기기가 함께 쓴다. conditional 이 false 면 Gist 처럼 마지막에 쓴 쪽이 덮는다. */
export function fakeServer({ conditional = true } = {}) {
    const server = { text: null, version: 0, reads: 0, writes: 0, error: null, beforeWrite: null };
    const guard = () => { if (server.error) throw new SyncError(server.error); };
    server.backend = async () => ({
        ref: { id: 'store' },
        conditional,
        async find() {
            guard();
            return server.text === null ? null : this.read(null);
        },
        async read(version) {
            guard();
            server.reads += 1;
            if (server.text === null) throw new SyncError('gone');
            if (version === server.version) return { unchanged: true };
            return { text: server.text, version: server.version };
        },
        async write(text, version) {
            guard();
            await server.beforeWrite?.();
            if (conditional && version !== (server.text === null ? null : server.version)) throw new SyncError('conflict');
            server.writes += 1;
            server.version += 1;
            server.text = text;
            return { version: conditional ? server.version : null };
        },
        async remove() {
            guard();
            server.text = null;
            server.version += 1;
        }
    });
    return server;
}

/** app.js 의 상태 관리만 흉내 낸 기기. time 은 모든 기기가 함께 쓰는 실제 시각이고 skew 는 이 기기 시계의 오차다. */
export function createDevice(server, world, { skew = 0, method = 'google', storage = fakeStorage(), backends = {} } = {}) {
    const clock = () => world.time + skew;
    const now = () => new Date(clock());
    const device = { storage, online: true, applied: 0, state: null, clock, now };
    if (!storage.map.has(KEYS.state)) storage.setItem(KEYS.state, JSON.stringify(createDefaultState(now())));
    device.state = loadState(storage, now()).state;
    const persist = () => storage.setItem(KEYS.state, JSON.stringify(device.state));

    device.sync = createSync({
        storage,
        clock,
        isOnline: () => device.online,
        setTimer: () => 1,
        clearTimer: () => {},
        backends: { [method]: server.backend, ...backends },
        host: {
            getState: () => device.state,
            apply(state) {
                if (JSON.stringify(state) === JSON.stringify(device.state)) return true;
                device.state = state;
                device.applied += 1;
                try { persist(); } catch { return false; }
                return true;
            },
            backup: texts => texts.every(text => writeBackup(storage, KEYS.backupChange, text)),
            onStatus: () => {}
        }
    });
    device.tick = () => {
        const result = applyResets(device.state, now(), device.sync.checkerAt(now()));
        if (!result.changed) return;
        device.state = result.state;
        persist();
        device.sync.changed(device.state);
    };
    device.update = mutate => {
        const before = applyResets(device.state, now(), device.sync.checkerAt(now())).state;
        const draft = structuredClone(before);
        mutate(draft);
        device.state = rebaseResets(before, draft, now());
        persist();
        device.sync.changed(device.state);
    };
    device.connect = () => device.sync.connect(method, method === 'gist' ? 'token' : null);
    device.pull = async () => { device.tick(); await device.sync.run('manual'); };
    return device;
}

export const allTasks = state => state.lists.flatMap(({ tasks }) => tasks);
export const findTask = (state, id) => allTasks(state).find(task => task.id === id);
export const addTask = (device, id, { list = 0, done = false } = {}) => device.update(draft => {
    const target = draft.lists[list];
    target.tasks.push({ id, name: id, done, categoryId: target.categories[0].id });
});
export const setTask = (device, id, change) => device.update(draft => Object.assign(findTask(draft, id), change));
export const deleteTask = (device, id) => device.update(draft => {
    for (const list of draft.lists) list.tasks = list.tasks.filter(task => task.id !== id);
});

/** 기기별로 두는 값을 뺀 상태 */
export const shared = state => ({
    title: state.title,
    background: state.background,
    settings: state.settings,
    lists: state.lists.map(({ id, name, categories, tasks, overrides }) => ({ id, name, categories, tasks, overrides }))
});

/** 씨앗이 같으면 늘 같은 순서. 실패한 테스트를 다시 돌려 볼 수 있다. */
export function randomFrom(seed) {
    let value = seed;
    return max => {
        value = (value + 0x6d2b79f5) | 0;
        let t = Math.imul(value ^ (value >>> 15), 1 | value);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) % max;
    };
}
