import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createList, moveTask, normalizeState, removeTask, restoreTask, toExport } from '../data.js';
import { KEYS, listBackups } from '../store.js';
import { MAX_BYTES, emptyDoc, parseDoc, recordState, serialize } from '../merge.js';
import { SyncError, TIMING, createSync } from '../sync.js';
import { createGoogle } from '../sync-firebase.js';
import { FILE_NAME, createGist } from '../sync-gist.js';
import { fakeGitHub } from './fake-github.js';
import { addTask, allTasks, createDevice, deleteTask, fakeServer, fakeStorage, findTask, randomFrom, setTask, shared } from './helpers.js';

const at = (...parts) => new Date(2026, 11, ...parts).getTime();
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const names = device => allTasks(device.state).map(({ name }) => name);

/** 두 기기가 같은 저장소에 연결된 상태 */
async function pair(options = {}) {
    const world = { time: at(22, 12) };
    const server = fakeServer(options);
    const phone = createDevice(server, world);
    const desk = createDevice(server, world, options.desk);
    for (const id of ['a', 'b', 'c']) addTask(phone, id);
    await phone.connect();
    assert.equal(await desk.connect(), null);
    assert.deepEqual(shared(desk.state), shared(phone.state));
    return { world, server, phone, desk };
}

/** 모두 연결된 채 몇 번 돌면 모든 기기와 서버가 같아져야 한다 */
async function settle(devices) {
    for (const device of devices) device.online = true;
    for (let round = 0; round < 3; round += 1) for (const device of devices) await device.pull();
    for (const device of devices.slice(1)) assert.deepEqual(shared(device.state), shared(devices[0].state));
}

// --- 켜지 않았을 때 ---

test('동기화를 켜지 않으면 저장소에 아무것도 남기지 않고 요청도 보내지 않는다', async () => {
    const server = fakeServer();
    const device = createDevice(server, { time: at(22, 12) });
    addTask(device, 'a');
    await device.sync.start();
    device.sync.tick();
    await device.sync.run('focus');
    assert.deepEqual([...device.storage.map.keys()], [KEYS.state]);
    assert.equal(server.reads + server.writes, 0);
});

// --- 읽기·쓰기 수 ---

test('Firebase: 앱을 열면 읽기 1번, 체크하면 쓰기 1번, 초기화는 0번', async () => {
    const { world, server, phone } = await pair();
    const cost = async task => {
        const [reads, writes] = [server.reads, server.writes];
        await task();
        return [server.reads - reads, server.writes - writes];
    };
    assert.deepEqual(await cost(() => phone.sync.start()), [1, 0]);
    setTask(phone, 'a', { done: true });
    assert.deepEqual(await cost(() => phone.sync.run('change')), [0, 1]);
    world.time = at(23, 5, 0, 1);
    phone.tick();
    assert.equal(findTask(phone.state, 'a').done, false);
    assert.equal(phone.sync.status().dirty, false);
    assert.deepEqual(await cost(() => phone.sync.run('change')), [0, 0]);
});

test('Firebase: 다른 기기가 먼저 썼으면 다시 읽어 합친 뒤 쓴다', async () => {
    const { server, phone, desk } = await pair();
    setTask(phone, 'a', { done: true });
    await phone.sync.run('change');
    setTask(desk, 'b', { name: '고침' });
    const [reads, writes] = [server.reads, server.writes];
    await desk.sync.run('change');
    assert.deepEqual([server.reads - reads, server.writes - writes], [1, 1]);
    assert.equal(findTask(desk.state, 'a').done, true);
    await settle([phone, desk]);
});

test('확인 간격: 여러 창이 열려 있어도 한 번만 확인하고, 오류 뒤에는 간격을 늘린다', async () => {
    const { world, server, phone } = await pair();
    await phone.sync.run('interval');
    const { reads } = server;
    await phone.sync.run('interval');
    await phone.sync.run('focus');
    assert.equal(server.reads, reads);
    world.time += TIMING.google.interval;
    await phone.sync.run('interval');
    assert.equal(server.reads, reads + 1);
    server.error = 'limit';
    setTask(phone, 'a', { done: true });
    await phone.sync.run('change');
    assert.equal(phone.sync.status().error, 'limit');
    assert.equal(phone.sync.status().dirty, true);
    server.error = null;
    await phone.sync.run('change');
    assert.equal(phone.sync.status().error, 'limit', '바로 다시 두드리지 않는다');
    world.time += HOUR;
    await phone.sync.run('change');
    assert.deepEqual([phone.sync.status().error, phone.sync.status().dirty], [null, false]);
});

// --- 충돌, 삭제, 실행 취소 ---

for (const conditional of [true, false]) {
    const kind = conditional ? 'Firebase' : 'Gist';
    test(`${kind}: 오프라인에서 따로 고친 것이 다시 연결되면 모두 남는다`, async () => {
        const { phone, desk } = await pair({ conditional });
        desk.online = false;
        setTask(desk, 'a', { done: true });
        addTask(desk, 'desk');
        await desk.sync.run('change');
        assert.equal(desk.sync.status().error, 'offline');
        setTask(phone, 'a', { name: '이름 바꿈' });
        addTask(phone, 'phone');
        await phone.pull();
        await settle([phone, desk]);
        assert.deepEqual(new Set(names(phone)), new Set(['이름 바꿈', 'b', 'c', 'desk', 'phone']));
        assert.equal(findTask(phone.state, 'a').done, true);
        assert.equal(desk.sync.status().error, null);
    });

    test(`${kind}: 지운 항목은 오래 꺼져 있던 기기가 되살리지 않고, 실행 취소하면 모두 돌아온다`, async () => {
        const { world, phone, desk } = await pair({ conditional });
        desk.online = false;
        const { state, removed } = removeTask(phone.state, 'b', [], phone.now());
        phone.update(draft => { draft.lists = state.lists; });
        await phone.pull();
        setTask(desk, 'b', { name: '늦은 수정' });
        world.time += 5000;
        await settle([phone, desk]);
        assert.deepEqual(names(desk), ['a', 'c']);
        phone.update(draft => { draft.lists = restoreTask(draft, removed, phone.now()).state.lists; });
        await settle([phone, desk]);
        assert.deepEqual(names(desk), ['a', 'b', 'c']);
    });
}

test('Gist: 동시에 써서 한쪽이 덮여도 다음 동기화에서 복구된다', async () => {
    const { server, phone, desk } = await pair({ conditional: false });
    setTask(phone, 'a', { name: '휴대폰' });
    setTask(desk, 'b', { name: '책상' });
    // 책상이 읽고 쓰기 직전에 휴대폰이 쓴다
    server.beforeWrite = async () => {
        server.beforeWrite = null;
        await phone.sync.run('manual');
    };
    await desk.sync.run('manual');
    assert.doesNotMatch(server.text, /휴대폰/, '덮였다');
    await settle([phone, desk]);
    assert.match(server.text, /휴대폰/);
    assert.deepEqual(names(desk), ['휴대폰', '책상', 'c']);
});

test('여러 창과 옛 창: 동기화 기록 없이 저장된 변경도 다음 동기화에서 올라간다', async () => {
    const { phone, desk } = await pair();
    // 동기화를 모르는 옛 버전의 창은 화면 상태만 저장한다
    const state = structuredClone(phone.state);
    state.lists[0].tasks[0].name = '옛 창에서 고침';
    phone.storage.setItem(KEYS.state, JSON.stringify(state));
    phone.state = normalizeState(JSON.parse(phone.storage.getItem(KEYS.state)), phone.now());
    await settle([phone, desk]);
    assert.equal(names(desk)[0], '옛 창에서 고침');
});

test('올리는 동안 바꾼 것도 잃지 않는다', async () => {
    const { server, phone, desk } = await pair();
    setTask(phone, 'a', { done: true });
    server.beforeWrite = () => {
        server.beforeWrite = null;
        setTask(phone, 'b', { done: true });
    };
    await phone.sync.run('change');
    assert.equal(phone.sync.status().dirty, true);
    await settle([phone, desk]);
    assert.equal(findTask(desk.state, 'b').done, true);
});

// --- 초기화와 체크 ---

test('초기화: 경계 전에 오프라인에서 한 체크는 늦게 올라와도 풀려 있다', async () => {
    const { world, phone, desk } = await pair();
    desk.online = false;
    world.time = at(23, 4, 30);
    setTask(desk, 'a', { done: true });
    world.time = at(23, 6);
    setTask(phone, 'b', { done: true });
    await phone.pull();
    await settle([phone, desk]);
    assert.deepEqual(allTasks(phone.state).map(({ done }) => done), [false, true, false]);
});

test('초기화: 시계가 느린 기기가 늦게 초기화해도 다른 기기의 새 체크는 남는다', async () => {
    const { world, server, phone, desk } = await pair({ desk: { skew: -3 * MINUTE } });
    setTask(phone, 'b', { done: true });
    await phone.pull();
    world.time = at(23, 5, 1);
    phone.tick();
    setTask(phone, 'a', { done: true });
    await phone.pull();
    await desk.pull(); // 책상 시계는 아직 04:58
    assert.equal(findTask(desk.state, 'a').done, true);
    world.time = at(23, 5, 4);
    desk.tick();
    assert.deepEqual(allTasks(desk.state).map(({ done }) => done), [true, false, false], '어제 체크만 풀린다');
    const { writes } = server;
    await settle([phone, desk]);
    assert.equal(findTask(phone.state, 'a').done, true);
    assert.equal(server.writes, writes, '초기화 때문에 쓰지 않는다');
});

test('초기화: 시각 설정을 바꾸면 다른 기기에서도 체크가 그 자리에서 풀리지 않는다', async () => {
    const { world, phone, desk } = await pair();
    world.time = at(22, 12, 30);
    setTask(phone, 'a', { done: true });
    world.time = at(22, 14);
    phone.update(draft => { draft.settings.reset.time = '13:00'; });
    await settle([phone, desk]);
    assert.equal(findTask(desk.state, 'a').done, true);
    world.time = at(23, 13);
    await settle([phone, desk]);
    assert.equal(findTask(desk.state, 'a').done, false);
});

// --- 첫 연결 ---

async function meet() {
    const world = { time: at(22, 12) };
    const server = fakeServer();
    const [phone, desk] = [createDevice(server, world), createDevice(server, world)];
    for (const id of ['a', 'b']) addTask(phone, id);
    await phone.connect();
    addTask(desk, 'x');
    const before = JSON.stringify(desk.state);
    const choice = await desk.connect();
    return { world, server, phone, desk, choice, before };
}

test('첫 연결: 양쪽에 데이터가 있으면 개수를 보여 주고 고를 때까지 아무것도 바꾸지 않는다', async () => {
    const { server, desk, choice, before } = await meet();
    assert.deepEqual(choice, { kind: 'both', local: { lists: 2, tasks: 1 }, stored: { lists: 2, tasks: 2 }, merged: { lists: 2, tasks: 3 } });
    assert.equal(server.writes, 1);
    assert.equal(JSON.stringify(desk.state), before);
    desk.sync.cancel();
    assert.equal(desk.sync.status().method, null);
});

for (const [option, expected] of [['merge', ['a', 'b', 'x']], ['local', ['x']], ['stored', ['a', 'b']]]) {
    test(`첫 연결: ${option} 를 고르면 두 기기가 같아지고 바꾸기 전 데이터가 백업에 남는다`, async () => {
        const { phone, desk, before } = await meet();
        await desk.sync.choose(option);
        const backups = listBackups(desk.storage, KEYS.backupChange).map(({ text }) => text);
        assert.equal(backups[0], before);
        assert.equal(backups.length, option === 'local' ? 2 : 1, '저장된 것을 밀어낼 때는 그것도 남긴다');
        await settle([phone, desk]);
        assert.deepEqual(names(phone), expected);
    });
}

test('첫 연결: 백업하지 못하면 바꾸지 않는다', async () => {
    const { server, desk, before } = await meet();
    desk.storage.full = true;
    const { text } = server;
    await assert.rejects(desk.sync.choose('stored'), { code: 'backup' });
    assert.equal(JSON.stringify(desk.state), before);
    assert.equal(server.text, text);
});

test('첫 연결: 손대지 않은 기본 데이터는 묻지 않고 섞지도 않는다', async () => {
    const world = { time: at(22, 12) };
    const server = fakeServer();
    const [fresh, used] = [createDevice(server, world), createDevice(server, world)];
    await fresh.connect();
    addTask(used, 'a');
    assert.equal(await used.connect(), null);
    await settle([fresh, used]);
    assert.deepEqual([fresh.state.lists.length, names(fresh)], [2, ['a']]);
});

test('첫 연결: 손상된 저장본은 건드리지 않고, 고른 뒤에만 이 기기 데이터로 바꾼다', async () => {
    const server = fakeServer();
    server.text = '{"broken';
    server.version = 7;
    const device = createDevice(server, { time: at(22, 12) });
    addTask(device, 'a');
    assert.deepEqual(await device.connect(), { kind: 'broken', local: { lists: 2, tasks: 1 } });
    assert.equal(server.text, '{"broken');
    await device.sync.choose('local');
    assert.equal(device.sync.status().error, null);
    assert.ok(parseDoc(server.text).tasks.a);
});

// --- 원격 데이터 문제 ---

test('원격이 깨졌거나 비었거나 새 형식이면 이 기기 데이터와 원격을 그대로 두고 알린다', async () => {
    for (const [text, code] of [['', 'broken'], ['{}', 'broken'], ['{"app":"task-tracker-sync","format":1}', 'broken'], ['{"app":"task-tracker-sync","format":9,"lists":{}}', 'newer']]) {
        const { server, phone } = await pair();
        server.text = text;
        server.version += 1;
        setTask(phone, 'a', { done: true });
        const before = JSON.stringify(phone.state);
        await phone.sync.run('manual');
        assert.equal(phone.sync.status().error, code);
        assert.equal(JSON.stringify(phone.state), before);
        assert.equal(server.text, text);
        setTask(phone, 'b', { done: true });
        await phone.sync.run('change');
        assert.equal(server.text, text, '바꿔도 덮어쓰지 않는다');
    }
});

test('저장된 데이터를 지우면 다른 기기는 데이터를 지키고, 다시 연결하면 올린다', async () => {
    const { server, phone, desk } = await pair();
    await phone.sync.deleteStored();
    assert.equal(server.text, null);
    assert.equal(names(phone).length, 3);
    await desk.pull();
    assert.equal(desk.sync.status().error, 'gone');
    assert.equal(names(desk).length, 3);
    assert.equal(server.text, null, '묻지 않고 다시 올리지 않는다');
    assert.equal(await desk.connect(), null);
    assert.equal(desk.sync.status().error, null);
    assert.equal(await phone.connect(), null, '내용이 같으면 묻지 않는다');
    await settle([phone, desk]);
});

test('너무 큰 데이터는 올리지 않고 이 기기에 남기며, 줄이면 다시 올린다', async () => {
    const { world, server, phone } = await pair();
    const { text } = server;
    addTask(phone, 'big');
    setTask(phone, 'big', { name: '가'.repeat(MAX_BYTES / 3) });
    await phone.sync.run('change');
    assert.equal(phone.sync.status().error, 'too-big');
    assert.equal(server.text, text);
    assert.ok(findTask(phone.state, 'big'));
    deleteTask(phone, 'big');
    world.time += HOUR;
    await phone.sync.run('change');
    assert.equal(phone.sync.status().error, null);
});

test('로그인이 풀리거나 규칙이 거부해도 이 기기에는 계속 저장된다', async () => {
    for (const code of ['signed-out', 'denied', 'auth', 'forbidden']) {
        const { world, server, phone, desk } = await pair();
        server.error = code;
        setTask(phone, 'a', { done: true });
        await phone.sync.run('change');
        assert.equal(phone.sync.status().error, code);
        assert.equal(JSON.parse(phone.storage.getItem(KEYS.state)).lists[0].tasks[0].done, true);
        server.error = null;
        world.time += MINUTE;
        await phone.connect(); // 다시 로그인
        assert.equal(phone.sync.status().error, null);
        await settle([phone, desk]);
        assert.equal(findTask(desk.state, 'a').done, true);
    }
});

test('규칙이 적용되기 전이면 연결되지 않고 아무것도 바뀌지 않는다', async () => {
    const server = fakeServer();
    server.error = 'denied';
    const device = createDevice(server, { time: at(22, 12) });
    addTask(device, 'a');
    await assert.rejects(device.connect(), { code: 'denied' });
    assert.deepEqual([...device.storage.map.keys()], [KEYS.state]);
});

test('연결을 끊으면 데이터는 남고 동기화 기록과 토큰은 지워진다', async () => {
    const world = { time: at(22, 12) };
    const server = fakeServer({ conditional: false });
    const device = createDevice(server, world, { method: 'gist' });
    addTask(device, 'a');
    await device.connect();
    assert.equal(device.storage.getItem(KEYS.syncToken), 'token');
    await device.sync.disconnect();
    assert.deepEqual([...device.storage.map.keys()].filter(key => key.includes('sync')), []);
    assert.deepEqual(names(device), ['a']);
    assert.ok(server.text, '저장된 데이터는 남는다');
    addTask(device, 'b');
    await device.sync.run('change');
    assert.doesNotMatch(server.text, /"b"/);
});

test('화면 데이터가 깨지면 동기화 기록에서 되살리고, 삭제로 퍼뜨리지 않는다', async () => {
    const { phone } = await pair();
    const recovered = phone.sync.recover(phone.state, phone.now());
    assert.deepEqual(shared(recovered), shared(phone.state));
});

test('저장본을 지우고 새로 만들면, 꺼져 있던 기기는 합치지 않고 고르게 한다', async () => {
    const { phone, desk } = await pair();
    desk.online = false;
    setTask(desk, 'b', { name: '오프라인 수정' });
    deleteTask(phone, 'a');
    await phone.pull();
    await phone.sync.deleteStored();
    await phone.connect();
    desk.online = true;
    await desk.sync.run('online');
    assert.equal(desk.sync.status().error, 'replaced');
    assert.deepEqual(names(desk), ['a', '오프라인 수정', 'c']);
    assert.deepEqual(names(phone), ['b', 'c']);
    assert.equal((await desk.connect()).kind, 'both');
    await desk.sync.choose('stored');
    await settle([phone, desk]);
    assert.deepEqual(names(desk), ['b', 'c']);
});

test('삭제 표시를 정리하다 충돌해도 다른 기기가 방금 올린 항목은 남는다', async () => {
    const { phone, desk } = await pair({ desk: { skew: 200 * 24 * HOUR } });
    deleteTask(phone, 'a');
    await settle([phone, desk]);
    addTask(phone, 'new');
    await phone.sync.run('change');
    setTask(desk, 'b', { name: '고침' });
    await desk.sync.run('change');
    await settle([phone, desk]);
    assert.deepEqual(names(phone), ['고침', 'c', 'new']);
});

// --- 연결을 바꾸는 중의 경합 ---

/** 풀어 줄 때까지 기다리는 문 */
function gate() {
    let open;
    const wait = new Promise(resolve => { open = resolve; });
    return { wait, open };
}

test('서비스를 여는 중에 끊고 다른 방식으로 연결하면 이전 서비스에는 더 쓰지 않는다', async () => {
    const world = { time: at(22, 12) };
    const [google, gist] = [fakeServer(), fakeServer({ conditional: false })];
    const { wait, open } = gate();
    let signOuts = 0;
    const storage = fakeStorage();
    const first = createDevice(google, world, { storage });
    addTask(first, 'a');
    await first.connect();
    const slow = Object.assign(async options => { await wait; return google.backend(options); }, { signOut: async () => { signOuts += 1; } });
    const device = createDevice(google, world, { storage, backends: { google: slow, gist: gist.backend } });
    const opening = device.sync.start();
    await device.sync.disconnect();
    assert.equal(signOuts, 1, '열기 전에 끊어도 로그아웃한다');
    await device.sync.connect('gist', 'token');
    open();
    await opening;
    const { text } = google;
    addTask(device, 'b');
    await device.sync.run('change');
    assert.equal(google.text, text);
    assert.match(gist.text, /"b"/);
    assert.equal(device.sync.status().error, null);
});

test('끊기 전에 보낸 요청의 늦은 실패는 새 연결에 적히지 않는다', async () => {
    const world = { time: at(22, 12) };
    const [google, gist] = [fakeServer(), fakeServer({ conditional: false })];
    const { wait, open } = gate();
    const device = createDevice(gist, world, {
        method: 'gist',
        backends: {
            google: google.backend,
            gist: async options => ({ ...await gist.backend(options), read: async () => { await wait; throw new SyncError('auth'); } })
        }
    });
    addTask(device, 'a');
    await device.connect();
    const reading = device.sync.run('manual');
    await device.sync.disconnect();
    await device.sync.connect('google');
    open();
    await reading;
    assert.equal(device.sync.status().error, null);
});

test('여러 창: 한 창에서 토큰을 바꾸면 다른 창도 새 토큰을 쓴다', async () => {
    const world = { time: at(22, 12) };
    const server = fakeServer({ conditional: false });
    let valid = 'token';
    const gist = async ({ ref, token }) => {
        const target = await server.backend({ ref, token });
        const check = action => async (...args) => { if (token !== valid) throw new SyncError('auth'); return action.apply(target, args); };
        return { ...target, find: check(target.find), read: check(target.read), write: check(target.write) };
    };
    const storage = fakeStorage();
    const one = createDevice(server, world, { storage, method: 'gist', backends: { gist } });
    await one.connect();
    const two = createDevice(server, world, { storage, method: 'gist', backends: { gist } });
    await two.sync.run('manual');
    valid = 'new';
    await two.sync.run('manual');
    assert.equal(two.sync.status().error, 'auth');
    await one.sync.connect('gist', 'new');
    two.sync.reload();
    world.time += HOUR;
    await two.sync.run('interval');
    assert.equal(two.sync.status().error, null);
});

test('다시 로그인하면서 다른 계정을 고르면 확인을 받은 뒤에만 올린다', async () => {
    const { phone } = await pair();
    const other = fakeServer();
    const device = createDevice({}, { time: phone.clock() }, {
        storage: phone.storage,
        backends: { google: async () => Object.assign(await other.backend(), { ref: { id: 'other', email: 'other@example.com' } }) }
    });
    const choice = await device.connect();
    assert.deepEqual([choice.kind, choice.account, other.text], ['other', 'other@example.com', null]);
    await device.sync.choose('local');
    assert.match(other.text, /"a"/);
});

// --- 무작위 ---

test('세 기기가 무작위로 바꾸고 끊겼다 붙어도 결국 같아지고, 지우지 않은 항목은 남는다', async () => {
    for (let seed = 1; seed <= 40; seed += 1) {
        const random = randomFrom(seed);
        const world = { time: at(1, 12) };
        const server = fakeServer({ conditional: seed % 2 === 0 });
        const devices = [0, 4 * MINUTE, -7 * MINUTE].map(skew => createDevice(server, world, { skew }));
        for (const device of devices) await device.connect();
        const added = new Set();
        const gone = new Set();
        for (let step = 0; step < 80; step += 1) {
            world.time += random(4) === 0 ? random(20) * HOUR : random(30) * MINUTE;
            const device = devices[random(3)];
            device.tick();
            const tasks = allTasks(device.state);
            const task = tasks[random(tasks.length || 1)];
            const action = random(12);
            if (action <= 2 || !task) {
                addTask(device, `t${step}`, { list: random(device.state.lists.length) });
                added.add(`t${step}`);
            } else if (action === 3) {
                setTask(device, task.id, { name: `${task.id}!` });
            } else if (action <= 5) {
                setTask(device, task.id, { done: !task.done });
            } else if (action === 6) {
                deleteTask(device, task.id);
                gone.add(task.id);
            } else if (action === 7) {
                device.update(draft => { draft.lists = draft.lists.map(list => moveTask(list, task.id, list.tasks[0]?.id, false)); });
            } else if (action === 8) {
                device.update(draft => {
                    const from = draft.lists.find(list => list.tasks.some(({ id }) => id === task.id));
                    const to = draft.lists[random(draft.lists.length)];
                    if (from === to) return;
                    from.tasks = from.tasks.filter(({ id }) => id !== task.id);
                    to.tasks.push({ ...task, categoryId: to.categories[0].id });
                });
            } else if (action === 9) {
                device.update(draft => {
                    if (draft.lists.length < 4) draft.lists.push(createList(`탭${step}`, device.now()));
                    else draft.lists.splice(random(4), 1)[0].tasks.forEach(({ id }) => gone.add(id));
                });
            } else if (action === 10) {
                device.update(draft => { draft.settings.reset.time = `${10 + random(10)}:00`; });
            } else {
                device.online = !device.online;
            }
            if (random(3) === 0) await device.sync.run(random(2) ? 'change' : 'manual');
        }
        // 초기화 시각은 정각이다. 시계 오차 때문에 기기마다 다른 주기로 보이지 않게 정각에서 떨어진 때에 견준다.
        world.time = Math.floor(world.time / HOUR) * HOUR + 30 * MINUTE;
        await settle(devices);
        const expected = [...added].filter(id => !gone.has(id)).sort();
        assert.deepEqual(allTasks(devices[0].state).map(({ id }) => id).sort(), expected, `씨앗 ${seed}`);
        const [{ writes }, text] = [server, server.text];
        for (const device of devices) await device.pull();
        assert.deepEqual([server.writes, server.text], [writes, text], `다 맞춘 뒤에는 쓰지 않는다 (씨앗 ${seed})`);
    }
});

// --- Gist 요청 ---

const TOKEN = 'github_pat_good';
const gistOf = (github, token = TOKEN, ref = null) => createGist({ fetch: github.fetch, token, ref, clock: () => 1000 });
const text = serialize(recordState(emptyDoc(), { ...createDevice(fakeServer(), { time: at(22, 12) }).state }, new Date(at(22, 12)), 'aaaaaa'));

test('Gist: 첫 기기는 secret gist 를 만들고 다른 기기는 같은 토큰으로 찾는다', async () => {
    const github = fakeGitHub();
    for (let i = 0; i < 120; i += 1) github.create('me', { 'other.txt': 'x' });
    const first = gistOf(github);
    assert.equal(await first.find(), null);
    await first.write(text, null);
    assert.equal(github.gists.get(first.ref.id).public, false);
    for (let i = 0; i < 120; i += 1) github.create('me', { 'other.txt': 'x' });
    const second = gistOf(github);
    assert.equal((await second.find()).text, text, '두 번째 쪽에 있어도 찾는다');
    assert.deepEqual(second.ref, first.ref);
});

test('Gist: 둘 이상이면 모든 기기가 먼저 만든 것을 고른다', async () => {
    const github = fakeGitHub();
    const newer = github.create('me', { [FILE_NAME]: 'new' }, '2026-12-22T00:00:09Z');
    const older = github.create('me', { [FILE_NAME]: 'old' }, '2026-12-22T00:00:01Z');
    const gist = gistOf(github);
    assert.equal((await gist.find()).text, 'old');
    assert.deepEqual([gist.ref.id, newer.id !== older.id], [older.id, true]);
});

test('Gist: 바뀌지 않았으면 ETag 로 304 를 받는다', async () => {
    const github = fakeGitHub();
    const gist = gistOf(github);
    await gist.write(text, null);
    const { version } = await gist.read(null);
    assert.deepEqual(await gist.read(version), { unchanged: true });
    assert.equal(github.log.at(-1).headers['If-None-Match'], version);
});

test('Gist: 오류를 원인별로 구별한다', async () => {
    const github = fakeGitHub({ tokens: { [TOKEN]: { login: 'me' }, ghp_noscope: { login: 'me', scopes: 'repo, read:org' }, ghp_ok: { login: 'me', scopes: 'repo, gist' }, github_pat_ro: { login: 'me', readonly: true } } });
    const gist = gistOf(github);
    const fails = async (next, code, retryAt) => {
        github.next = next;
        await assert.rejects(gist.read(null), error => error.code === code && (retryAt === undefined || error.retryAt === retryAt), code);
    };
    await gist.write(text, null);
    await fails({ status: 401 }, 'auth');
    await fails({ status: 403, message: 'Resource not accessible' }, 'forbidden');
    await fails({ status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '99' } }, 'limit', 99000);
    await fails({ status: 403, headers: { 'retry-after': '60' } }, 'limit', 61000);
    await fails({ status: 403, message: 'You have exceeded a secondary rate limit' }, 'limit');
    await fails({ status: 429 }, 'limit');
    await fails({ status: 404 }, 'gone');
    await fails({ status: 502 }, 'server');
    await fails('network', 'offline');
    await assert.rejects(gistOf(github, 'ghp_noscope').find(), { code: 'forbidden' });
    assert.equal((await gistOf(github, 'ghp_ok').find()).text, text);
    await assert.rejects(gistOf(github, 'github_pat_ro').write(text, null), { code: 'forbidden' });
    github.gists.get(gist.ref.id).files[FILE_NAME] = 'x'.repeat(1024 * 1024 + 1);
    await assert.rejects(gist.read(null), { code: 'truncated' });
    delete github.gists.get(gist.ref.id).files[FILE_NAME];
    await assert.rejects(gist.read(null), { code: 'gone' });
});

test('Gist: 두 기기가 가짜 GitHub 로 연결하고 서로의 변경을 받는다', async () => {
    const github = fakeGitHub();
    const world = { time: at(22, 12) };
    const server = { backend: async ({ ref, token }) => createGist({ fetch: github.fetch, token: token === 'token' ? TOKEN : token, ref, clock: () => world.time }) };
    const [phone, desk] = [createDevice(server, world, { method: 'gist' }), createDevice(server, world, { method: 'gist' })];
    addTask(phone, 'a');
    await phone.connect();
    await desk.connect();
    addTask(desk, 'b');
    await settle([phone, desk]);
    assert.deepEqual(names(phone), ['a', 'b']);
    assert.equal(github.gists.size, 1);
    await phone.sync.deleteStored();
    assert.equal(github.gists.size, 0);
    await desk.pull();
    assert.equal(desk.sync.status().error, 'gone');
});

test('Google: 로그인 SDK 가 응답하지 않으면 기다리다 오프라인으로 보고, 다음에 다시 불러온다', async () => {
    let loads = 0;
    const google = createGoogle({ config: {}, fetch: null, timeout: 10, loadModule: () => { loads += 1; return new Promise(() => {}); } });
    await assert.rejects(google.open({ ref: null }), { code: 'offline' });
    await assert.rejects(google.load(), { code: 'offline' });
    assert.equal(loads, 4);
});

// --- 토큰 ---

test('토큰은 자기 저장 키와 Authorization 헤더 말고는 어디에도 나타나지 않는다', async t => {
    const secret = 'github_pat_SECRET123';
    const github = fakeGitHub({ tokens: { [secret]: { login: 'me' } } });
    const logged = [];
    for (const name of ['log', 'warn', 'error', 'info', 'debug']) t.mock.method(console, name, (...args) => logged.push(args));
    const world = { time: at(22, 12) };
    const storage = fakeStorage();
    const device = createDevice({ backend: null }, world, { method: 'gist', storage });
    const seen = [];
    const sync = createSync({
        storage,
        clock: () => world.time,
        setTimer: () => 1,
        clearTimer: () => {},
        backends: { gist: async ({ ref, token }) => createGist({ fetch: github.fetch, token, ref }) },
        host: {
            getState: () => device.state,
            apply: state => { device.state = state; storage.setItem(KEYS.state, JSON.stringify(state)); return true; },
            backup: texts => { texts.forEach((backup, i) => storage.setItem(`${KEYS.backupChange}${i || ''}`, backup)); return true; },
            onStatus: () => seen.push(JSON.stringify(sync.status()))
        }
    });
    addTask(device, 'a');
    await sync.connect('gist', secret);
    addTask(device, 'b');
    sync.changed(device.state);
    await sync.run('change');
    for (const next of ['network', { status: 401, message: secret }, { status: 403, message: secret }, { status: 500, message: secret }]) {
        github.next = next;
        const error = await createGist({ fetch: github.fetch, token: secret, ref: { id: 'gist1' } }).read(null).catch(reason => reason);
        seen.push(`${error.message} ${error.stack} ${JSON.stringify(error)}`);
        github.next = next;
        await sync.run('manual');
    }

    const holders = [...storage.map].filter(([, value]) => value.includes(secret)).map(([key]) => key);
    assert.deepEqual(holders, [KEYS.syncToken]);
    assert.ok(!toExport(device.state, new Date(world.time)).includes(secret));
    assert.ok(![...github.gists.values()].some(gist => JSON.stringify(gist).includes(secret)));
    assert.ok(!seen.join().includes(secret), '상태와 오류');
    assert.ok(!JSON.stringify(logged).includes(secret), '로그');
    for (const { url, headers, body = '' } of github.log) {
        assert.ok(!url.includes(secret) && !body.includes(secret));
        const others = Object.entries(headers).filter(([name]) => name !== 'Authorization');
        assert.ok(!JSON.stringify(others).includes(secret));
    }
    await sync.disconnect();
    assert.ok(![...storage.map.values()].some(value => value.includes(secret)));
});

// --- 배포 파일 ---

test('서비스 워커: 페이지가 부르는 모든 파일이 묶음에 있고 외부 주소는 없다', () => {
    const file = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
    const shell = [...file('sw.js').match(/const SHELL = \[([\s\S]*?)\]/)[1].matchAll(/'([^']+)'/g)].map(([, path]) => path);
    assert.ok(shell.every(path => !path.includes('://')));
    const visit = (name, found = new Set()) => {
        if (found.has(name)) return found;
        found.add(name);
        for (const [, path] of file(name).matchAll(/(?:from |import\()'\.\/([^']+)'/g)) visit(path, found);
        return found;
    };
    for (const name of visit('app.js')) assert.ok(shell.includes(name), name);
});

test('설정: 배포본은 Emulator 를 보지 않는다', async () => {
    const { emulator, firebaseConfig } = await import('../sync-config.js');
    assert.equal(emulator, null);
    assert.deepEqual(Object.keys(firebaseConfig).sort(), ['apiKey', 'appId', 'authDomain', 'projectId']);
});
