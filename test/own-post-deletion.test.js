/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * All rights reserved.
 * This source code is licensed under the license found in the
 * LICENSE file in the root directory of this source tree.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { once } = require('node:events');
const { test } = require('node:test');

const entryPath = path.join(__dirname, '../src/index.js');
const appRequire = createRequire(entryPath);
const ownPost = {
    id: '123',
    owner: { id: '456' },
    media_type: 'TEXT_POST',
    text: 'Test post',
};

async function startApp(t, api, authenticated = true, onApp) {
    const app = vm.runInNewContext(
        fs.readFileSync(entryPath, 'utf8') + '\napp;',
        {
            __dirname: path.dirname(entryPath),
            process: {
                env: {
                    SESSION_SECRET: 'test-session-secret',
                    ...(authenticated && {
                        INITIAL_ACCESS_TOKEN: 'test-access-token',
                        INITIAL_USER_ID: '456',
                    }),
                },
            },
            console: { log() {}, error() {} },
            require(name) {
                if (name === 'axios') return api;
                if (name === 'dotenv') return { config() {} };
                if (name === 'fs') return { readFileSync: () => '' };
                if (name === 'https')
                    return { ...https, createServer: () => ({ listen() {} }) };
                return appRequire(name);
            },
        },
        { filename: entryPath }
    );
    onApp?.(app);
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    let cookie;
    let requestCsrfToken;
    const request = async (route, options = {}) => {
        if (options.method === 'POST' && !requestCsrfToken) {
            const home = await request('/');
            const page = home.status === 302 ? await request('/oEmbed') : home;
            requestCsrfToken = (await page.text()).match(
                /name="csrf-token" content="([a-f0-9]{64})"/
            )[1];
        }
        const response = await fetch(new URL(route, baseUrl), {
            ...options,
            redirect: 'manual',
            signal: AbortSignal.timeout(10000),
            headers: {
                ...(cookie && { cookie }),
                ...(options.method === 'POST' && {
                    'X-CSRF-Token': requestCsrfToken,
                }),
                ...options.headers,
            },
        });
        cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
        return response;
    };
    return request;
}

function apiForPost(
    post = ownPost,
    remove = () => assert.fail('Unexpected deletion')
) {
    return {
        async get(url) {
            const apiUrl = new URL(url);
            if (apiUrl.pathname === '/debug_token')
                return { data: { data: { is_valid: true, user_id: '456' } } };
            if (apiUrl.pathname === '/456') return { data: { id: '456' } };
            if (apiUrl.pathname === '/123') return { data: post };
            return { data: { data: [ownPost] } };
        },
        delete: remove,
    };
}

async function csrfToken(request) {
    const html = await (await request('/threads')).text();
    const match = html.match(/name="csrfToken" value="([a-f0-9]{64})"/);
    assert.ok(match, 'A session-bound token is included in the form');
    return match[1];
}

function deleteRequest(request, token, extra = {}) {
    return request('/threads/123/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrfToken: token, ...extra }),
    });
}

test('only eligible rows in the own-post list show controls and cancellation prevents submission', async (t) => {
    const api = apiForPost();
    const get = api.get;
    api.get = async (url) =>
        new URL(url).pathname === '/456/threads'
            ? {
                  data: {
                      data: [
                          ownPost,
                          {
                              ...ownPost,
                              id: '124',
                              media_type: 'REPOST_FACADE',
                          },
                          { ...ownPost, id: '125', media_type: undefined },
                          { ...ownPost, id: '126', media_type: 'UNSUPPORTED' },
                      ],
                  },
              }
            : get(url);
    const request = await startApp(t, api);
    const html = await (await request('/threads')).text();
    assert.match(html, /aria-label="Delete Post" title="Delete Post"/);
    assert.match(html, /action="\/threads\/123\/delete" method="POST"/);
    assert.doesNotMatch(html, /action="\/threads\/(124|125|126)\/delete"/);
    const handler = html
        .match(/onsubmit="([^"]+)"/)[1]
        .replaceAll('&#39;', "'");
    let prompt;
    const submit = vm.runInNewContext(`(function () { ${handler} })()`, {
        confirm(message) {
            prompt = message;
            return false;
        },
    });
    assert.equal(submit, false);
    assert.match(prompt, /Are you sure\?.*cannot be undone/);
    assert.doesNotMatch(
        await (await request('/replies')).text(),
        /csrfToken|Delete Post/
    );
});

test('authentication, forged tokens, and cross-session tokens cannot trigger deletion', async (t) => {
    let calls = 0;
    const api = {
        get: async () => {
            calls++;
            return { data: { data: [ownPost] } };
        },
        delete: () => assert.fail('Unexpected deletion'),
    };
    const signedOut = await startApp(t, api, false);
    assert.equal((await deleteRequest(signedOut, 'forged')).status, 401);
    assert.equal(calls, 0);
    const request = await startApp(t, api);
    assert.equal((await deleteRequest(request, 'forged')).status, 403);
    assert.equal(calls, 0);
    const token = await csrfToken(request);
    const anotherSession = await startApp(t, api);
    await csrfToken(anotherSession);
    const callsBeforePost = calls;
    assert.equal((await deleteRequest(anotherSession, token)).status, 403);
    assert.equal(calls, callsBeforePost);
    const invalid = await request('/threads/%2F%2Fexample.com/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrfToken: token }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(calls, callsBeforePost);
});

test('ownership comes from the authenticated API identity, not submitted or initial user IDs', async (t) => {
    for (const post of [
        { ...ownPost, owner: { id: '999' } },
        { id: '123', media_type: 'TEXT_POST' },
        { ...ownPost, media_type: 'REPOST_FACADE' },
        { ...ownPost, media_type: undefined },
        { ...ownPost, media_type: 'UNSUPPORTED' },
    ]) {
        const request = await startApp(t, apiForPost(post));
        const token = await csrfToken(request);
        const response = await deleteRequest(request, token, {
            owner: '456',
            user_id: '456',
        });
        assert.equal(response.status, 403);
        assert.match(
            await response.text(),
            /Choose one of your posts|post type is not supported/
        );
    }
    let removed = false;
    const api = apiForPost(ownPost, async (url, options) => {
        assert.equal(new URL(url).pathname, '/123');
        assert.equal(
            new URL(url).searchParams.get('access_token'),
            'test-access-token'
        );
        assert.ok(options.httpsAgent);
        removed = true;
        return { data: { success: true, deleted_id: '123' } };
    });
    const get = api.get;
    api.get = async (url) =>
        new URL(url).pathname === '/456/threads' && removed
            ? { data: { data: [] } }
            : get(url);
    const request = await startApp(t, api);
    assert.equal(Object.hasOwn(ownPost, 'is_reply'), false);
    const response = await deleteRequest(request, await csrfToken(request), {
        owner: '999',
        user_id: '999',
    });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/threads');
    assert.equal(removed, true);
    assert.doesNotMatch(await (await request('/threads')).text(), /Test post/);
});

test('unconfirmed or failed API responses show an error and do not redirect', async (t) => {
    const responses = [
        () => ({ data: { success: false, deleted_id: '123' } }),
        () => ({ data: { success: true, deleted_id: '999' } }),
        () => {
            throw {
                response: {
                    data: {
                        error: { message: 'Delete permission is required.' },
                    },
                },
            };
        },
    ];
    for (const result of responses) {
        const request = await startApp(
            t,
            apiForPost(ownPost, async () => result())
        );
        const response = await deleteRequest(request, await csrfToken(request));
        assert.equal(response.status, 502);
        assert.equal(response.headers.get('location'), null);
        assert.match(
            await response.text(),
            /Deletion was not confirmed|Delete permission is required/
        );
    }
});

test('owned detail shows Delete after Quote and Repost and reuses the existing guarded POST', async (t) => {
    let deleted = 0;
    const api = apiForPost(ownPost, async () => {
        deleted++;
        return { data: { success: true, deleted_id: '123' } };
    });
    const get = api.get;
    const reads = [];
    const readConfigs = [];
    api.get = async (url, config) => {
        const read = new URL(url);
        reads.push(read);
        readConfigs.push(config);
        if (read.searchParams.get('fields') === 'location_id') {
            return { data: {} };
        }
        return get(url, config);
    };
    const remove = api.delete;
    api.delete = async (url, config) => {
        assert.equal(config.maxRedirects, undefined);
        assert.ok(config.httpsAgent);
        return remove(url, config);
    };
    const request = await startApp(t, api);
    const html = await (await request('/threads/123')).text();
    assert.equal(reads[1].searchParams.get('fields'), 'location_id');
    assert.deepEqual(
        readConfigs.map((config) => config.maxRedirects),
        [undefined, 0, 0, 0, 0]
    );
    const quotePosition = html.indexOf('<td>Quote</td>');
    const repostPosition = html.indexOf('<td>Repost</td>');
    const deletePosition = html.indexOf('<td>Delete</td>');
    assert.ok(
        quotePosition >= 0 &&
            repostPosition > quotePosition &&
            deletePosition > repostPosition
    );
    assert.match(html, /aria-label="Delete Post" title="Delete Post"/);
    assert.match(html, /href="\/threads\/123\/insights"/);
    const mainRead = reads.find((url) => url.pathname === '/123');
    assert.equal(
        mainRead.searchParams.get('fields').split(',').includes('owner'),
        false
    );
    assert.ok(
        reads.some(
            (url) =>
                url.pathname === '/123' &&
                url.searchParams.get('fields') === 'id,media_type,owner'
        )
    );
    const tokenMatch = html.match(/name="csrfToken" value="([a-f0-9]{64})"/);
    assert.ok(tokenMatch);
    const token = tokenMatch[1];
    const handler = html
        .match(/onsubmit="([^"]+)"/)[1]
        .replaceAll('&#39;', "'");
    assert.equal(
        vm.runInNewContext(`(function () { ${handler} })()`, {
            confirm: () => false,
        }),
        false
    );
    assert.equal(deleted, 0);
    assert.equal(await csrfToken(request), token);
    const secondDetail = await (await request('/threads/123')).text();
    assert.match(secondDetail, new RegExp(`name="csrfToken" value="${token}"`));
    const response = await deleteRequest(request, token);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/threads');
    assert.equal(deleted, 1);
    assert.ok(
        readConfigs
            .slice(-2)
            .every((config) => config.maxRedirects === undefined)
    );
});

test('detail hides Delete for foreign or unsupported posts and preserves the page when the owner probe fails', async (t) => {
    for (const post of [
        { ...ownPost, owner: { id: '999' } },
        { ...ownPost, owner: undefined },
        { ...ownPost, media_type: 'REPOST_FACADE' },
        { ...ownPost, media_type: 'UNSUPPORTED' },
    ]) {
        const request = await startApp(t, apiForPost(post));
        const html = await (
            await request('/threads/123?owner=456&user_id=456')
        ).text();
        assert.match(html, /Test post/);
        assert.doesNotMatch(html, /Delete Post|name="csrfToken"/);
        if (post.owner?.id === '456') {
            assert.match(html, /href="\/threads\/123\/insights"/);
        } else {
            assert.doesNotMatch(html, /<td>Insights<\/td>|View Insights/);
        }
    }
    const api = apiForPost();
    const get = api.get;
    api.get = async (url) => {
        if (new URL(url).searchParams.get('fields') === 'id,media_type,owner') {
            throw {
                response: {
                    status: 403,
                    data: { error: { message: 'Owner field is unavailable.' } },
                },
            };
        }
        return get(url);
    };
    const request = await startApp(t, api);
    const response = await request('/threads/123');
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /Test post/);
    assert.match(html, /<td>Quote<\/td>/);
    assert.match(html, /<td>Repost<\/td>/);
    assert.doesNotMatch(
        html,
        /Delete Post|Owner field is unavailable|<td>Insights<\/td>|View Insights/
    );
});

test('signed-out and nonnumeric detail requests do not call the API', async (t) => {
    const api = {
        get: () => assert.fail('Unexpected API read'),
        delete: () => assert.fail('Unexpected deletion'),
    };
    const signedOut = await startApp(t, api, false);
    assert.equal((await signedOut('/threads/123')).status, 302);
    const request = await startApp(t, api);
    assert.equal((await request('/threads/%2F%2Fexample.com')).status, 400);
});

test('delete limits block API work and keep independent client IP budgets', async (t) => {
    let app;
    let reads = 0;
    let deletes = 0;
    const api = apiForPost(ownPost, async () => {
        deletes++;
        return { data: { success: true, deleted_id: ownPost.id } };
    });
    const get = api.get;
    api.get = async (url) => {
        reads++;
        return get(url);
    };
    const request = await startApp(t, api, true, (instance) => {
        app = instance;
    });
    const token = await csrfToken(request);
    for (let i = 0; i < 10; i++) {
        const response = await deleteRequest(request, token);
        assert.equal(response.status, 303);
        await response.text();
    }
    const readCount = reads;
    const blocked = await deleteRequest(request, token);
    assert.equal(blocked.status, 429);
    const retryAfter = Number(blocked.headers.get('retry-after'));
    assert.ok(retryAfter > 0 && retryAfter <= 60);
    const blockedHtml = await blocked.text();
    assert.match(
        blockedHtml,
        /Error: Too many delete requests\. Wait a minute and try again\./
    );
    assert.match(blockedHtml, /href="\/threads">Back to Your Posts<\/a>/);
    assert.doesNotMatch(blockedHtml, /\.!|action="\/repost"|quotePostId=/);
    assert.equal(reads, readCount);
    assert.equal(deletes, 10);

    async function signedOutClient(host) {
        const server = http.createServer(app);
        server.listen(0, host);
        await once(server, 'listening');
        t.after(() => new Promise((resolve) => server.close(resolve)));
        const address = host.includes(':') ? `[${host}]` : host;
        const base = `http://${address}:${server.address().port}`;
        const home = await fetch(base, { signal: AbortSignal.timeout(10000) });
        const cookie = home.headers.get('set-cookie').split(';')[0];
        const csrf = (await home.text()).match(
            /name="csrf-token" content="([a-f0-9]{64})"/
        )[1];
        return () =>
            fetch(`${base}/threads/123/delete`, {
                method: 'POST',
                redirect: 'manual',
                signal: AbortSignal.timeout(10000),
                headers: { cookie, 'X-CSRF-Token': csrf },
            });
    }
    const sameIp = await signedOutClient('127.0.0.1');
    const sameIpResponse = await sameIp();
    assert.equal(sameIpResponse.status, 429);
    await sameIpResponse.text();
    const otherIp = await signedOutClient('::1');
    for (let i = 0; i < 10; i++) {
        const response = await otherIp();
        assert.equal(response.status, 401);
        await response.text();
    }
    const otherIpBlocked = await otherIp();
    assert.equal(otherIpBlocked.status, 429);
    assert.ok(Number(otherIpBlocked.headers.get('retry-after')) > 0);
    await otherIpBlocked.text();
    assert.equal(reads, readCount);
    assert.equal(deletes, 10);
});

test('the shared error banner preserves message punctuation and escapes text', () => {
    const pug = appRequire('pug');
    const template = path.join(__dirname, '../views/error.pug');
    for (const message of [
        'The post ID is invalid.',
        'Already punctuated!',
        '<script>Example error</script>.',
    ]) {
        const html = pug.renderFile(template, {
            title: 'Thread',
            error: message,
        });
        const escaped = message.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        assert.ok(html.includes(`Error: ${escaped}`));
        assert.doesNotMatch(html, /Error Occured|\.!|<script>Example error/);
        assert.match(html, /href="\/threads">Back to Your Posts<\/a>/);
        assert.doesNotMatch(html, /action="\/repost"|quotePostId=|\/undefined/);
    }
    const empty = pug.renderFile(template, { title: 'Thread' });
    assert.doesNotMatch(empty, /alert-error|Error:/);
});

test('the renamed error page preserves post and deletion failure statuses', async (t) => {
    let reads = 0;
    const api = apiForPost(ownPost, async () => {
        throw {
            response: {
                data: {
                    error: { message: '<script>Example failure</script>.' },
                },
            },
        };
    });
    const get = api.get;
    api.get = async (url) => {
        reads++;
        return get(url);
    };
    const request = await startApp(t, api);
    const invalid = await request('/threads/not-a-number');
    assert.equal(invalid.status, 400);
    assert.equal(reads, 0);
    const invalidHtml = await invalid.text();
    assert.match(invalidHtml, /Error: The post ID is invalid\./);
    assert.match(invalidHtml, /href="\/threads">Back to Your Posts<\/a>/);
    assert.doesNotMatch(
        invalidHtml,
        /Error Occured|\.!|action="\/repost"|quotePostId=/
    );
    const forbidden = await deleteRequest(request, 'synthetic-invalid-token');
    assert.equal(forbidden.status, 403);
    assert.equal(reads, 0);
    assert.match(
        await forbidden.text(),
        /Error: The request could not be verified\./
    );
    const token = await csrfToken(request);
    const failed = await deleteRequest(request, token);
    assert.equal(failed.status, 502);
    assert.equal(failed.headers.get('location'), null);
    const failedHtml = await failed.text();
    assert.match(
        failedHtml,
        /Error: &lt;script&gt;Example failure&lt;\/script&gt;\./
    );
    assert.doesNotMatch(failedHtml, /<script>Example failure|\.!/);
    assert.match(failedHtml, /href="\/threads">Back to Your Posts<\/a>/);
});

test('bulk deletion checks the entire selection before deleting any post', async (t) => {
    const api = apiForPost();
    const get = api.get;
    api.get = async (url) =>
        new URL(url).pathname === '/124'
            ? { data: { ...ownPost, id: '124', owner: { id: '999' } } }
            : get(url);
    const request = await startApp(t, api);
    const body = new URLSearchParams([
        ['csrfToken', await csrfToken(request)],
        ['thread_ids', '123'],
        ['thread_ids', '124'],
    ]);
    const response = await request('/threads/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
    });
    assert.equal(response.status, 403);
    assert.match(await response.text(), /Choose one of your posts/);
});
