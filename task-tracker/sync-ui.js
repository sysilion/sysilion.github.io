/*
 * 설정의 '동기화' 구역과 메인 화면의 작은 알림. 동기화를 켰거나 설정을 열었을 때만 app.js 가 불러온다.
 */
import { KEYS, read } from './store.js';
import { createSync } from './sync.js';
import { createGist } from './sync-gist.js';
import { createGoogle } from './sync-firebase.js';
import { emulator, firebaseConfig } from './sync-config.js';

const METHODS = { google: 'Google 계정', gist: 'GitHub Gist' };
const TOKEN_LINKS = {
    fine: 'https://github.com/settings/personal-access-tokens/new?name=Task+Tracker&description=Task+Tracker+sync&expires_in=90&gists=write',
    classic: 'https://github.com/settings/tokens/new?description=Task+Tracker&scopes=gist'
};

// [설명, 할 수 있는 일]. 할 수 있는 일은 fix() 가 버튼으로 만든다.
const ERRORS = {
    offline: ['인터넷에 연결되지 않았습니다. 바꾼 내용은 이 기기에 저장되어 있고, 다시 연결되면 올립니다.'],
    server: ['서버에서 응답을 받지 못했습니다. 잠시 뒤 자동으로 다시 시도합니다.'],
    limit: ['요청 한도를 넘었습니다. 이 기기에는 계속 저장되고, 한도가 풀리면 자동으로 올립니다.'],
    auth: ['GitHub 토큰이 만료되었거나 지워졌습니다. 새 토큰을 넣어 주세요.', 'login'],
    forbidden: ['토큰에 Gist 쓰기 권한이 없습니다. 아래 권한을 넣은 토큰으로 바꿔 주세요.', 'login'],
    'signed-out': ['Google 로그인이 풀렸습니다. 연결할 때 쓴 계정으로 다시 로그인해 주세요.', 'login'],
    denied: ['동기화 서버가 요청을 거부했습니다. 서버 설정이 아직 끝나지 않았을 수 있습니다. 데이터는 이 기기에 그대로 있습니다. 나중에 다시 시도해 주세요.'],
    gone: ['저장된 데이터가 없습니다. 다른 기기에서 지웠을 수 있습니다. 이 기기 데이터를 다시 올리려면 다시 연결해 주세요.', 'reconnect'],
    broken: ['저장된 데이터가 손상되어 읽지 않았습니다. 이 기기 데이터는 그대로입니다. 다시 연결하면 이 기기 데이터로 바꿀 수 있습니다.', 'reconnect'],
    replaced: ['저장된 데이터가 새로 만들어졌습니다. 이 기기 데이터는 그대로입니다. 다시 연결해 무엇을 남길지 골라 주세요.', 'reconnect'],
    lost: ['이 브라우저의 동기화 기록이 없어졌습니다. 다시 연결해 주세요.', 'reconnect'],
    newer: ['다른 기기에서 더 새로운 버전을 쓰고 있습니다. 새로고침해서 이 기기도 업데이트해 주세요.', 'reload'],
    'too-big': ['데이터가 동기화 한도(512KB)를 넘었습니다. 이 기기에는 계속 저장됩니다. 쓰지 않는 항목을 지우면 다시 올립니다.'],
    truncated: ['저장된 파일이 너무 커서 읽지 않았습니다. Gist 에서 파일을 줄이거나 지운 뒤 다시 시도해 주세요.'],
    storage: ['이 브라우저의 저장 공간이 부족하거나 막혀 있습니다. 공간을 비운 뒤 다시 시도해 주세요.'],
    backup: ['지금 데이터를 백업하지 못해 아무것도 바꾸지 않았습니다. 브라우저 저장 공간을 확인해 주세요.'],
    conflict: ['다른 기기가 동시에 연결했습니다. 다시 시도해 주세요.'],
    'popup-blocked': ['브라우저가 로그인 창을 막았습니다. 주소창에서 이 사이트의 팝업을 허용한 뒤 다시 눌러 주세요.'],
    'popup-closed': ['로그인 창이 닫혀 로그인하지 않았습니다. 다시 눌러 주세요.']
};
const messageOf = code => (ERRORS[code] ?? ERRORS.server)[0];

const count = ({ lists, tasks }) => `탭 ${lists}개, 항목 ${tasks}개`;

function formatTime(time) {
    const date = new Date(time);
    const clock = date.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
    const isToday = date.toDateString() === new Date().toDateString();
    return isToday ? `오늘 ${clock}` : `${date.getMonth() + 1}월 ${date.getDate()}일 ${clock}`;
}

export function createSyncPanel({ storage, host, ui: { h, row, select, section, keepFocus, toast, openDialog } }) {
    const network = (...args) => window.fetch(...args);
    const google = createGoogle({ config: firebaseConfig, emulator, fetch: network });
    const isGoogleReady = Boolean(firebaseConfig.apiKey && firebaseConfig.projectId && firebaseConfig.authDomain);

    const sync = createSync({
        storage,
        host: { ...host, onStatus: () => { update(); host.onStatus(); } },
        backends: {
            google: Object.assign(options => google.open(options), {
                signOut: () => google.signOut().catch(() => toast('Google 로그아웃을 마치지 못했습니다. 인터넷에 연결된 뒤 다시 연결했다가 끊어 주세요.'))
            }),
            gist: async ({ ref, token }) => createGist({ fetch: network, token: token ?? '', ref })
        },
        isOnline: () => navigator.onLine,
        lock: task => (navigator.locks ? navigator.locks.request('task-tracker-sync', task) : task())
    });

    let setup = '';             // 아직 연결하지 않았지만 고른 방식
    let busy = false;           // 연결하는 중
    let problem = null;         // 연결하다 난 오류
    let popupReady = false;     // 로그인 창을 바로 열 수 있는지
    const body = h('div', { className: 'sync' });
    // 다시 그려도 같은 노드를 써야 스크린리더가 바뀐 문구를 읽고, 넣던 토큰이 남는다
    const statusLine = h('p', { className: 'sync-status', role: 'status' });
    const tokenInput = h('input', {
        type: 'password', autocomplete: 'off', spellcheck: false, 'aria-label': 'GitHub 토큰', placeholder: 'github_pat_… 또는 ghp_…', 'data-focus': 'sync-token'
    });

    const button = (label, focus, onclick, props = {}) => h('button', { type: 'button', className: 'button', 'data-focus': focus, disabled: busy, onclick, ...props }, label);
    const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);

    // --- 연결 --------------------------------------------------------------------

    async function attempt(task) {
        const focused = document.activeElement?.dataset.focus;
        busy = true;
        problem = null;
        update();
        try {
            const choice = await task();
            if (choice) askChoice(choice);
            else if (sync.status().method) finish();
        } catch (error) {
            problem = error.code ?? 'server';
        }
        busy = false;
        update();
        // 진행하는 동안 버튼이 꺼져 잃은 키보드 위치를 되찾는다
        if (focused && document.activeElement === document.body) {
            const target = document.querySelector(`[data-focus="${focused}"]:not(:disabled)`) ?? document.querySelector('[data-focus="sync-method"]');
            target?.focus({ preventScroll: true });
        }
    }

    function finish() {
        setup = '';
        tokenInput.value = '';
        const { error } = sync.status();
        if (!error) toast('동기화를 연결했습니다');
    }

    const connectGoogle = () => attempt(async () => {
        await google.signIn();
        return sync.connect('google');
    });
    const connectGist = token => attempt(() => sync.connect('gist', token));
    const reconnect = () => (sync.status().method === 'gist' ? connectGist(read(storage, KEYS.syncToken) ?? '') : attempt(() => sync.connect('google')));

    function prepareGoogle() {
        google.load().then(() => { popupReady = true; }, error => { problem = error.code; }).then(update);
    }

    function askChoice({ kind, account, local, stored, merged }) {
        const dialog = document.getElementById('sync-dialog');
        let chosen = false;
        const option = (id, title, text) => h('button', {
            type: 'button', className: 'button choice', 'data-choice': id,
            onclick: () => {
                chosen = true;
                dialog.close();
                attempt(() => sync.choose(id));
            }
        }, h('strong', {}, title), h('span', {}, text));
        const options = {
            broken: () => [option('local', '이 기기 데이터로 바꾸기', `손상된 데이터를 버리고 ${count(local)}를 올립니다.`)],
            other: () => [option('local', '이 계정에 올리기', `이 기기의 ${count(local)}를 ${account || '이 계정'}에 올립니다. 전에 쓰던 계정과는 더 동기화하지 않습니다.`)],
            both: () => [
                option('merge', '합치기', `${count(merged)}가 됩니다. 양쪽에 있는 같은 항목은 이 기기 것을 씁니다.`),
                option('local', '이 기기 기준', `${count(local)}만 남습니다. 저장된 ${count(stored)}는 연결된 다른 기기에서도 사라집니다.`),
                option('stored', '저장된 것 기준', `${count(stored)}만 남습니다. 이 기기의 ${count(local)}는 자동 백업에만 남습니다.`)
            ]
        }[kind]();
        const [title, text] = {
            broken: ['저장된 데이터를 읽을 수 없습니다', '이 앱에서 만든 형식이 아니거나 손상되었습니다.'],
            other: ['전에 쓰던 계정과 다릅니다', '전에 쓰던 계정으로 이어 가려면 취소하고 다시 로그인해 주세요.'],
            both: ['무엇을 남길까요?', '이 기기와 저장된 곳에 모두 데이터가 있습니다. 바꾸기 전에 지금 데이터를 자동 백업에 남깁니다.']
        }[kind];
        dialog.onclose = () => {
            if (!chosen) sync.cancel();
            update();
        };
        openDialog(dialog, h('div', {},
            h('h2', { id: 'sync-dialog-title' }, title),
            h('p', { className: 'hint' }, text),
            h('div', { className: 'choices' }, ...options),
            h('div', { className: 'actions' }, h('button', { type: 'button', className: 'button push', onclick: () => dialog.close() }, '취소'))), options[0]);
    }

    async function changeMethod(event) {
        const next = event.target.value;
        const { method } = sync.status();
        if (method && next !== method) {
            const question = `${METHODS[method]} 연결을 끊을까요? 이 기기의 데이터와 저장된 데이터는 모두 남습니다.${next ? ` 이어서 ${METHODS[next]} 연결을 준비합니다.` : ''}`;
            if (!confirm(question)) {
                update();
                return;
            }
            await sync.disconnect();
        }
        problem = null;
        popupReady = false;
        tokenInput.value = '';
        setup = sync.status().method ? '' : next;
        if (setup === 'google') prepareGoogle();
        update();
    }

    async function disconnect() {
        if (!confirm('동기화 연결을 끊을까요? 이 기기의 데이터와 저장된 데이터는 모두 남습니다.')) return;
        await sync.disconnect();
        setup = '';
        toast('동기화 연결을 끊었습니다');
        update();
    }

    function deleteStored() {
        const { method } = sync.status();
        const place = method === 'gist' ? 'Gist 를' : '서버에 저장된 데이터를';
        if (!confirm(`${place} 지우고 연결을 끊을까요? 되돌릴 수 없습니다. 이 기기와 다른 기기에 있는 데이터는 남습니다.`)) return;
        attempt(async () => {
            await sync.deleteStored();
            toast('저장된 데이터를 지우고 연결을 끊었습니다');
            return null;
        });
    }

    // --- 화면 --------------------------------------------------------------------

    function tokenForm() {
        return h('form', {
            className: 'sync-setup', autocomplete: 'off',
            onsubmit: event => {
                event.preventDefault();
                const token = tokenInput.value.trim();
                // 헤더에 넣을 수 없는 글자가 섞이면 요청을 만들지 못한다
                if (!/^[\x21-\x7e]+$/.test(token)) {
                    problem = 'auth';
                    update();
                    tokenInput.focus();
                    return;
                }
                connectGist(token);
            }
        },
        h('p', { className: 'hint' }, 'Gist 만 쓸 수 있는 토큰을 만들어 넣어 주세요. ',
            link(TOKEN_LINKS.fine, 'fine-grained 토큰 만들기'), ' (Account permissions 의 Gists: Read and write) 또는 ',
            link(TOKEN_LINKS.classic, 'classic 토큰 만들기'), ' (gist 권한)'),
        h('p', { className: 'hint' }, 'secret gist 는 비공개가 아닙니다. 주소를 아는 사람이면 누구나 볼 수 있습니다.'),
        h('p', { className: 'hint' }, '토큰은 이 브라우저에만 저장하고 연결을 끊으면 지웁니다. 같은 주소(', location.host, ')의 다른 페이지도 읽을 수 있으니 다른 권한은 넣지 말고 만료일을 정해 두세요.'),
        h('div', { className: 'token' }, tokenInput, h('button', { type: 'submit', className: 'button primary', disabled: busy, 'data-focus': 'sync-connect' }, '연결')));
    }

    function googleForm() {
        return h('div', { className: 'sync-setup' },
            h('p', { className: 'hint' }, '누구나 자기 Google 계정으로 쓸 수 있습니다. 데이터는 이 앱의 Firebase 서버에 저장되고 로그인한 본인만 읽고 쓸 수 있습니다. 서버 관리자는 볼 수 있습니다.'),
            h('div', { className: 'actions' }, button(popupReady ? 'Google로 로그인' : '로그인 준비 중', 'sync-login', connectGoogle, { className: 'button primary', disabled: busy || !popupReady })));
    }

    function connected({ method, ref, error }) {
        const fix = ERRORS[error]?.[1];
        const nodes = [];
        if (fix === 'login') {
            if (method === 'google' && !popupReady) prepareGoogle();
            nodes.push(method === 'google' ? googleForm() : tokenForm());
        }
        nodes.push(h('p', { className: 'hint' }, method === 'gist'
            ? link(`https://gist.github.com/${encodeURIComponent(ref.id)}`, '저장된 Gist 보기')
            : `계정: ${ref.email || '이름 없는 계정'}`));
        nodes.push(h('div', { className: 'actions' },
            fix === 'reconnect' ? button('다시 연결', 'sync-reconnect', reconnect, { className: 'button primary' }) : null,
            fix === 'reload' ? button('새로고침', 'sync-reload', () => location.reload(), { className: 'button primary' }) : null,
            button('지금 동기화', 'sync-now', () => sync.run('manual')),
            button('연결 끊기', 'sync-disconnect', disconnect),
            button(method === 'gist' ? 'Gist 삭제' : '서버 데이터 삭제', 'sync-delete', deleteStored, { className: 'button danger' })));
        return nodes;
    }

    function statusText(status) {
        if (problem) return messageOf(problem);
        if (busy) return '연결하는 중입니다.';
        if (!status.method) return setup ? '' : '이 기기에만 저장합니다.';
        const last = status.lastSync ? `마지막 동기화: ${formatTime(status.lastSync)}` : '아직 동기화하지 않았습니다';
        if (status.syncing) return `동기화하는 중입니다. ${last}`;
        if (status.error) {
            const until = status.error === 'limit' && status.retryAt > Date.now() ? ` ${formatTime(status.retryAt)} 뒤에 다시 시도합니다.` : '';
            return `${messageOf(status.error)}${until} ${last}`;
        }
        return status.dirty ? `곧 올립니다. ${last}` : last;
    }

    let drawn = '';
    function draw() {
        const status = sync.status();
        // 문구만 바뀌는 때가 많으므로 버튼과 입력 칸은 달라질 때만 다시 그린다
        const text = statusText(status);
        if (statusLine.textContent !== text) statusLine.textContent = text;
        statusLine.classList.toggle('alert', Boolean(problem || status.error));
        const key = JSON.stringify([status.method, status.ref, ERRORS[status.error]?.[1], setup, busy, popupReady]);
        if (key === drawn && body.isConnected) return;
        drawn = key;

        const method = status.method ?? setup;
        const picker = select([['', '사용 안 함'], ['google', isGoogleReady ? METHODS.google : `${METHODS.google} (준비 중)`], ['gist', METHODS.gist]], method, {
            'data-focus': 'sync-method', disabled: busy, onchange: changeMethod
        });
        picker.options[1].disabled = !isGoogleReady && method !== 'google';
        const content = status.method ? connected(status) : setup === 'gist' ? [tokenForm()] : setup === 'google' ? [googleForm()] : [];
        const replace = () => body.replaceChildren(row('동기화 방식', picker, { hint: '한 기기에서는 한 가지만 씁니다.' }), statusLine, ...content);
        if (body.isConnected) keepFocus(replace, () => document.querySelector('[data-focus="sync-method"]:not(:disabled)'));
        else replace();
    }

    function drawAlert() {
        const { method, error, dirty } = sync.status();
        const node = document.getElementById('sync-alert');
        // 오프라인은 올릴 것이 있을 때만 알린다
        const text = !method || !error || (error === 'offline' && !dirty) ? ''
            : error === 'offline' ? '오프라인입니다. 다시 연결되면 동기화합니다.' : '동기화하지 못했습니다. 이 기기에는 저장되어 있습니다.';
        if (node.dataset.text === text) return;
        node.dataset.text = text;
        node.replaceChildren(...(text ? [text, ' ', h('a', { href: '#settings', onclick: () => { goToSync = true; } }, '자세히')] : []));
    }

    let goToSync = false;
    window.addEventListener('hashchange', () => {
        if (!goToSync) return;
        goToSync = false;
        const heading = document.getElementById('settings-sync-title');
        heading?.focus({ preventScroll: true });
        heading?.scrollIntoView();
    });

    function update() {
        draw();
        drawAlert();
    }
    window.addEventListener('online', update);
    window.addEventListener('offline', update);

    return {
        sync,
        render() {
            draw();
            return section('sync', '동기화', '켜면 여러 기기에서 같은 목록을 씁니다. 테마와 보고 있는 탭은 기기마다 따로입니다.', body);
        }
    };
}
