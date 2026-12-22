/*
 * 보안 규칙 테스트. Firestore Emulator 안에서만 돈다. `npm run test:rules` 가 Emulator 를 띄우고 실행한다.
 * `demo-` 로 시작하는 프로젝트 ID 는 Emulator 전용이라 실제 프로젝트에 붙을 수 없다.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFirestore } from '../sync-firebase.js';
import { MAX_BYTES, emptyDoc, serialize } from '../merge.js';

const host = process.env.FIRESTORE_EMULATOR_HOST;
const options = { skip: host ? false : 'Firestore Emulator 가 없음' };
const projectId = 'demo-task-tracker';
const documents = `http://${host}/v1/projects/${projectId}/databases/(default)/documents`;

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
/** Emulator 는 서명 없는 토큰을 받는다 */
function tokenFor(uid, provider = 'google.com') {
    const time = Math.floor(Date.now() / 1000);
    const payload = { iss: `https://securetoken.google.com/${projectId}`, aud: projectId, sub: uid, user_id: uid, auth_time: time, iat: time, exp: time + 3600, firebase: { sign_in_provider: provider, identities: {} } };
    return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.`;
}
const userOf = (uid, provider) => ({ uid, email: `${uid}@example.com`, getIdToken: async () => tokenFor(uid, provider) });
const storeOf = (uid, user = userOf(uid)) => createFirestore({ fetch, config: { projectId }, user, origin: `http://${host}` });
const denied = promise => assert.rejects(promise, { code: 'denied' });

async function status(method, path, { token, fields } = {}) {
    const response = await fetch(`${documents}/${path}`, {
        method,
        body: fields && JSON.stringify({ fields }),
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }
    });
    await response.arrayBuffer();
    return response.status;
}

let number = 0;
const newUid = () => { number += 1; return `user${number}-${Date.now()}`; };
const text = serialize(emptyDoc());
const valid = { format: { integerValue: '1' }, data: { stringValue: text } };

test('규칙: 본인은 만들고 읽고 고치고 지운다', options, async () => {
    const store = storeOf(newUid());
    assert.equal(await store.find(), null);
    const { version } = await store.write(text, null);
    assert.deepEqual(await store.read(), { text, version });
    const next = await store.write(`${text} `, version);
    assert.equal((await store.read()).version, next.version);
    await store.remove();
    assert.equal(await store.find(), null);
});

test('저장: 그 사이 바뀐 문서는 덮어쓰지 않는다', options, async () => {
    const store = storeOf(newUid());
    const { version } = await store.write(text, null);
    await store.write(`${text} `, version);
    await assert.rejects(store.write(text, version), { code: 'conflict' });
    await assert.rejects(store.write(text, null), { code: 'conflict' });
    assert.equal((await store.read()).text, `${text} `);
});

test('규칙: 남의 문서는 읽기·쓰기·지우기가 모두 거부된다', options, async () => {
    const owner = newUid();
    const { version } = await storeOf(owner).write(text, null);
    const intruder = storeOf(owner, { ...userOf(newUid()), uid: owner });
    await denied(intruder.read());
    await denied(intruder.write(text, version));
    await denied(intruder.remove());
    await denied(storeOf(newUid(), { ...userOf('someone'), uid: newUid() }).write(text, null));
});

test('규칙: 로그인하지 않았거나 Google 로그인이 아니면 거부된다', options, async () => {
    const uid = newUid();
    await storeOf(uid).write(text, null);
    assert.equal(await status('GET', `trackers/${uid}`), 403);
    assert.equal(await status('PATCH', `trackers/${uid}`, { fields: valid }), 403);
    assert.equal(await status('DELETE', `trackers/${uid}`), 403);
    await denied(storeOf(uid, userOf(uid, 'anonymous')).read());
    await denied(storeOf(uid, userOf(uid, 'password')).read());
});

test('규칙: 목록 조회, 다른 경로, 하위 문서는 거부된다', options, async () => {
    const uid = newUid();
    const token = tokenFor(uid);
    assert.equal(await status('GET', 'trackers', { token }), 403);
    assert.equal(await status('PATCH', `users/${uid}`, { token, fields: valid }), 403);
    assert.equal(await status('PATCH', `trackers/${uid}/more/a`, { token, fields: valid }), 403);
});

test('규칙: 정해진 모양이 아니면 거부된다', options, async () => {
    const uid = newUid();
    const token = tokenFor(uid);
    const write = fields => status('PATCH', `trackers/${uid}`, { token, fields });
    assert.equal(await write({ ...valid, extra: { booleanValue: true } }), 403);
    assert.equal(await write({ data: valid.data }), 403);
    assert.equal(await write({ format: valid.format }), 403);
    assert.equal(await write({ ...valid, format: { stringValue: '1' } }), 403);
    assert.equal(await write({ ...valid, format: { integerValue: '0' } }), 403);
    assert.equal(await write({ ...valid, data: { stringValue: '' } }), 403);
    assert.equal(await write({ ...valid, data: { mapValue: { fields: {} } } }), 403);
    assert.equal(await write(valid), 200);
});

test('규칙: 큰 문서는 글자 수가 아니라 바이트로 막는다', options, async () => {
    const uid = newUid();
    const token = tokenFor(uid);
    const write = data => status('PATCH', `trackers/${uid}`, { token, fields: { ...valid, data: { stringValue: data } } });
    assert.equal(await write('a'.repeat(MAX_BYTES)), 200);
    assert.equal(await write('a'.repeat(MAX_BYTES + 1)), 403);
    assert.equal(await write('가'.repeat(Math.floor(MAX_BYTES / 3) + 1)), 403);
});

test('규칙: 새 형식으로 올린 문서를 옛 형식으로 되돌리지 못한다', options, async () => {
    const uid = newUid();
    const token = tokenFor(uid);
    const write = format => status('PATCH', `trackers/${uid}`, { token, fields: { ...valid, format: { integerValue: format } } });
    assert.equal(await write('2'), 200);
    assert.equal(await write('1'), 403);
});
