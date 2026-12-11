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

const fallback = 'Unable to submit the form. Reload the page and try again.';

function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

test('publishing forms display server error messages, safely fall back, and keep success behavior', async () => {
    const source = fs.readFileSync(
        path.join(__dirname, '../public/scripts/form.js'),
        'utf8'
    );
    const unconfirmed =
        'Publishing was not confirmed. Check Threads before trying again.';
    for (const scenario of [
        {
            payload: {
                message:
                    'Too many publishing requests. Wait a minute and try again.',
            },
            expected:
                'Too many publishing requests. Wait a minute and try again.',
        },
        {
            payload: { message: '<script>Example error</script>' },
            expected: '<script>Example error</script>',
        },
        { payload: { message: '' }, expected: fallback },
        { payload: { message: '   ' }, expected: fallback },
        { payload: { message: { text: 'Not a string.' } }, expected: fallback },
        { payload: null, expected: fallback },
        {
            status: 502,
            invalidJson: true,
            expected: fallback,
            media: true,
            retry: true,
        },
        ...['/upload', '/publish'].map((action) => ({
            action,
            autoPublish: action === '/upload',
            status: 502,
            payload: { error: true, message: unconfirmed },
            unconfirmed: true,
        })),
        {
            action: '/upload',
            autoPublish: true,
            transportError: true,
            unconfirmed: true,
        },
        { action: '/publish', ok: true, invalidJson: true, unconfirmed: true },
        {
            action: '/publish',
            payload: { error: true, message: 'Enter a numeric container ID.' },
            expected: 'Enter a numeric container ID.',
            retry: true,
        },
        { ok: true, payload: { id: '123' }, destination: '/publish/123' },
        {
            ok: true,
            story: true,
            payload: { id: '123' },
            destination: '/publish/123?story=1',
        },
        {
            action: '/publish',
            ok: true,
            payload: { id: '123' },
            destination: '/threads/123',
        },
        {
            action: '/publish',
            story: true,
            ok: true,
            payload: { id: '456', storyStatus: 'UNKNOWN' },
            inline: 'Sharing to Instagram Stories could not be confirmed.',
        },
        {
            autoPublish: true,
            story: true,
            ok: true,
            payload: { id: '456', storyStatus: 'SUCCESS' },
            inline: 'The post was shared to Instagram Stories.',
        },
        {
            autoPublish: true,
            ok: true,
            payload: { id: '456' },
            unconfirmed: true,
        },
        {
            action: '/publish',
            story: true,
            ok: true,
            payload: {
                id: '456',
                storyStatus: 'FAILED',
                redirectUrl: '/threads/456',
            },
            unconfirmed: true,
        },
        {
            ok: true,
            payload: { error: true, message: 'synthetic-private-marker' },
            expected: 'The server returned an unexpected response.',
        },
        {
            ok: true,
            autoPublish: true,
            payload: { redirectUrl: '/threads/456' },
            destination: '/threads/456',
        },
    ]) {
        const action = scenario.action ?? '/upload';
        const pending = scenario.destination ? deferred() : null;
        let submit;
        let calls = 0;
        const alerts = [];
        const button = { disabled: false };
        const uncertaintyMessage = { textContent: '' };
        const overlay = { style: { display: 'none' } };
        const result = {
            hidden: true,
            focus() {
                this.focused = true;
            },
        };
        const resultStatus = {};
        const resultLink = {};
        const form = {
            style: {},
            addEventListener(name, callback) {
                assert.equal(name, 'submit');
                submit = callback;
            },
            getAttribute(name) {
                assert.equal(name, 'action');
                return action;
            },
        };
        const window = { location: { href: '' } };
        const Form = class extends FormData {
            constructor() {
                super();
                if (scenario.autoPublish) this.set('autoPublishText', 'on');
                if (scenario.story)
                    this.set(
                        action === '/publish' ? 'story' : 'instagramStoryMode',
                        action === '/publish' ? '1' : 'dark'
                    );
                if (scenario.media) this.set('attachmentType[]', 'Image');
            }
        };
        const context = vm.createContext({
            window,
            FormData: Form,
            document: {
                addEventListener(name, callback) {
                    assert.equal(name, 'DOMContentLoaded');
                    callback();
                },
                getElementById(id) {
                    return {
                        form,
                        submit: button,
                        loadingOverlay: overlay,
                        'publish-uncertainty': uncertaintyMessage,
                        'story-result': result,
                        'story-result-status': resultStatus,
                        'story-result-link': resultLink,
                    }[id];
                },
                querySelector(selector) {
                    assert.equal(selector, 'meta[name="csrf-token"]');
                    return { content: 'synthetic-csrf-token' };
                },
            },
            alert(value) {
                alerts.push(value);
            },
            console: { error() {} },
            async fetch(url, options) {
                calls++;
                assert.equal(url, action);
                assert.equal(options.method, 'POST');
                assert.equal(options.mode, 'same-origin');
                assert.equal(
                    options.headers['X-CSRF-Token'],
                    'synthetic-csrf-token'
                );
                assert.ok(options.body instanceof Form);
                if (scenario.media) {
                    assert.equal(options.body.get('attachmentType[]'), 'Image');
                    assert.equal(options.body.has('autoPublishText'), false);
                }
                if (pending && calls === 1) await pending.promise;
                if (scenario.transportError)
                    throw new Error('Synthetic connection loss.');
                const status =
                    scenario.retry && calls === 2
                        ? 200
                        : scenario.status ?? (scenario.ok ? 200 : 400);
                return {
                    status,
                    ok: status >= 200 && status < 300,
                    async json() {
                        if (scenario.retry && calls === 2) return { id: '123' };
                        if (scenario.invalidJson)
                            throw new SyntaxError(
                                'Synthetic non-JSON error response.'
                            );
                        return scenario.payload;
                    },
                };
            },
        });
        await vm.runInContext(
            source +
                `\nprocessFormAsync(id => \`/${
                    action === '/upload' ? 'publish' : 'threads'
                }/\${id}\`);`,
            context
        );
        assert.equal(typeof submit, 'function');
        let prevented = false;
        const first = submit({
            target: form,
            preventDefault() {
                prevented = true;
            },
        });
        if (pending) {
            try {
                assert.equal(calls, 1);
                await submit({ target: form, preventDefault() {} });
                assert.equal(
                    calls,
                    1,
                    'An in-flight post is not submitted again.'
                );
                assert.equal(window.location.href, '');
            } finally {
                pending.resolve();
                await first;
            }
        } else {
            await first;
        }
        assert.ok(prevented);
        assert.equal(calls, 1);
        assert.equal(overlay.style.display, 'none');
        if (scenario.unconfirmed) {
            assert.deepEqual(alerts, []);
            assert.equal(uncertaintyMessage.textContent, unconfirmed);
            assert.equal(window.location.href, '');
            assert.equal(button.disabled, true);
            await submit({ target: form, preventDefault() {} });
            assert.equal(
                calls,
                1,
                'An unconfirmed post is not submitted again.'
            );
            assert.equal(uncertaintyMessage.textContent, unconfirmed);
        } else if (scenario.inline) {
            assert.equal(result.hidden, false);
            assert.equal(result.focused, true);
            assert.equal(resultStatus.textContent, scenario.inline);
            assert.equal(resultLink.href, '/threads/456');
            assert.equal(window.location.href, '');
            await submit({ target: form, preventDefault() {} });
            assert.equal(calls, 1);
        } else if (scenario.destination) {
            assert.deepEqual(alerts, []);
            assert.equal(window.location.href, scenario.destination);
            await submit({ target: form, preventDefault() {} });
            assert.equal(calls, 1, 'A completed post is not submitted again.');
        } else {
            assert.deepEqual(alerts, [scenario.expected]);
            assert.equal(window.location.href, '');
            assert.equal(button.disabled, false);
            assert.equal(uncertaintyMessage.textContent, '');
            if (scenario.retry) {
                await submit({ target: form, preventDefault() {} });
                assert.equal(calls, 2);
                assert.equal(
                    window.location.href,
                    action === '/upload' ? '/publish/123' : '/threads/123'
                );
            }
        }
    }
});

test('container status displays safe failures and polls only while processing', async () => {
    const source = fs.readFileSync(
        path.join(__dirname, '../public/scripts/publish.js'),
        'utf8'
    );
    for (const [status, expected, label] of [
        [
            undefined,
            'Unable to check the post status. Refresh this page to try again.',
            'Unknown',
        ],
        [
            'synthetic-private-marker',
            'Unable to check the post status. Refresh this page to try again.',
            'Unknown',
        ],
        ['ERROR', 'The post could not be processed.', 'ERROR'],
        [
            'EXPIRED',
            'The media container expired without publishing.',
            'EXPIRED',
        ],
        [
            'PUBLISHED',
            'This media has already been published. Check Threads for your post.',
            'PUBLISHED',
        ],
        ['IN_PROGRESS', '', 'IN_PROGRESS'],
        ['FINISHED', '', 'FINISHED'],
    ]) {
        const message = { textContent: '' };
        const indicator = { innerText: 'Previous status' };
        const explanation = {
            children: ['Previous explanation'],
            replaceChildren(...children) {
                this.children = children;
            },
        };
        const button = {
            disabled: false,
            removeAttribute() {
                this.disabled = false;
            },
        };
        const timers = [];
        const logs = [];
        let loading = false;
        let loadingAtFetch;
        let ended = 0;
        let requests = 0;
        const query = vm.runInNewContext(source + '\nqueryContainerStatus;', {
            document: {
                addEventListener() {},
                getElementById(id) {
                    return id === 'container-id'
                        ? { getAttribute: () => '999' }
                        : id === 'container-status'
                        ? indicator
                        : id === 'error-message'
                        ? message
                        : id === 'submit'
                        ? button
                        : id === 'status-explanation'
                        ? explanation
                        : undefined;
                },
            },
            onAsyncRequestStarting() {
                loading = true;
            },
            onAsyncRequestEnded() {
                loading = false;
                ended++;
            },
            console: { error: (...args) => logs.push(args) },
            async fetch(url) {
                requests++;
                loadingAtFetch = loading;
                assert.equal(url, '/container/status/999');
                return {
                    ok: status !== undefined,
                    json: async () => ({
                        status,
                        error_message: 'synthetic-private-marker',
                    }),
                };
            },
            setTimeout(fn, delay) {
                timers.push({ fn, delay });
            },
        });
        await query();
        assert.equal(requests, 1);
        assert.equal(ended, 1);
        assert.equal(loadingAtFetch, true);
        assert.equal(loading, false);
        assert.deepEqual(logs, []);
        assert.equal(indicator.innerText, label);
        assert.equal(message.textContent, expected);
        assert.equal(button.disabled, status !== 'FINISHED');
        assert.deepEqual(
            timers.map(({ delay }) => delay),
            status === 'IN_PROGRESS' ? [5000] : []
        );
        if (status === 'IN_PROGRESS') assert.equal(timers[0].fn, query);
        assert.deepEqual(explanation.children, []);
    }
});
