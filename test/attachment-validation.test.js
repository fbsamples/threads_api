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
            if (name === 'axios')
                return {
                    get: () => assert.fail('Unexpected API read.'),
                    post: () => assert.fail('Unexpected API write.'),
                    delete: () => assert.fail('Unexpected API deletion.'),
                    ...api,
                };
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
        base,
        cookie,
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

test('upload validates attachments and applies location tags and AI disclosure only to parent containers', async (t) => {
    const calls = [];
    const locationID = '9007199254740993123';
    const { request } = await startApp(t, {
        post: async (url) => {
            calls.push(new URL(url));
            return { status: 200, data: { id: String(calls.length + 100) } };
        },
    });
    const media = {
        attachmentType: ['Image'],
        attachmentUrl: ['https://example.invalid/image.jpg'],
    };
    const poll = { pollOptionA: 'A', pollOptionB: 'B' };
    const link = { linkAttachment: 'https://example.invalid/' };
    for (const [values, message] of [
        [
            { ...media, ...link, locationId: '0' },
            'Check the post options and attachments, then try again.',
        ],
        [
            { ...media, ...poll },
            'Check the post options and attachments, then try again.',
        ],
        [
            { ...media, autoPublishText: 'on' },
            'Check the post options and attachments, then try again.',
        ],
        [
            { ...poll, ...link },
            'Check the post options and attachments, then try again.',
        ],
        [{ pollOptionA: 'A' }, 'Enter poll options A and B.'],
        [
            { ...poll, pollOptionD: 'D' },
            'Enter poll option C before adding option D.',
        ],
        [
            { ...media, attachmentUrl: [' '] },
            'Check the post options and attachments, then try again.',
        ],
        [
            { attachmentType: 'Image', attachmentUrl: media.attachmentUrl },
            'Check the post options and attachments, then try again.',
        ],
    ]) {
        await checkError(
            await request('/upload', uploadForm(values)),
            400,
            message
        );
    }
    assert.equal(calls.length, 0);
    for (const values of [
        media,
        poll,
        { ...link, autoPublishText: 'on' },
        { ghostPostMedia: 'true' },
        { linkAttachment: '' },
    ]) {
        assert.equal(
            (await request('/upload', uploadForm(values))).status,
            200
        );
    }
    assert.equal(calls.length, 5);
    for (const target of calls)
        assert.equal(target.searchParams.has('is_made_with_ai'), false);
    assert.equal(calls[0].searchParams.has('location_id'), false);
    for (const index of [0, 1, 3, 4]) {
        assert.equal(calls[index].searchParams.has('link_attachment'), false);
    }
    assert.equal(
        calls[2].searchParams.get('link_attachment'),
        link.linkAttachment
    );
    assert.equal(calls[3].searchParams.get('is_ghost_post'), 'true');
    assert.equal(calls[0].searchParams.get('media_type'), 'IMAGE');
    assert.equal(
        calls[0].searchParams.get('image_url'),
        media.attachmentUrl[0]
    );
    assert.equal(
        JSON.parse(calls[1].searchParams.get('poll_attachment')).option_a,
        'A'
    );
    assert.equal(calls[2].searchParams.get('auto_publish_text'), 'true');
    const mediaSet = (count, mode) => ({
        attachmentType: Array.from({ length: count }, (_, index) =>
            mode === 'mixed' ? (index % 2 ? 'Video' : 'Image') : mode
        ),
        attachmentUrl: Array.from(
            { length: count },
            (_, index) => `https://example.invalid/media-${index}`
        ),
        attachmentAltText: Array.from(
            { length: count },
            (_, index) => `Media ${index}`
        ),
    });
    for (const [count, mode] of [
        [19, 'Image'],
        [20, 'Video'],
        [20, 'mixed'],
    ]) {
        const start = calls.length;
        const response = await request(
            '/upload',
            uploadForm({
                ...mediaSet(count, mode),
                ...(mode === 'mixed' && {
                    locationId: locationID,
                    isMadeWithAI: 'on',
                }),
            })
        );
        assert.equal(response.status, 200);
        await response.json();
        const batch = calls.slice(start);
        assert.equal(batch.length, count + 1);
        const fields = mediaSet(count, mode);
        for (const [index, child] of batch.slice(0, -1).entries()) {
            assert.equal(child.searchParams.get('is_carousel_item'), 'true');
            assert.equal(child.searchParams.has('is_made_with_ai'), false);
            assert.equal(child.searchParams.has('location_id'), false);
            assert.equal(
                child.searchParams.get('media_type'),
                fields.attachmentType[index].toUpperCase()
            );
            assert.equal(
                child.searchParams.get('alt_text'),
                fields.attachmentAltText[index]
            );
        }
        assert.equal(batch.at(-1).searchParams.get('media_type'), 'CAROUSEL');
        assert.equal(
            batch.at(-1).searchParams.get('is_made_with_ai'),
            mode === 'mixed' ? 'true' : null
        );
        assert.equal(
            batch.at(-1).searchParams.get('location_id'),
            mode === 'mixed' ? locationID : null
        );
        assert.equal(
            batch.at(-1).searchParams.get('children').split(',').length,
            count
        );
    }
    for (const mode of ['Image', 'Video', 'mixed']) {
        const start = calls.length;
        await checkError(
            await request('/upload', uploadForm(mediaSet(21, mode))),
            400,
            'Attach no more than 20 images or videos.'
        );
        assert.equal(
            calls.length,
            start,
            'No child or parent container request is made.'
        );
    }
    const taggedCalls = [];
    const statusReads = [];
    let failure;
    let statusReply;
    const { logs, request: taggedRequest } = await startApp(t, {
        get: async (url) => {
            statusReads.push(new URL(url));
            if (statusReply) return { data: statusReply };
            throw new Error('synthetic-status-marker');
        },
        post: async (url, body, config) => {
            const target = new URL(url);
            taggedCalls.push({ target, body, config });
            const videoChild =
                target.searchParams.has('is_carousel_item') &&
                target.searchParams.get('media_type') === 'VIDEO';
            if (
                failure === 'reject' ||
                (failure === 'child-reject' && videoChild)
            )
                throw new Error('synthetic-publishing-marker');
            if (failure === 'missing-id') return { status: 200, data: {} };
            if (failure === 'error-ack') {
                return {
                    status: 200,
                    data: {
                        id: '999',
                        error: { message: 'synthetic-publishing-marker' },
                    },
                };
            }
            const id = failure === 'child-bad-id' && videoChild ? '0' : '999';
            return { status: 200, data: { id } };
        },
    });
    const beforeGhost = [statusReads.length, taggedCalls.length];
    await checkError(
        await taggedRequest(
            '/upload',
            uploadForm({ locationId: locationID, ghostPostMedia: 'true' })
        ),
        400,
        'Ghost posts cannot include a location.'
    );
    assert.deepEqual([statusReads.length, taggedCalls.length], beforeGhost);
    for (const [values, mediaType] of [
        [{}, 'TEXT'],
        [media, 'IMAGE'],
        [
            {
                attachmentType: ['Video'],
                attachmentUrl: ['https://example.invalid/video.mp4'],
            },
            'VIDEO',
        ],
        [{ autoPublishText: 'on' }, 'TEXT'],
    ]) {
        const before = taggedCalls.length;
        const response = await taggedRequest(
            '/upload',
            uploadForm({ ...values, locationId: `  ${locationID}  ` })
        );
        assert.equal(response.status, 200);
        const autoPublish = values.autoPublishText === 'on';
        assert.deepEqual(
            await response.json(),
            autoPublish ? { redirectUrl: '/threads/999' } : { id: '999' }
        );
        assert.equal(taggedCalls.length, before + 1);
        const { target } = taggedCalls.at(-1);
        assert.equal(target.origin, 'https://graph.threads.com');
        assert.equal(target.pathname, '/456/threads');
        assert.equal(target.searchParams.get('location_id'), locationID);
        assert.equal(target.searchParams.get('media_type'), mediaType);
        assert.equal(
            target.searchParams.get('auto_publish_text'),
            autoPublish ? 'true' : null
        );
        if (mediaType !== 'TEXT') {
            assert.equal(
                target.searchParams.get(
                    mediaType === 'IMAGE' ? 'image_url' : 'video_url'
                ),
                values.attachmentUrl[0]
            );
        }
    }
    assert.equal(
        (await taggedRequest('/upload', uploadForm({ locationId: '  ' })))
            .status,
        200
    );
    assert.equal(
        taggedCalls.at(-1).target.searchParams.has('location_id'),
        false
    );
    const before = taggedCalls.length;
    for (const value of ['0', '../me', ['123', '456']]) {
        await checkError(
            await taggedRequest('/upload', uploadForm({ locationId: value })),
            400,
            'Enter a numeric location ID.'
        );
        assert.equal(taggedCalls.length, before);
    }

    const published = await taggedRequest(
        '/publish',
        uploadForm({ containerId: '999' })
    );
    assert.equal(published.status, 200);
    assert.deepEqual(await published.json(), { id: '999' });
    assert.equal(taggedCalls.length, before + 1);
    const { target: publishTarget, body, config } = taggedCalls.at(-1);
    assert.equal(Object.prototype.toString.call(body), '[object Object]');
    assert.deepEqual(Object.keys(body), []);
    assert.ok(config?.httpsAgent instanceof https.Agent);
    assertPublishingTransport(publishTarget, config);
    assert.equal(publishTarget.pathname, '/456/threads_publish');
    assert.equal(publishTarget.searchParams.get('creation_id'), '999');
    assert.equal(publishTarget.searchParams.has('location_id'), false);

    const unconfirmed =
        'Publishing was not confirmed. Check Threads before trying again.';
    for (const mode of ['child-reject', 'child-bad-id']) {
        failure = mode;
        const before = taggedCalls.length;
        await checkError(
            await taggedRequest(
                '/upload',
                uploadForm({ ...mediaSet(2, 'mixed'), locationId: locationID })
            ),
            502,
            'Unable to create the carousel. Try again.'
        );
        const children = taggedCalls.slice(before);
        assert.equal(children.length, 2);
        for (const { target } of children) {
            assert.equal(target.pathname, '/456/threads');
            assert.equal(target.searchParams.get('is_carousel_item'), 'true');
        }
        assert.equal(statusReads.length, 0);
    }
    for (const mode of ['reject', 'missing-id']) {
        failure = mode;
        const before = taggedCalls.length;
        await checkError(
            await taggedRequest(
                '/upload',
                uploadForm({ locationId: locationID, autoPublishText: 'on' })
            ),
            502,
            unconfirmed
        );
        assert.equal(taggedCalls.length, before + 1);
        const { target } = taggedCalls.at(-1);
        assert.equal(target.pathname, '/456/threads');
        assert.equal(target.searchParams.get('location_id'), locationID);
        assert.equal(target.searchParams.get('auto_publish_text'), 'true');
        assert.equal(statusReads.length, 0);
    }
    for (const mode of ['reject', 'missing-id', 'error-ack']) {
        failure = mode;
        const before = taggedCalls.length;
        await checkError(
            await taggedRequest('/publish', uploadForm({ containerId: '999' })),
            502,
            unconfirmed
        );
        assert.equal(taggedCalls.length, before + 1);
        const last = taggedCalls.at(-1);
        assert.equal(last.target.pathname, '/456/threads_publish');
        assert.equal(last.target.searchParams.get('creation_id'), '999');
        assert.deepEqual(Object.keys(last.body), []);
        assertPublishingTransport(last.target, last.config);
        assert.equal(statusReads.length, 0);
    }

    const beforeStatus = taggedCalls.length;
    const statusFailure =
        'Unable to check the post status. Refresh this page to try again.';
    await checkError(
        await taggedRequest('/container/status/999'),
        502,
        statusFailure
    );
    for (const status of ['FINISHED', 'ERROR']) {
        statusReply = {
            status,
            error_message: 'synthetic-status-marker',
            id: '999',
        };
        const response = await taggedRequest('/container/status/999');
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { status });
    }
    statusReply = { status: 'synthetic-status-marker' };
    await checkError(
        await taggedRequest('/container/status/999'),
        502,
        statusFailure
    );
    assert.equal(statusReads.length, 4);
    await checkError(
        await taggedRequest('/container/status/not-an-id'),
        400,
        'Enter a numeric container ID.'
    );
    assert.equal(taggedCalls.length, beforeStatus);
    assert.equal(statusReads.length, 4);
    for (const target of statusReads) {
        assert.equal(target.pathname, '/999');
        assert.equal(target.searchParams.get('fields'), 'status');
    }
    assert.deepEqual(logs, []);

    const disclosedCalls = [];
    let disclosureReads = 0;
    const { request: disclose } = await startApp(t, {
        get: async () => {
            disclosureReads++;
            assert.fail('Unexpected Graph read.');
        },
        post: async (url) => {
            disclosedCalls.push({ target: new URL(url) });
            return { status: 200, data: { id: '999' } };
        },
    });
    const invalidMessage =
        'Check the AI-Generated Content option and try again.';
    const repeated = uploadForm({ isMadeWithAI: 'on' });
    repeated.append('isMadeWithAI', 'on');
    for (const body of [
        repeated,
        uploadForm({ 'isMadeWithAI[value]': 'on' }),
        uploadForm({ isMadeWithAI: 'true' }),
    ]) {
        await checkError(await disclose('/upload', body), 400, invalidMessage);
    }
    await checkError(
        await disclose(
            '/upload',
            uploadForm({ ghostPostMedia: 'true', isMadeWithAI: 'on' })
        ),
        400,
        'Ghost posts cannot request an AI info label.'
    );
    assert.equal(disclosedCalls.length, 0);
    assert.equal(disclosureReads, 0);

    for (const [mediaType, attachments] of [
        ['TEXT', {}],
        ['IMAGE', media],
        ['VIDEO', mediaSet(1, 'Video')],
    ]) {
        const before = disclosedCalls.length;
        const response = await disclose(
            '/upload',
            uploadForm({ ...attachments, isMadeWithAI: 'on' })
        );
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { id: '999' });
        assert.equal(disclosedCalls.length, before + 1);
        const { target } = disclosedCalls.at(-1);
        assert.equal(target.pathname, '/456/threads');
        assert.equal(target.searchParams.get('media_type'), mediaType);
        assert.equal(target.searchParams.get('is_made_with_ai'), 'true');
    }
    const disclosedPublish = await disclose(
        '/publish',
        uploadForm({ containerId: '999' })
    );
    assert.equal(disclosedPublish.status, 200);
    assert.deepEqual(await disclosedPublish.json(), { id: '999' });
    assert.equal(disclosedCalls.length, 4);
    const { target: disclosedPublishTarget } = disclosedCalls.at(-1);
    assert.equal(disclosedPublishTarget.pathname, '/456/threads_publish');
    assert.equal(disclosedPublishTarget.searchParams.get('creation_id'), '999');
    assert.equal(
        disclosedPublishTarget.searchParams.has('is_made_with_ai'),
        false
    );

    const beforeAutoPublish = disclosedCalls.length;
    const autoPublished = await disclose(
        '/upload',
        uploadForm({ autoPublishText: 'on', isMadeWithAI: 'on' })
    );
    assert.equal(autoPublished.status, 200);
    assert.deepEqual(await autoPublished.json(), {
        redirectUrl: '/threads/999',
    });
    assert.equal(disclosedCalls.length, beforeAutoPublish + 1);
    const { target: autoPublishTarget } = disclosedCalls.at(-1);
    assert.equal(autoPublishTarget.pathname, '/456/threads');
    assert.equal(autoPublishTarget.searchParams.get('media_type'), 'TEXT');
    assert.equal(
        autoPublishTarget.searchParams.get('auto_publish_text'),
        'true'
    );
    assert.equal(autoPublishTarget.searchParams.get('is_made_with_ai'), 'true');

    const storyCalls = [];
    const storyOptions = [];
    let reads = 0;
    const stories = await startApp(t, {
        get() {
            reads++;
            throw new Error('Unexpected read.');
        },
        post: async (url, _body, options) => {
            storyCalls.push(new URL(url));
            storyOptions.push(options);
            return { status: 200, data: { id: '999' } };
        },
    });
    for (const values of [
        { instagramStoryMode: 'bad' },
        { instagramStoryMode: ['light', 'dark'] },
        { instagramStoryMode: 'light', ghostPostMedia: 'true' },
    ]) {
        await checkError(
            await stories.request('/upload', uploadForm(values)),
            400,
            values.ghostPostMedia
                ? 'Ghost posts cannot be shared to Instagram Stories.'
                : 'Choose Off, Light, or Dark for Instagram Stories.'
        );
        assert.equal(storyCalls.length, 0);
        assert.equal(reads, 0);
    }
    for (const mode of ['off', 'light', 'dark']) {
        for (const fields of [
            {},
            media,
            {
                attachmentType: ['Video'],
                attachmentUrl: ['https://example.invalid/video.mp4'],
            },
            mediaSet(2, 'mixed'),
        ]) {
            const start = storyCalls.length;
            const types = fields.attachmentType ?? [];
            const carousel = types.length > 1;
            const aiDisclosure = carousel && mode === 'dark';
            const response = await stories.request(
                '/upload',
                uploadForm({
                    ...fields,
                    instagramStoryMode: mode,
                    ...(aiDisclosure ? { isMadeWithAI: 'on' } : {}),
                })
            );
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), { id: '999' });
            const batch = storyCalls.slice(start);
            if (mode !== 'off') {
                batch.forEach((target, index) =>
                    assertPublishingTransport(
                        target,
                        storyOptions[start + index]
                    )
                );
            }
            const parent = batch.at(-1);
            assert.equal(
                parent.searchParams.get('is_made_with_ai'),
                aiDisclosure ? 'true' : null
            );
            assert.equal(batch.length, carousel ? types.length + 1 : 1);
            assert.equal(
                parent.searchParams.get('media_type'),
                carousel ? 'CAROUSEL' : types[0]?.toUpperCase() ?? 'TEXT'
            );
            if (carousel) {
                assert.equal(
                    parent.searchParams.get('children').split(',').length,
                    types.length
                );
            }

            assert.equal(
                parent.searchParams.get('crossreshare_to_ig'),
                mode === 'off' ? null : 'true'
            );
            assert.equal(
                parent.searchParams.get('crossreshare_to_ig_dark_mode'),
                mode === 'dark' ? 'true' : null
            );
            for (const [index, child] of batch.slice(0, -1).entries()) {
                assert.equal(child.searchParams.has('is_made_with_ai'), false);
                assert.equal(
                    child.searchParams.get('is_carousel_item'),
                    'true'
                );
                assert.equal(
                    child.searchParams.get('media_type'),
                    types[index].toUpperCase()
                );
                assert.equal(
                    child.searchParams.has('crossreshare_to_ig'),
                    false
                );
                assert.equal(
                    child.searchParams.has('crossreshare_to_ig_dark_mode'),
                    false
                );
            }
        }
    }
    assert.deepEqual(stories.logs, []);
    assert.equal(reads, 0);
});

function assertPublishingTransport(target, options) {
    assert.equal(target.origin, 'https://graph.threads.com');
    assert.equal(target.searchParams.get('access_token'), 'synthetic-token');
    assert.equal(options.httpsAgent.options.rejectUnauthorized, true);
    assert.equal(options.maxRedirects, 0);
    assert.equal(options.timeout, 30000);
}

test('publishing returns the Story outcome with no extra Graph request', async (t) => {
    const calls = [];
    let providerStatus;
    const { request, logs } = await startApp(t, {
        post(url, _body, options) {
            const target = new URL(url);
            assertPublishingTransport(target, options);
            calls.push(target);
            const publishing =
                target.pathname.endsWith('/threads_publish') ||
                target.searchParams.get('auto_publish_text') === 'true';
            return {
                status: 200,
                data: publishing
                    ? {
                          id: '888',
                          ...(providerStatus && {
                              crossreshare_to_ig_status: providerStatus,
                          }),
                      }
                    : { id: '999' },
            };
        },
    });
    const page = await request('/publish/999?story=1');
    assert.match(await page.text(), /name="story" value="1"/);
    const created = await request(
        '/upload',
        uploadForm({ instagramStoryMode: 'light' })
    );
    assert.deepEqual(await created.json(), { id: '999' });
    for (const [status, expected] of [
        ['SUCCESS', 'SUCCESS'],
        ['FAILED', 'FAILED'],
        [undefined, 'UNKNOWN'],
    ]) {
        providerStatus = status;
        const before = calls.length;
        const response = await request(
            '/publish',
            uploadForm(
                status === 'SUCCESS'
                    ? { containerId: '999' }
                    : { containerId: '999', story: '1' }
            )
        );
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
            id: '888',
            storyStatus: expected,
        });
        assert.equal(calls.length, before + 1);
        assert.equal(calls.at(-1).pathname, '/456/threads_publish');
        assert.equal(calls.at(-1).searchParams.get('creation_id'), '999');
        for (const key of [
            'crossreshare_to_ig',
            'crossreshare_to_ig_dark_mode',
            'story',
        ])
            assert.equal(calls.at(-1).searchParams.has(key), false);
    }
    providerStatus = 'SUCCESS';
    const before = calls.length;
    const auto = await request(
        '/upload',
        uploadForm({ instagramStoryMode: 'dark', autoPublishText: 'on' })
    );
    assert.equal(auto.status, 200);
    assert.deepEqual(await auto.json(), { id: '888', storyStatus: 'SUCCESS' });
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).pathname, '/456/threads');
    assert.equal(calls.at(-1).searchParams.get('auto_publish_text'), 'true');
    assert.equal(calls.at(-1).searchParams.get('crossreshare_to_ig'), 'true');
    assert.equal(
        calls.at(-1).searchParams.get('crossreshare_to_ig_dark_mode'),
        'true'
    );
    const authorization = await request('/login');
    const scopes = new URL(authorization.headers.get('location')).searchParams
        .get('scope')
        .split(',');
    assert.equal(
        scopes.filter((scope) => scope === 'threads_share_to_instagram').length,
        1
    );
    assert.deepEqual(logs, []);
});

test('browser rejects incompatible media attachments before submitting', () => {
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
    for (const fields of [
        {
            'attachmentType[]': 'Image',
            linkAttachment: 'https://example.invalid/',
        },
        { 'attachmentType[]': 'Video', pollOptionA: 'A', pollOptionB: 'B' },
    ]) {
        const form = new FormData();
        for (const [name, value] of Object.entries(fields))
            form.set(name, value);
        assert.equal(validate(form), false);
    }
    assert.deepEqual(warnings, [
        'Link attachments can only be used with text posts.',
        'Poll attachments can only be used with text posts.',
    ]);
});
