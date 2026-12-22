/*
 * Google 로그인과 Firestore 저장.
 * Firestore SDK 는 쓰지 않는다. 사용자마다 문서 하나를 읽고 쓰는 데는 REST 로 충분하고, REST 의 updateTime 조건 덕분에
 * 체크할 때 읽기 없이 쓰기 한 번으로 끝난다. SDK 는 로그인용만, 이 방식을 켰을 때 불러온다.
 */
import { SyncError } from './sync.js';

// 버전을 고정한 주소라 내용이 바뀌지 않고 브라우저가 1년 동안 보관한다
const SDK = 'https://www.gstatic.com/firebasejs/13.5.1';

// 응답이 끝내 오지 않으면 동기화가 멈춘 채 다른 창까지 막으므로 포기하고 나중에 다시 한다
const TIMEOUT_MS = 20000;
function within(promise, timeout = TIMEOUT_MS) {
    let timer;
    const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new SyncError('offline')), timeout); });
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// --- 저장 -----------------------------------------------------------------------

export function createFirestore({ fetch, config, user, origin = 'https://firestore.googleapis.com' }) {
    const root = `projects/${config.projectId}/databases/(default)/documents`;
    const path = `/trackers/${encodeURIComponent(user.uid)}`;

    async function request(method, suffix, body) {
        let token;
        try {
            token = await within(user.getIdToken());
        } catch (error) {
            throw toAuthError(error);
        }
        const text = body && JSON.stringify(body);
        let response;
        try {
            response = await fetch(`${origin}/v1/${root}${suffix}`, {
                method,
                body: text,
                cache: 'no-store',
                signal: AbortSignal.timeout(TIMEOUT_MS),
                // 창을 닫는 중에도 끝까지 보낸다. 브라우저가 64KB 까지만 허용한다.
                keepalive: Boolean(text) && new TextEncoder().encode(text).length < 60000,
                headers: { Authorization: `Bearer ${token}`, ...(text ? { 'Content-Type': 'application/json' } : {}) }
            });
        } catch {
            throw new SyncError('offline');
        }
        const result = await response.json().catch(() => ({}));
        if (response.ok) return result;
        throw toError(response.status, result.error ?? {});
    }

    function toError(status, { status: name, message = '' }) {
        if (status === 401) return new SyncError('signed-out');
        if (name === 'RESOURCE_EXHAUSTED' || status === 429) return new SyncError('limit');
        if (name === 'FAILED_PRECONDITION' || name === 'ALREADY_EXISTS' || name === 'ABORTED') return new SyncError('conflict');
        if (name === 'PERMISSION_DENIED') return new SyncError('denied');
        // 데이터베이스를 아직 만들지 않았을 때도 404 다
        if (status === 404) return new SyncError(/database/i.test(message) && !/document/i.test(message) ? 'denied' : 'gone');
        return new SyncError('server');
    }

    const store = {
        ref: { id: user.uid, email: user.email ?? '' },
        conditional: true,

        find: () => store.read().catch(error => {
            if (error.code === 'gone') return null;
            throw error;
        }),

        async read() {
            const { fields, updateTime } = await request('GET', path);
            return { text: fields?.data?.stringValue ?? '', version: updateTime };
        },

        async write(text, version) {
            const { format } = JSON.parse(text);
            const { writeResults } = await request('POST', ':commit', {
                writes: [{
                    update: { name: `${root}/trackers/${user.uid}`, fields: { format: { integerValue: String(format) }, data: { stringValue: text } } },
                    // 읽은 뒤로 다른 기기가 썼으면 거부된다
                    currentDocument: version ? { updateTime: version } : { exists: false }
                }]
            });
            return { version: writeResults[0].updateTime };
        },

        remove: () => request('DELETE', path)
    };
    return store;
}

// --- 로그인 ----------------------------------------------------------------------

const AUTH_ERRORS = {
    'auth/popup-blocked': 'popup-blocked',
    'auth/popup-closed-by-user': 'popup-closed',
    'auth/cancelled-popup-request': 'popup-closed',
    'auth/user-cancelled': 'popup-closed',
    'auth/network-request-failed': 'offline',
    'auth/too-many-requests': 'limit',
    'auth/quota-exceeded': 'limit',
    'auth/user-token-expired': 'signed-out',
    'auth/invalid-user-token': 'signed-out',
    'auth/user-disabled': 'signed-out',
    'auth/user-not-found': 'signed-out',
    'auth/unauthorized-domain': 'denied',
    'auth/operation-not-allowed': 'denied',
    'auth/configuration-not-found': 'denied'
};
const toAuthError = error => (error instanceof SyncError ? error : new SyncError(AUTH_ERRORS[error?.code] ?? 'server'));

/** loadModule 은 테스트에서 바꿔 끼운다 */
export function createGoogle({ config, emulator, fetch, loadModule = url => import(url), timeout }) {
    let loading = null;

    /** SDK 를 불러오고 저장된 로그인을 되살린다. 팝업은 누른 직후에만 열리므로 로그인 버튼을 누르기 전에 끝내 둔다. */
    function load() {
        loading ??= within((async () => {
            const [{ initializeApp }, sdk] = await Promise.all([loadModule(`${SDK}/firebase-app.js`), loadModule(`${SDK}/firebase-auth.js`)]);
            const auth = sdk.getAuth(initializeApp(config, 'task-tracker'));
            if (emulator) sdk.connectAuthEmulator(auth, emulator.auth, { disableWarnings: true });
            await auth.authStateReady();
            return { sdk, auth };
        })(), timeout).catch(() => {
            loading = null;
            throw new SyncError('offline');
        });
        return loading;
    }

    return {
        load,

        async signIn() {
            const { sdk, auth } = await load();
            const provider = new sdk.GoogleAuthProvider();
            provider.setCustomParameters({ prompt: 'select_account' });
            await sdk.signInWithPopup(auth, provider).catch(error => { throw toAuthError(error); });
        },

        async open({ ref }) {
            const { auth } = await load();
            const user = auth.currentUser;
            if (!user) throw new SyncError('signed-out');
            if (ref && ref.id !== user.uid) throw new SyncError('signed-out');
            return createFirestore({ fetch, config, user, origin: emulator?.firestore });
        },

        /** 로그인 정보는 브라우저에 남으므로, 오류 때문에 열지 못한 상태에서 연결을 끊어도 SDK 로 지운다 */
        async signOut() {
            const { sdk, auth } = await load();
            await sdk.signOut(auth);
        }
    };
}
