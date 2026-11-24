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
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const entry = path.join(__dirname, '../src/index.js');
const appRequire = createRequire(entry);

async function startApp(t, api) {
    const logs = [];
    const app = vm.runInNewContext(fs.readFileSync(entry, 'utf8') + '\napp;', {
        __dirname: path.dirname(entry),
        process: {
            env: {
                SESSION_SECRET: 'synthetic-secret',
                INITIAL_ACCESS_TOKEN: 'synthetic-token',
                INITIAL_USER_ID: '456',
            },
        },
        console: { log() {}, warn() {}, error: (...args) => logs.push(args) },
        require(name) {
            if (name === 'axios') return api;
            if (name === 'dotenv') return { config() {} };
            if (name === 'fs') return { readFileSync: () => '' };
            if (name === 'https')
                return { ...https, createServer: () => ({ listen() {} }) };
            return appRequire(name);
        },
    });
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const home = await fetch(base, {
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
    });
    assert.equal(home.status, 302);
    const cookie = home.headers.get('set-cookie').split(';')[0];
    const upload = await fetch(base + '/upload', {
        headers: { cookie },
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
    });
    assert.equal(upload.status, 200);
    const csrf = (await upload.text()).match(
        /name="csrf-token" content="([a-f0-9]{64})"/
    )[1];
    return {
        logs,
        request: (route, body) =>
            fetch(base + route, {
                ...(body && { method: 'POST', body }),
                headers: { cookie, 'X-CSRF-Token': csrf },
                redirect: 'manual',
                signal: AbortSignal.timeout(5000),
            }),
    };
}

async function checkError(response, status, message) {
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error: true, message });
}

test('reply management only reports confirmed upstream success', async (t) => {
    let result = { success: false };
    const { request, logs } = await startApp(t, {
        post: async (url, body) => {
            assert.equal(new URL(url).pathname, '/123/manage_reply');
            assert.equal(body.hide, false);
            if (result instanceof Error) throw result;
            return { data: result };
        },
    });
    const route = '/manage_reply/123?hide=false';
    for (const failure of [
        { success: false },
        { success: 'true' },
        new Error('Synthetic upstream detail.'),
    ]) {
        result = failure;
        await checkError(
            await request(route, new FormData()),
            502,
            'Unable to update the reply. Try again.'
        );
    }
    result = { success: true };
    assert.deepEqual(await (await request(route, new FormData())).json(), {
        success: true,
    });
    assert.deepEqual(logs, [['Unable to update the reply.']]);
});
