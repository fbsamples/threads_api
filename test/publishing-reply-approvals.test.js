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
const baseForm = {
    text: 'Approval test',
    topicTag: '',
    replyControl: 'everyone',
};

async function startApp(
    t,
    post,
    signedIn = true,
    get = () => assert.fail('Unexpected Graph read.')
) {
    const app = vm.runInNewContext(
        fs.readFileSync(entryPath, 'utf8') + '\napp;',
        {
            __dirname: path.dirname(entryPath),
            Buffer,
            process: {
                env: {
                    SESSION_SECRET: 'test-secret',
                    INITIAL_ACCESS_TOKEN: signedIn ? 'test-access-token' : '',
                    INITIAL_USER_ID: signedIn ? '456' : '',
                },
            },
            console: { log() {}, error() {} },
            require(name) {
                if (name === 'axios') return { post, get };
                if (name === 'dotenv') return { config() {} };
                if (name === 'fs') return { readFileSync: () => '' };
                if (name === 'https')
                    return { ...https, createServer: () => ({ listen() {} }) };
                return appRequire(name);
            },
        },
        { filename: entryPath }
    );
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    let cookie;
    let globalToken;
    const request = async (route, values) => {
        if (values && !globalToken) await request('/oEmbed');
        const response = await fetch(new URL(route, baseUrl), {
            method: values ? 'POST' : 'GET',
            redirect: 'manual',
            signal: AbortSignal.timeout(10000),
            headers: {
                ...(cookie && { cookie }),
                ...(values && {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'X-CSRF-Token': globalToken,
                }),
            },
            ...(values && {
                body:
                    values instanceof URLSearchParams
                        ? values
                        : new URLSearchParams({ ...baseForm, ...values }),
            }),
        });
        cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
        if (!values)
            globalToken =
                (await response.clone().text()).match(
                    /name="csrf-token" content="([a-f0-9]{64})"/
                )?.[1] ?? globalToken;
        return response;
    };
    return request;
}

test('carousel approvals are sent only on the parent container', async (t) => {
    const calls = [];
    const request = await startApp(t, async (url) => {
        calls.push(new URL(url));
        return { status: 200, data: { id: String(100 + calls.length) } };
    });
    const form = await (await request('/upload')).text();
    assert.match(form, /name="enableReplyApprovals" value="on"/);
    assert.match(form, /Enable Reply Approvals/);
    const values = new URLSearchParams(baseForm);
    values.set('enableReplyApprovals', 'on');
    values.append('attachmentType[]', 'Image');
    values.append('attachmentType[]', 'Image');
    values.append('attachmentUrl[]', 'https://example.com/one.jpg');
    values.append('attachmentUrl[]', 'https://example.com/two.jpg');
    values.append('attachmentAltText[]', '');
    values.append('attachmentAltText[]', '');
    const response = await request('/upload', values);
    assert.equal(response.status, 200);
    assert.equal(calls.length, 3);
    assert.ok(calls.every((url) => url.pathname === '/456/threads'));
    assert.equal(calls[0].searchParams.has('enable_reply_approvals'), false);
    assert.equal(calls[1].searchParams.has('enable_reply_approvals'), false);
    assert.equal(calls[2].searchParams.get('enable_reply_approvals'), 'true');
    assert.equal(calls[2].searchParams.get('media_type'), 'CAROUSEL');
    assert.equal(calls[2].searchParams.get('children'), '101,102');
});

test('unchecked approvals are omitted, malformed input is rejected, and text opt-in auto-publishes', async (t) => {
    const calls = [];
    let reads = 0;
    const request = await startApp(
        t,
        async (url) => {
            calls.push(new URL(url));
            return { status: 200, data: { id: '123' } };
        },
        true,
        async () => {
            reads++;
            assert.fail('Unexpected Graph read.');
        }
    );
    await request('/upload');
    let before = [reads, calls.length];
    const unchecked = await request('/upload', {});
    assert.equal(unchecked.status, 200);
    assert.deepEqual(await unchecked.json(), { id: '123' });
    assert.deepEqual([reads, calls.length], [before[0], before[1] + 1]);
    assert.equal(
        calls.at(-1).searchParams.has('enable_reply_approvals'),
        false
    );
    for (const values of [
        { 'enableReplyApprovals[]': 'on' },
        { 'enableReplyApprovals[value]': 'on' },
        { enableReplyApprovals: 'unexpected' },
    ]) {
        before = [reads, calls.length];
        const response = await request('/upload', values);
        assert.equal(response.status, 400);
        assert.deepEqual(await response.json(), {
            error: true,
            message: 'Check the reply approvals option and try again.',
        });
        assert.deepEqual([reads, calls.length], before);
    }
    before = [reads, calls.length];
    const response = await request('/upload', {
        enableReplyApprovals: 'on',
        autoPublishText: 'on',
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { redirectUrl: '/threads/123' });
    assert.deepEqual([reads, calls.length], [before[0], before[1] + 1]);
    const target = calls.at(-1);
    assert.equal(target.pathname, '/456/threads');
    assert.equal(target.searchParams.get('enable_reply_approvals'), 'true');
    assert.equal(target.searchParams.get('auto_publish_text'), 'true');
});

test('signed-out publishing stays JSON and ghost approvals reject before any child or parent call', async (t) => {
    let calls = 0;
    const request = await startApp(t, async () => {
        calls++;
        return { data: { id: '123' } };
    });
    let signedOutCalls = 0;
    const unexpectedSignedOutCall = async () => {
        signedOutCalls++;
        assert.fail('Unexpected Graph request.');
    };
    const signedOutRequest = await startApp(
        t,
        unexpectedSignedOutCall,
        false,
        unexpectedSignedOutCall
    );
    const signedOut = await signedOutRequest('/upload', {
        enableReplyApprovals: 'on',
    });
    assert.equal(signedOut.status, 401);
    assert.equal(signedOut.headers.get('location'), null);
    assert.match(signedOut.headers.get('content-type'), /application\/json/);
    assert.equal((await signedOut.json()).error, true);
    assert.equal(signedOutCalls, 0);
    await request('/upload');
    const invalidGhost = new URLSearchParams({
        ...baseForm,
        enableReplyApprovals: 'on',
        ghostPostMedia: 'true',
    });
    invalidGhost.append('attachmentType[]', 'Image');
    invalidGhost.append('attachmentType[]', 'Image');
    invalidGhost.append('attachmentUrl[]', 'https://example.invalid/a.jpg');
    invalidGhost.append('attachmentUrl[]', 'https://example.invalid/b.jpg');
    const ghost = await request('/upload', invalidGhost);
    assert.equal(ghost.status, 400);
    assert.deepEqual(await ghost.json(), {
        error: true,
        message: 'Ghost posts do not support reply approvals.',
    });
    assert.equal(calls, 0);
});

test('ghost selection disables approvals and JSON errors are shown without redirecting', async () => {
    let ready;
    let ghostChange;
    const ghost = {
        checked: false,
        addEventListener(name, fn) {
            ghostChange = fn;
        },
    };
    const approvals = { checked: true, disabled: false };
    vm.runInNewContext(
        fs.readFileSync(
            path.join(__dirname, '../public/scripts/reply-approvals.js'),
            'utf8'
        ),
        {
            document: {
                addEventListener(name, fn) {
                    ready = fn;
                },
                querySelector() {
                    return ghost;
                },
                getElementById() {
                    return approvals;
                },
            },
        }
    );
    ready();
    assert.equal(approvals.disabled, false);
    ghost.checked = true;
    ghostChange();
    assert.equal(approvals.checked, false);
    assert.equal(approvals.disabled, true);
    ghost.checked = false;
    ghostChange();
    assert.equal(approvals.disabled, false);

    let submit;
    const error = { textContent: '', hidden: true };
    const form = {
        addEventListener(name, fn) {
            submit = fn;
        },
        getAttribute() {
            return '/upload';
        },
    };
    const responses = [
        {
            ok: false,
            json: async () => ({
                error: true,
                message: 'Sign in before publishing a post.',
            }),
        },
        {
            ok: false,
            json: async () => ({
                error: true,
                message: 'Ghost posts do not support reply approvals.',
            }),
        },
        { ok: true, json: async () => ({ id: '123' }) },
    ];
    const logs = [];
    const overlay = { style: { display: 'none' } };
    const context = {
        document: {
            addEventListener(name, callback) {
                assert.equal(name, 'DOMContentLoaded');
                callback();
            },
            querySelector() {
                return { content: 'synthetic-csrf' };
            },
            getElementById(id) {
                if (id === 'loadingOverlay') return overlay;
                return id === 'form' ? form : id === 'form-error' ? error : {};
            },
        },
        window: { location: { href: '' } },
        console: { error: (...args) => logs.push(args) },
        FormData: class {
            get() {
                return null;
            }
            has() {
                return false;
            }
        },
        fetch: async (_url, options) => {
            assert.equal(options.headers['X-CSRF-Token'], 'synthetic-csrf');
            return responses.shift();
        },
    };
    await vm.runInNewContext(
        fs.readFileSync(
            path.join(__dirname, '../public/scripts/form.js'),
            'utf8'
        ) + '\nprocessFormAsync((id) => `/publish/${id}`);',
        context
    );
    await submit({ preventDefault() {}, target: form });
    assert.match(error.textContent, /Sign in before/);
    assert.equal(error.hidden, false);
    assert.equal(context.window.location.href, '');
    await submit({ preventDefault() {}, target: form });
    assert.match(error.textContent, /Ghost posts/);
    assert.equal(context.window.location.href, '');
    await submit({ preventDefault() {}, target: form });
    assert.equal(context.window.location.href, '/publish/123');
    assert.equal(error.hidden, true);

    // Manual publish ambiguity and repeat-submit locking are covered by the
    // publishing-form-errors fixture. Without an inline error element, retain
    // the existing alert for a correctable failure.
    assert.deepEqual(logs, []);
    assert.equal(overlay.style.display, 'none');

    const alerts = [];
    context.alert = (message) => alerts.push(message);
    context.document.getElementById = (id) =>
        id === 'form' ? form : id === 'submit' ? {} : null;
    context.window.location.href = '';
    form.getAttribute = () => '/publish';
    responses.push({
        ok: false,
        status: 401,
        json: async () => ({
            error: true,
            message: 'Sign in before publishing.',
        }),
    });
    await context.processFormAsync((id) => `/threads/${id}`);
    await submit({ preventDefault() {}, target: form });
    assert.deepEqual(alerts, ['Sign in before publishing.']);
    assert.equal(context.window.location.href, '');
});
