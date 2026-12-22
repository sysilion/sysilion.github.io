/*
 * GitHub Gist 에 저장하기. 토큰은 Authorization 헤더로만 보내고, 오류에는 code 만 담는다.
 */
import { SyncError } from './sync.js';

export const FILE_NAME = 'task-tracker-sync.json';
const API = 'https://api.github.com';
const PAGE_SIZE = 100;
const MAX_PAGES = 30; // GitHub 가 돌려주는 최대치(3000개)

export function createGist({ fetch, token, ref = null, clock = Date.now }) {
    async function request(path, { method = 'GET', body, etag } = {}) {
        const text = body && JSON.stringify(body);
        let response;
        try {
            response = await fetch(`${API}${path}`, {
                method,
                body: text,
                cache: 'no-store',
                referrerPolicy: 'no-referrer',
                signal: AbortSignal.timeout(20000),
                // 창을 닫는 중에도 끝까지 보낸다. 브라우저가 64KB 까지만 허용한다.
                keepalive: Boolean(text) && new TextEncoder().encode(text).length < 60000,
                headers: {
                    Accept: 'application/vnd.github+json',
                    Authorization: `Bearer ${token}`,
                    'X-GitHub-Api-Version': '2022-11-28',
                    ...(etag ? { 'If-None-Match': etag } : {})
                }
            });
        } catch {
            throw new SyncError('offline');
        }
        if (response.ok || response.status === 304) return response;
        throw await toError(response, path);
    }

    async function toError(response, path) {
        const { status, headers } = response;
        if (status === 401) return new SyncError('auth');
        if (status === 403 || status === 429) {
            const { message = '' } = await response.json().catch(() => ({}));
            const wait = Number(headers.get('retry-after'));
            const isLimit = status === 429 || wait > 0 || headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(message);
            if (!isLimit) return new SyncError('forbidden');
            const reset = headers.get('x-ratelimit-remaining') === '0' ? Number(headers.get('x-ratelimit-reset')) * 1000 : 0;
            return new SyncError('limit', wait > 0 ? clock() + wait * 1000 : reset);
        }
        // 권한이 없는 토큰으로 만들거나 고치면 GitHub 는 404 를 준다. 만들 때의 404 는 권한 문제다.
        if (status === 404) return new SyncError(path === '/gists' ? 'forbidden' : 'gone');
        return new SyncError('server');
    }

    const url = () => `/gists/${encodeURIComponent(gist.ref.id)}`;

    const gist = {
        ref,
        conditional: false,

        async find() {
            let oldest = null;
            for (let page = 1; page <= MAX_PAGES; page += 1) {
                const response = await request(`/gists?per_page=${PAGE_SIZE}&page=${page}`);
                // classic 토큰에 gist 권한이 없으면 secret gist 가 목록에서 빠져 '없음'으로 보인다
                const scopes = response.headers.get('x-oauth-scopes');
                if (token.startsWith('ghp_') && scopes !== null && !scopes.split(/,\s*/).includes('gist')) throw new SyncError('forbidden');
                const items = await response.json();
                for (const item of items) {
                    // 두 기기가 동시에 만들어 둘이 됐으면 모든 기기가 먼저 만든 것을 고른다
                    if (item.files?.[FILE_NAME] && (!oldest || item.created_at < oldest.created_at)) oldest = item;
                }
                if (items.length < PAGE_SIZE) break;
            }
            if (!oldest) return null;
            gist.ref = { id: oldest.id };
            return gist.read(null);
        },

        async read(version) {
            const response = await request(url(), { etag: version });
            if (response.status === 304) return { unchanged: true };
            const { files } = await response.json();
            const file = files?.[FILE_NAME];
            if (!file) throw new SyncError('gone');
            // 앱은 1 MB 를 넘겨 쓰지 않는다. 잘린 내용은 합치지도 덮어쓰지도 않는다.
            if (file.truncated) throw new SyncError('truncated');
            return { text: file.content, version: response.headers.get('etag') };
        },

        // Gist 에는 조건부 쓰기가 없다. 동시에 써서 덮여도 각 기기가 문서 전체를 갖고 있어 다음에 합칠 때 복구된다.
        async write(text) {
            const files = { [FILE_NAME]: { content: text } };
            if (gist.ref) {
                await request(url(), { method: 'PATCH', body: { files } });
            } else {
                const response = await request('/gists', { method: 'POST', body: { description: 'Task Tracker sync data', public: false, files } });
                gist.ref = { id: (await response.json()).id };
            }
            return { version: null };
        },

        async remove() {
            await request(url(), { method: 'DELETE' }).catch(error => { if (error.code !== 'gone') throw error; });
        }
    };
    return gist;
}
