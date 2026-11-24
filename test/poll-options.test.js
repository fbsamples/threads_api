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
    const app = vm.runInNewContext(fs.readFileSync(entry, 'utf8') + '\napp;', {
        __dirname: path.dirname(entry),
        process: {
            env: {
                SESSION_SECRET: 'synthetic-secret',
                INITIAL_ACCESS_TOKEN: 'synthetic-token',
                INITIAL_USER_ID: '456',
            },
        },
        console: { log() {}, warn() {}, error() {} },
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
        request: (route, body) =>
            fetch(base + route, {
                ...(body && { method: 'POST', body }),
                headers: { cookie, 'X-CSRF-Token': csrf },
                redirect: 'manual',
                signal: AbortSignal.timeout(5000),
            }),
    };
}

function uploadForm(values = {}) {
    const form = new FormData();
    for (const [name, value] of Object.entries({
        text: 'Example post',
        topicTag: '',
        ...values,
    })) {
        if (Array.isArray(value)) {
            for (const item of value) form.append(`${name}[]`, item);
        } else {
            form.append(name, value);
        }
    }
    return form;
}

async function checkError(response, status, message) {
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error: true, message });
}

test('poll options enforce the UTF-8 byte limit before publishing', async (t) => {
    const calls = [];
    const { request } = await startApp(t, {
        post: async (url) => {
            calls.push(new URL(url));
            return { data: { id: '123' } };
        },
    });
    const valid = ['א'.repeat(12) + 'x', 'あ'.repeat(8), '😀'.repeat(6)];
    const invalid = ['א'.repeat(13), 'あ'.repeat(9), '😀'.repeat(7)];
    for (const [index, option] of invalid.entries()) {
        const field = ['pollOptionA', 'pollOptionB', 'pollOptionD'][index];
        await checkError(
            await request(
                '/upload',
                uploadForm({
                    pollOptionA: 'A',
                    pollOptionB: 'B',
                    pollOptionC: 'C',
                    [field]: option,
                })
            ),
            400,
            'Each poll option must fit within 25 UTF-8 bytes.'
        );
    }
    for (const values of [
        { pollOptionB: 'B' },
        { pollOptionA: 'A' },
        { pollOptionD: 'D' },
        { pollOptionA: '   ', pollOptionB: 'B' },
        { pollOptionA: '   ', pollOptionB: 'B', pollOptionD: 'D' },
        { pollOptionA: 'A', pollOptionB: '   ' },
        {
            pollOptionA: '   ',
            pollOptionB: '   ',
            pollOptionC: 'C',
            pollOptionD: 'D',
        },
    ]) {
        await checkError(
            await request('/upload', uploadForm(values)),
            400,
            'Enter poll options A and B.'
        );
        assert.equal(calls.length, 0);
    }
    for (const values of [
        { pollOptionA: 'A', pollOptionB: 'B', pollOptionD: 'D' },
        { pollOptionA: 'A', pollOptionB: 'B', pollOptionD: '   ' },
        {
            pollOptionA: 'A',
            pollOptionB: 'B',
            pollOptionC: '   ',
            pollOptionD: 'D',
        },
    ]) {
        await checkError(
            await request('/upload', uploadForm(values)),
            400,
            'Enter poll option C before adding option D.'
        );
        assert.equal(calls.length, 0);
    }
    for (const values of [
        { pollOptionA: ['A'], pollOptionB: 'B', pollOptionD: 'D' },
        { pollOptionB: 'B', linkAttachment: 'https://example.invalid/link' },
    ]) {
        await checkError(
            await request('/upload', uploadForm(values)),
            400,
            'Check the post options and attachments, then try again.'
        );
        assert.equal(calls.length, 0);
    }
    const padded = `  ${'x'.repeat(25)}  `;
    for (const values of [
        { pollOptionA: valid[0], pollOptionB: valid[1], pollOptionC: valid[2] },
        {
            pollOptionA: padded,
            pollOptionB: ' B ',
            pollOptionC: '   ',
            pollOptionD: '   ',
        },
        {
            pollOptionA: ' A ',
            pollOptionB: ' B ',
            pollOptionC: ` ${valid[1]} `,
            pollOptionD: ` ${valid[2]} `,
        },
    ]) {
        assert.equal(
            (await request('/upload', uploadForm(values))).status,
            200
        );
    }
    assert.deepEqual(JSON.parse(calls[0].searchParams.get('poll_attachment')), {
        option_a: valid[0],
        option_b: valid[1],
        option_c: valid[2],
    });
    assert.deepEqual(JSON.parse(calls[1].searchParams.get('poll_attachment')), {
        option_a: 'x'.repeat(25),
        option_b: 'B',
    });
    assert.deepEqual(JSON.parse(calls[2].searchParams.get('poll_attachment')), {
        option_a: 'A',
        option_b: 'B',
        option_c: valid[1],
        option_d: valid[2],
    });
});

test('browser counts poll options in UTF-8 bytes', () => {
    const source = fs.readFileSync(
        path.join(__dirname, '../public/scripts/form.js'),
        'utf8'
    );
    const warnings = [];
    const validate = vm.runInNewContext(source + '\nisFormDataValid;', {
        document: { addEventListener() {} },
        TextEncoder,
        alert: (message) => warnings.push(message),
    });
    for (const [valid, invalid] of [
        ['א'.repeat(12) + 'x', 'א'.repeat(13)],
        ['あ'.repeat(8), 'あ'.repeat(9)],
        ['😀'.repeat(6), '😀'.repeat(7)],
        [`  ${'x'.repeat(25)}  `, `  ${'x'.repeat(26)}  `],
    ]) {
        const form = new FormData();
        form.set('pollOptionA', 'A');
        form.set('pollOptionB', valid);
        assert.equal(validate(form), true);
        form.set('pollOptionB', invalid);
        assert.equal(validate(form), false);
    }
    const blank = new FormData();
    blank.set('pollOptionA', '   ');
    blank.set('pollOptionB', 'B');
    assert.equal(validate(blank), false);
    assert.deepEqual(warnings, [
        ...Array(4).fill('Each poll option must fit within 25 UTF-8 bytes.'),
        'Options A and B are required for polls.',
    ]);
});
