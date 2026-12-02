/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * All rights reserved.
 * This source code is licensed under the license found in the
 * LICENSE file in the root directory of this source tree.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

test('reply controls toggle only after confirmation and ignore duplicate submits', async () => {
    let action = '/manage_reply/123?hide=true&username=example';
    let submit;
    let finish;
    const button = { value: 'Hide', disabled: false };
    const alerts = [];
    const calls = [];
    let loading = false;
    const form = {
        querySelector: () => button,
        addEventListener: (_event, callback) => {
            submit = callback;
        },
        getAttribute: () => action,
        setAttribute: (_name, value) => {
            action = value;
        },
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
                addEventListener: (_event, callback) => callback(),
                getElementsByClassName: () => [form],
                querySelector: () => ({ content: 'synthetic-csrf' }),
            },
            FormData: class {},
            alert: (message) => alerts.push(message),
            onAsyncRequestStarting: () => {
                loading = true;
            },
            onAsyncRequestEnded: () => {
                loading = false;
            },
            fetch: (url, options) => {
                calls.push(new URL(url).searchParams.get('hide'));
                assert.equal(options.mode, 'same-origin');
                assert.equal(options.headers['X-CSRF-Token'], 'synthetic-csrf');
                return new Promise((resolve, reject) => {
                    finish = { resolve, reject };
                });
            },
        }
    );
    const event = { preventDefault() {} };
    const confirmed = { ok: true, json: async () => ({ success: true }) };
    const pending = submit(event);
    assert.ok(button.disabled && loading);
    await submit(event);
    assert.deepEqual(calls, ['true']);
    finish.resolve(confirmed);
    await pending;
    assert.equal(action, '/manage_reply/123?hide=false&username=example');
    assert.equal(button.value, 'Unhide');

    for (const fail of [
        () =>
            finish.resolve({
                ok: true,
                json: async () => ({ success: false }),
            }),
        () => finish.reject(new Error('Synthetic network error.')),
    ]) {
        const attempt = submit(event);
        fail();
        await attempt;
        assert.equal(action, '/manage_reply/123?hide=false&username=example');
        assert.equal(button.value, 'Unhide');
        assert.ok(!button.disabled && !loading);
    }
    const retry = submit(event);
    finish.resolve(confirmed);
    await retry;
    assert.equal(action, '/manage_reply/123?hide=true&username=example');
    assert.equal(button.value, 'Hide');
    assert.ok(!button.disabled && !loading);
    assert.deepEqual(calls, ['true', 'false', 'false', 'false']);
    assert.deepEqual(alerts, [
        'Unable to update the reply. Try again.',
        'Unable to update the reply. Try again.',
    ]);
});
