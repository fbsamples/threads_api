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

const entry = path.join(__dirname, '../src/index.js');
const appRequire = createRequire(entry);

test('publishing and reply handlers keep response intermediates out of global state', async (t) => {
    const writes = [];
    const context = {
        __dirname: path.dirname(entry),
        process: {
            env: {
                SESSION_SECRET: 'synthetic-lint-secret',
                INITIAL_ACCESS_TOKEN: 'synthetic-lint-token',
                INITIAL_USER_ID: '456',
            },
        },
        console: { log() {}, error() {} },
        require(name) {
            if (name === 'axios')
                return {
                    get: async () => ({
                        data: { data: { is_valid: true, user_id: '456' } },
                    }),
                    post: async (url, body) => {
                        writes.push({ url: new URL(url), body });
                        return {
                            status: 200,
                            data:
                                new URL(url).pathname === '/123/manage_reply'
                                    ? { success: true }
                                    : { id: '789' },
                        };
                    },
                    delete: () => assert.fail('Unexpected API deletion.'),
                };
            if (name === 'dotenv') return { config() {} };
            if (name === 'fs') return { readFileSync: () => '' };
            if (name === 'https')
                return { ...https, createServer: () => ({ listen() {} }) };
            return appRequire(name);
        },
    };
    const app = vm.runInNewContext(
        fs.readFileSync(entry, 'utf8') + '\napp;',
        context,
        { filename: entry, timeout: 3000 }
    );
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const page = await fetch(`${base}/upload`, {
        signal: AbortSignal.timeout(5000),
    });
    const cookie = page.headers.get('set-cookie').split(';')[0];
    const html = await page.text();
    const csrf = html.match(/name="csrf-token" content="([^"]+)"/)[1];
    async function post(route, body) {
        return fetch(`${base}${route}`, {
            method: 'POST',
            headers: {
                cookie,
                'X-CSRF-Token': csrf,
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams(body),
            signal: AbortSignal.timeout(5000),
        });
    }
    const upload = await post('/upload', {
        text: 'A **spoiler**hidden**spoiler** Z',
        topicTag: '',
        replyControl: 'everyone',
        replyToId: '',
        linkAttachment: '',
    });
    assert.equal(upload.status, 200);
    assert.equal((await upload.json()).id, '789');
    assert.equal(writes[0].url.searchParams.get('text'), 'A hidden Z');
    assert.deepEqual(
        JSON.parse(writes[0].url.searchParams.get('text_entities')),
        [{ entity_type: 'SPOILER', offset: '2', length: '6' }]
    );
    const reply = await post('/manage_reply/123?hide=true', {});
    assert.equal(reply.status, 200);
    await reply.text();
    assert.equal(writes[1].body.hide, true);
    for (const name of [
        'parsedInput',
        'processedText',
        'textEntites',
        'response',
    ]) {
        assert.equal(
            Object.prototype.hasOwnProperty.call(context, name),
            false
        );
    }
});

test('reply network failures show the existing alert and finish loading without an undeclared variable', async () => {
    let ready;
    let submit;
    let started = 0;
    let ended = 0;
    let requests = 0;
    const alerts = [];
    const logs = [];
    const button = { disabled: false };
    const form = {
        querySelector: () => button,
        addEventListener: (_event, handler) => {
            submit = handler;
        },
        getAttribute: () => '/manage_reply/123?hide=true',
    };
    vm.runInNewContext(
        fs.readFileSync(
            path.join(__dirname, '../public/scripts/hide-reply.js'),
            'utf8'
        ),
        {
            URL,
            window: {
                location: new URL(
                    'https://example.invalid/threads/456/replies'
                ),
            },
            document: {
                addEventListener: (_event, handler) => {
                    ready = handler;
                },
                getElementsByClassName: () => [form],
                querySelector: () => ({ content: 'synthetic-csrf' }),
            },
            FormData: function () {},
            fetch: async () => {
                requests++;
                throw new Error('Synthetic network failure.');
            },
            console: { error: (message) => logs.push(message) },
            alert: (message) => alerts.push(message),
            onAsyncRequestStarting: () => started++,
            onAsyncRequestEnded: () => ended++,
        },
        { timeout: 3000 }
    );
    await ready();
    await submit({ preventDefault() {}, target: form });
    assert.deepEqual(alerts, ['Unable to update the reply. Try again.']);
    assert.deepEqual(logs, []);
    assert.equal(requests, 1);
    assert.equal(button.disabled, false);
    assert.equal(started, 1);
    assert.equal(ended, 1);
});
