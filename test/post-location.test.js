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

async function startApp(t, get, signedIn = true) {
    const app = vm.runInNewContext(
        fs.readFileSync(entry, 'utf8') + '\napp;',
        {
            __dirname: path.dirname(entry),
            process: {
                env: {
                    SESSION_SECRET: 'test-secret',
                    ...(signedIn && {
                        INITIAL_ACCESS_TOKEN: 'test-token',
                        INITIAL_USER_ID: '456',
                    }),
                },
            },
            console: { log() {}, error() {} },
            require(name) {
                if (name === 'axios') return { get };
                if (name === 'dotenv') return { config() {} };
                if (name === 'fs') return { readFileSync: () => '' };
                if (name === 'https')
                    return { ...https, createServer: () => ({ listen() {} }) };
                return appRequire(name);
            },
        },
        { filename: entry }
    );
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    let cookie;
    return async (route) => {
        const response = await fetch(new URL(route, base), {
            redirect: 'manual',
            signal: AbortSignal.timeout(10000),
            headers: { ...(cookie && { cookie }) },
        });
        cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
        return response;
    };
}

test('post location IDs link to location details while poll and ghost fields keep working', async (t) => {
    const calls = [];
    let locationId = '345';
    let locationUnavailable = false;
    let locationConfig;
    const request = await startApp(t, async (url, options) => {
        const apiUrl = new URL(url);
        calls.push(apiUrl);
        if (apiUrl.pathname === '/123/insights') return { data: { data: [] } };
        if (apiUrl.pathname === '/debug_token') {
            assert.equal(options.maxRedirects, 0);
            return { data: { data: { is_valid: true, user_id: '456' } } };
        }
        if (apiUrl.pathname === '/456') {
            assert.equal(options.maxRedirects, 0);
            return { data: { id: '456' } };
        }
        if (apiUrl.searchParams.get('fields') === 'id,media_type,owner') {
            assert.equal(options.maxRedirects, 0);
            return { data: { id: '123', owner: { id: '456' } } };
        }
        if (apiUrl.pathname === '/345')
            return { data: { id: '345', name: 'Example Location' } };
        if (apiUrl.searchParams.get('fields') === 'location_id') {
            locationConfig = options;
            if (locationUnavailable)
                throw new Error('Optional location field unavailable.');
            return { data: { location_id: locationId } };
        }
        return {
            data: {
                text: 'Example post',
                poll_attachment: { option_a: 'Option A', option_b: 'Option B' },
                ghost_post_status: 'ACTIVE',
                access_token: 'synthetic-response-token',
            },
        };
    });
    const html = await (await request('/threads/123')).text();
    assert.equal(calls[0].pathname, '/123');
    assert.ok(
        !calls[0].searchParams.get('fields').split(',').includes('location_id')
    );
    assert.equal(calls[1].origin, 'https://graph.threads.com');
    assert.equal(calls[1].pathname, '/123');
    assert.equal(calls[1].searchParams.get('fields'), 'location_id');
    assert.equal(calls[1].searchParams.get('access_token'), 'test-token');
    assert.equal(locationConfig.maxRedirects, 0);
    assert.match(
        html,
        /<td>Location ID<\/td><td><a href="\/locationSearch\?locationId=345">345<\/a>/
    );
    assert.match(html, /Option A/);
    assert.match(html, /<td>Is Ghost Post<\/td><td>true<\/td>/);
    assert.doesNotMatch(
        html,
        /test-token|synthetic-response-token|access_token/
    );
    const linked = await (
        await request('/locationSearch?locationId=345')
    ).text();
    assert.match(linked, /Example Location/);
    assert.match(
        await (await request('/threads/123/insights')).text(),
        /<h1>Media Insights<\/h1>/
    );
    for (const value of [
        undefined,
        '',
        '0',
        '0123',
        '<script>invalid</script>',
        { id: '345' },
    ]) {
        locationId = value;
        const untagged = await (await request('/threads/123')).text();
        assert.match(untagged, /Example post/);
        assert.doesNotMatch(
            untagged,
            /<td>Location ID<|locationId=|<script>invalid/
        );
    }
    locationUnavailable = true;
    const compatible = await (await request('/threads/123')).text();
    assert.match(compatible, /Example post/);
    assert.match(compatible, /Option A/);
    assert.doesNotMatch(
        compatible,
        /locationId=|Optional location field unavailable/
    );
});

test('failed primary loads and signed-out requests never perform an optional location probe', async (t) => {
    let calls = 0;
    const request = await startApp(t, async (url) => {
        calls++;
        assert.notEqual(new URL(url).searchParams.get('fields'), 'location_id');
        throw {
            response: { data: { error: { message: 'Post unavailable.' } } },
        };
    });
    let signedOutCalls = 0;
    const signedOut = await startApp(
        t,
        () => {
            signedOutCalls++;
        },
        false
    );
    assert.equal((await signedOut('/threads/123')).status, 302);
    assert.equal(signedOutCalls, 0);
    const html = await (await request('/threads/123')).text();
    assert.equal(calls, 1);
    assert.doesNotMatch(html, /locationId=/);
});
