/* 메모리에서 도는 가짜 GitHub Gist API. fetch 와 같은 모양이라 실제 GitHub 에는 아무것도 보내지 않는다. */
export function fakeGitHub({ tokens = { 'github_pat_good': { login: 'me' } } } = {}) {
    const github = { gists: new Map(), log: [], next: null, count: 0, tokens };
    const reply = (status, body, headers = {}) => new Response(status === 204 || status === 304 ? null : JSON.stringify(body), { status, headers });

    github.create = (login, files, created = `2026-12-22T00:00:0${github.count}Z`) => {
        github.count += 1;
        const gist = { id: `gist${github.count}`, login, files, created_at: created, revision: 1 };
        github.gists.set(gist.id, gist);
        return gist;
    };
    const view = (gist, full) => ({
        id: gist.id,
        created_at: gist.created_at,
        public: false,
        files: Object.fromEntries(Object.entries(gist.files).map(([name, content]) => {
            const truncated = content.length > 1024 * 1024;
            return [name, full ? { filename: name, truncated, content: truncated ? content.slice(0, 1000) : content } : { filename: name }];
        }))
    });

    github.fetch = async (url, { method = 'GET', headers = {}, body } = {}) => {
        const { origin, pathname, searchParams } = new URL(url);
        if (origin !== 'https://api.github.com') throw new Error(`예상하지 못한 주소: ${origin}`);
        github.log.push({ method, path: pathname, url, headers, body });
        if (github.next) {
            const result = github.next;
            github.next = null;
            if (result === 'network') throw new TypeError('Failed to fetch');
            return reply(result.status, { message: result.message ?? '' }, result.headers);
        }
        const user = github.tokens[headers.Authorization?.replace('Bearer ', '')];
        if (!user) return reply(401, { message: 'Bad credentials' });
        const scopes = user.scopes === undefined ? {} : { 'x-oauth-scopes': user.scopes };
        const id = /^\/gists\/([^/]+)$/.exec(pathname)?.[1];
        if (id) {
            const gist = github.gists.get(id);
            if (!gist) return reply(404, { message: 'Not Found' });
            if (method === 'GET') {
                const etag = `W/"${gist.id}-${gist.revision}"`;
                return headers['If-None-Match'] === etag ? reply(304) : reply(200, view(gist, true), { etag, ...scopes });
            }
            if (gist.login !== user.login || user.readonly) return reply(404, { message: 'Not Found' });
            if (method === 'DELETE') {
                github.gists.delete(id);
                return reply(204);
            }
            for (const [name, { content }] of Object.entries(JSON.parse(body).files)) gist.files[name] = content;
            gist.revision += 1;
            return reply(200, view(gist, true));
        }
        if (method === 'POST') {
            if (user.readonly) return reply(403, { message: 'Resource not accessible by personal access token' });
            const input = JSON.parse(body);
            const gist = github.create(user.login, Object.fromEntries(Object.entries(input.files).map(([name, { content }]) => [name, content])));
            gist.public = input.public;
            return reply(201, view(gist, true));
        }
        const mine = [...github.gists.values()].filter(({ login }) => login === user.login).reverse();
        const [size, page] = [Number(searchParams.get('per_page')), Number(searchParams.get('page'))];
        return reply(200, mine.slice(size * (page - 1), size * page).map(gist => view(gist, false)), scopes);
    };
    return github;
}
