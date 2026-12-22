/*
 * 동기화 진행: 언제 읽고 쓸지, 실패하면 언제 다시 할지, 처음 연결할 때 무엇을 남길지.
 * 합치기 규칙은 merge.js, 서비스별 요청은 sync-gist.js 와 sync-firebase.js 에 있다. 화면은 모른다.
 *
 * 저장 방식(backend)이 갖춰야 하는 것
 *   ref                   저장 위치. 토큰은 넣지 않는다
 *   conditional           '그 사이 바뀌지 않았을 때만 쓰기'가 되면 true. 되면 쓰기 전에 읽지 않는다
 *   find()                저장된 것이 없으면 null, 있으면 { text, version }
 *   read(version)         { unchanged: true } 또는 { text, version }. 없어졌으면 SyncError('gone')
 *   write(text, version)  { version }. version 이 null 이면 새로 만든다. 그 사이 바뀌었으면 SyncError('conflict')
 *   remove()
 * backends[이름].signOut() 이 있으면 연결을 끊을 때 부른다
 */
import { KEYS, erase, read, write } from './store.js';
import {
    DocError, MAX_BYTES, byteLength, combineStates, countState, emptyDoc, isCheckedNow, isSameContent, isUntouched,
    lastStamp, mergeDocs, parseDoc, pruneDoc, recordState, rescueUnsent, serialize, toState
} from './merge.js';

/** 화면과 로그에는 code 만 쓴다. 서버가 보낸 문구나 요청 내용은 담지 않는다. */
export class SyncError extends Error {
    constructor(code, retryAt = 0) {
        super(code);
        this.code = code;
        this.retryAt = retryAt;
    }
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
export const TIMING = {
    settle: 5 * SECOND,     // 바꾼 뒤 이만큼 조용하면 올린다
    settleMax: 30 * SECOND, // 계속 바꾸고 있어도 이보다 미루지 않는다
    // 켜 둔 동안 확인하는 간격과, 창으로 돌아왔을 때 다시 확인하는 최소 간격
    google: { interval: 5 * MINUTE, focus: 30 * SECOND },
    gist: { interval: MINUTE, focus: 10 * SECOND }
};
const RETRY_MAX = 30 * MINUTE;
// 시간이 지나면 풀리는 오류. 나머지는 사용자가 손을 써야 하므로 열 때와 '지금 동기화' 때만 다시 해 본다.
const TEMPORARY = ['offline', 'server', 'limit'];

export function hashText(text) {
    let [a, b] = [0xdeadbeef, 0x41c6ce57];
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        a = Math.imul(a ^ code, 2654435761);
        b = Math.imul(b ^ code, 1597334677);
    }
    return `${text.length}-${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
}

function newId() {
    const digits = '0123456789abcdefghijklmnopqrstuvwxyz';
    return Array.from(crypto.getRandomValues(new Uint8Array(6)), byte => digits[byte % 36]).join('');
}

/**
 * host
 *   getState()     다른 창의 변경까지 반영한 지금 상태
 *   apply(state)   화면 상태를 바꾸고 저장한다. 저장하지 못하면 false
 *   backup(texts)  바꾸기 전 데이터를 자동 백업에 남긴다. 남기지 못하면 false
 *   onStatus()     status() 가 바뀌었다
 * backends: { google, gist } 각각 ({ ref, token }) => Promise<backend>
 */
export function createSync({ storage, host, backends, clock = Date.now, isOnline = () => true, lock = task => task(), setTimer = setTimeout, clearTimer = clearTimeout }) {
    let meta = readMeta();
    let backend = null;     // { key, target }
    let pending = null;     // 첫 연결에서 사용자의 선택을 기다리는 중
    let running = null;
    let rerun = null;
    let dirty = false;
    let timer = null;
    let changedAt = 0;

    function readMeta() {
        try {
            const value = JSON.parse(read(storage, KEYS.sync));
            return value && TIMING[value.method] && typeof value.device === 'string' ? value : null;
        } catch {
            return null;
        }
    }

    function saveMeta(next) {
        meta = next;
        if (!write(storage, KEYS.sync, JSON.stringify(next))) throw new SyncError('storage');
    }

    function readDoc() {
        try {
            return parseDoc(read(storage, KEYS.syncDoc));
        } catch {
            return null;
        }
    }

    function writeDoc(doc) {
        if (!write(storage, KEYS.syncDoc, serialize(doc))) throw new SyncError('storage');
    }

    const now = () => new Date(clock());

    /** 화면 상태에서 아직 적지 않은 변경까지 담은 문서 */
    function currentDoc(state, time) {
        const doc = readDoc();
        if (!doc) throw new SyncError('lost');
        const next = recordState(doc, state, time, meta.device);
        if (next !== doc) writeDoc(next);
        return next;
    }

    // 상태를 먼저 쓴다. 문서만 쓰고 멈추면 옛 상태가 '이 기기에서 방금 바꾼 것'으로 보인다.
    function applyDoc(doc, state) {
        if (!host.apply(state)) throw new SyncError('storage');
        writeDoc(doc);
    }

    // --- 한 번 맞추기 ---------------------------------------------------------------

    // 다시 연결하거나 토큰을 바꾸면 달라진다
    const keyOf = value => (value ? `${value.device}-${value.login}` : null);

    /** 기다리는 사이 이 창이나 다른 창에서 연결을 끊거나 바꿨으면 멈춘다 */
    function refreshMeta(key) {
        meta = readMeta();
        if (keyOf(meta) !== key) throw new SyncError('stopped');
    }

    async function openBackend() {
        const key = keyOf(meta);
        if (backend?.key !== key) {
            const target = await backends[meta.method]({ ref: meta.ref, token: read(storage, KEYS.syncToken) });
            refreshMeta(key);
            backend = { key, target };
        }
        return backend.target;
    }

    async function cycle(reason) {
        meta = readMeta();
        if (!meta || !shouldRun(reason)) return;
        const { device } = meta;
        const key = keyOf(meta);
        if (!isOnline()) throw new SyncError('offline');
        const target = await openBackend();
        let mustRead = reason !== 'change' || !target.conditional || !meta.version;

        for (let attempt = 0; attempt < 5; attempt += 1) {
            let remote = null;
            let { version, hash } = meta;
            if (mustRead) {
                const found = await target.read(meta.version);
                refreshMeta(key);
                if (!found.unchanged) {
                    remote = parseDoc(found.text);
                    version = found.version;
                    hash = hashText(found.text);
                }
                saveMeta({ ...meta, checkedAt: clock() });
            }

            const time = now();
            let doc = currentDoc(host.getState(), time);
            // 누군가 저장본을 지우고 새로 만들었다. 삭제 기록이 이어지지 않아 무엇을 남길지 사용자가 골라야 한다.
            if (remote && remote.id !== doc.id) throw new SyncError('replaced');
            if (remote) doc = mergeDocs(rescueUnsent(doc, remote, meta.uploaded, time, device), remote);
            const state = toState(doc, host.getState(), time);
            // 지워진 탭에 남은 항목처럼 갈 곳을 다시 정한 것도 함께 적는다
            doc = recordState(doc, state, time, device);
            applyDoc(doc, state);
            saveMeta({ ...meta, version, hash });

            if (hashText(serialize(doc)) !== hash) {
                // 정리한 문서는 다 쓴 뒤에만 이 기기에도 둔다. 먼저 두면 충돌했을 때 남의 새 항목을 '정리된 삭제'로 오해한다.
                doc = pruneDoc(doc, time);
                const text = serialize(doc);
                if (byteLength(text) > MAX_BYTES) throw new SyncError('too-big');
                try {
                    ({ version } = await target.write(text, version));
                } catch (error) {
                    if (error.code !== 'conflict') throw error;
                    refreshMeta(key);
                    mustRead = true;
                    continue;
                }
                refreshMeta(key);
                writeDoc(mergeDocs(currentDoc(host.getState(), now()), doc));
                hash = hashText(text);
            }
            saveMeta({ ...meta, version, hash, uploaded: lastStamp(doc), lastSync: clock(), error: null, retryAt: 0, failures: 0 });
            return;
        }
        throw new SyncError('server');
    }

    function shouldRun(reason) {
        const time = clock();
        if (reason === 'manual' || reason === 'open') return true;
        if (meta.error && !TEMPORARY.includes(meta.error) && !(meta.error === 'too-big' && reason === 'change')) return false;
        if (reason === 'online') return meta.error !== 'limit' || time >= meta.retryAt;
        if (time < (meta.retryAt ?? 0)) return false;
        const waited = time - (meta.checkedAt ?? 0);
        // 다른 창이 방금 확인했으면 이 창은 쉰다. 시계를 되돌려 음수가 되면 확인한다.
        if (reason === 'interval' || reason === 'focus') return waited < 0 || waited >= TIMING[meta.method][reason];
        return true;
    }

    function fail(error, key) {
        meta = readMeta() ?? meta;
        // 끊거나 바꾸기 전에 보낸 요청의 실패를 새 연결에 적지 않는다
        if (error.code === 'stopped' || !meta || keyOf(meta) !== key) return;
        const code = error instanceof SyncError || error instanceof DocError ? error.code : 'server';
        const failures = (meta.failures ?? 0) + 1;
        const wait = Math.min(RETRY_MAX, 30 * SECOND * 2 ** Math.min(failures - 1, 10));
        // 로그인이나 토큰을 바꾼 뒤 새로 열 수 있게 한다
        if (!TEMPORARY.includes(code)) backend = null;
        try {
            saveMeta({ ...meta, error: code, failures, retryAt: Math.max(error.retryAt ?? 0, clock() + wait) });
        } catch {
            meta = { ...meta, error: code };
        }
    }

    /** 한 창에서 한 번에 하나, 여러 창이면 잠금으로 한 창만 진행한다 */
    function run(reason) {
        if (!meta) return Promise.resolve();
        if (running) {
            if (reason !== 'interval' && reason !== 'focus') rerun = reason;
            return running;
        }
        clearTimer(timer);
        timer = null;
        changedAt = 0;
        running = (async () => {
            const key = keyOf(readMeta());
            try {
                await lock(() => cycle(reason));
            } catch (error) {
                fail(error, key);
            }
            running = null;
            dirty = isDirty();
            const next = rerun;
            rerun = null;
            if (next && meta) await run(next);
            else if (dirty && !meta?.error) schedule();
            host.onStatus();
        })();
        host.onStatus();
        return running;
    }

    function isDirty() {
        const text = meta && read(storage, KEYS.syncDoc);
        return Boolean(text) && hashText(text) !== meta.hash;
    }

    function schedule() {
        const time = clock();
        changedAt ||= time;
        clearTimer(timer);
        timer = setTimer(() => run('change'), Math.max(0, Math.min(TIMING.settle, changedAt + TIMING.settleMax - time)));
    }

    // --- 처음 연결 ------------------------------------------------------------------

    /**
     * 저장된 것을 찾는다. 바로 이어지면 null, 고를 것이 있으면
     * { kind, account, local, stored, merged } 를 돌려주고 choose() 를 기다린다. 개수는 { lists, tasks }.
     * kind: 'both' 양쪽에 있음, 'broken' 저장본이 손상됨, 'other' 전과 다른 계정이고 저장본이 비어 있음
     */
    async function connect(method, token = null) {
        pending = null;
        if (!isOnline()) throw new SyncError('offline');
        const target = await backends[method]({ ref: null, token });
        const found = await target.find();
        pending = { method, token, target, found, doc: null };
        const local = host.getState();
        const previous = readMeta();
        // 다시 로그인하면서 다른 계정을 골랐으면, 그 계정에 데이터를 올려도 되는지 확인한다
        const isOther = previous?.method === method && previous.error !== 'gone' && previous.ref.id !== target.ref?.id && !isUntouched(local);
        const other = { kind: 'other', account: target.ref?.email ?? '', local: countState(local) };
        if (!found) return isOther ? other : choose('local');
        try {
            pending.doc = parseDoc(found.text);
        } catch (error) {
            if (error.code !== 'broken') throw error;
            return { kind: 'broken', local: countState(local) };
        }

        if (previous?.method === method && previous.ref.id === target.ref.id && readDoc()?.id === pending.doc.id) {
            // 토큰을 바꿨거나 다시 로그인한 것뿐이면 하던 대로 이어서 합친다
            pending = null;
            storeToken(token);
            saveMeta({ ...previous, login: newId(), ref: target.ref, version: null, error: null, retryAt: 0, failures: 0 });
            backend = { key: keyOf(meta), target };
            await run('manual');
            return null;
        }

        const stored = toState(pending.doc, local, now());
        if (isUntouched(local) || isSameContent(local, stored)) return choose('stored');
        if (isUntouched(stored)) return isOther ? other : choose('local');
        return { kind: 'both', local: countState(local), stored: countState(stored), merged: countState(combineStates(local, stored)) };
    }

    function storeToken(token) {
        if (token === null) erase(storage, KEYS.syncToken);
        else if (!write(storage, KEYS.syncToken, token)) throw new SyncError('storage');
    }

    /** option: 'merge' 합치기, 'local' 이 기기 기준, 'stored' 저장된 것 기준 */
    async function choose(option) {
        const { method, token, target, found, doc: storedDoc } = pending;
        const time = now();
        const device = newId();
        const local = host.getState();
        const base = storedDoc ?? emptyDoc(newId());
        const stored = storedDoc && toState(storedDoc, local, time);
        const texts = [stored && option === 'local' && !isUntouched(stored) ? JSON.stringify(stored) : null, JSON.stringify(local)];
        if (!isUntouched(local) && !host.backup(texts.filter(Boolean))) throw new SyncError('backup');

        const wanted = option === 'merge' ? combineStates(local, stored) : option === 'local' ? local : stored;
        const doc = recordState(base, wanted, time, device);
        const text = serialize(doc);
        if (byteLength(text) > MAX_BYTES) throw new SyncError('too-big');
        let version = found?.version ?? null;
        let hash = found ? hashText(found.text) : null;
        // 합칠 문서가 없으면 여기서 만들고, 있으면 아래 run() 이 다른 기기의 새 변경까지 합쳐 올린다
        if (!storedDoc) {
            ({ version } = await target.write(text, version));
            hash = hashText(text);
        }

        const state = storedDoc ? toState(doc, local, time) : host.getState();
        storeToken(token);
        applyDoc(doc, state);
        saveMeta({ method, device, login: newId(), ref: target.ref, version, hash, uploaded: storedDoc ? lastStamp(storedDoc) : lastStamp(doc), lastSync: storedDoc ? 0 : clock(), checkedAt: clock() });
        backend = { key: keyOf(meta), target };
        pending = null;
        dirty = isDirty();
        if (storedDoc) await run('manual');
        host.onStatus();
        return null;
    }

    async function disconnect() {
        const method = meta?.method;
        clearTimer(timer);
        timer = null;
        [KEYS.sync, KEYS.syncDoc, KEYS.syncToken].forEach(key => erase(storage, key));
        [meta, backend, pending, dirty] = [null, null, null, false];
        host.onStatus();
        await backends[method]?.signOut?.();
    }

    return {
        connect,
        choose,
        cancel() {
            const method = pending?.method;
            pending = null;
            if (!meta) backends[method]?.signOut?.();
        },
        disconnect,
        /** 저장된 데이터를 지우고 연결을 끊는다. 지우지 못했으면 연결을 그대로 둔다. */
        async deleteStored() {
            if (!isOnline()) throw new SyncError('offline');
            await lock(async () => (await openBackend()).remove());
            await disconnect();
        },
        run,
        start: () => { dirty = isDirty(); return run('open'); },
        /** 이 창에서 저장할 때마다 부른다 */
        changed(state) {
            if (!meta) return;
            try {
                currentDoc(state, now());
            } catch (error) {
                fail(error, keyOf(meta));
            }
            const wasDirty = dirty;
            dirty = isDirty();
            if (dirty) schedule();
            if (dirty !== wasDirty || meta.error) host.onStatus();
        },
        /** 화면이 숨겨지기 직전: 미뤄 둔 변경을 바로 올린다 */
        flush: () => (timer !== null ? run('change') : undefined),
        /** 켜 둔 동안 주기적으로 부른다 */
        tick() {
            if (!meta || running) return;
            if (dirty && timer === null && shouldRun('change')) run('change');
            else if (shouldRun('interval')) run('interval');
        },
        /** 다른 창이 연결 정보를 바꿨다 */
        reload() {
            meta = readMeta();
            dirty = isDirty();
            host.onStatus();
        },
        /** 경계 뒤에 한 체크인지. 이 기기의 초기화가 그 체크까지 풀지 않게 한다. */
        checkerAt(time) {
            let doc;
            return taskId => {
                if (doc === undefined) doc = meta ? readDoc() : null;
                return doc !== null && isCheckedNow(doc, taskId, time);
            };
        },
        /** 화면 상태가 깨졌을 때 동기화해 둔 내용으로 되살린다. 없으면 null. */
        recover(local, time) {
            const doc = meta && readDoc();
            return doc ? toState(doc, local, time) : null;
        },
        status: () => ({
            method: meta?.method ?? null,
            ref: meta?.ref ?? null,
            syncing: running !== null,
            dirty,
            lastSync: meta?.lastSync || null,
            error: meta?.error ?? (meta && !isOnline() ? 'offline' : null),
            retryAt: meta?.retryAt ?? 0
        })
    };
}
