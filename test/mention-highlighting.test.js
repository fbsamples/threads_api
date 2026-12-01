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
const pug = require('pug');

const entryPath = path.join(__dirname, '../src/index.js');
const appRequire = createRequire(entryPath);

function createApp(
    get = () => assert.fail('Unexpected API read.'),
    signedIn = true
) {
    return vm.runInNewContext(
        fs.readFileSync(entryPath, 'utf8') + '\n({ app, splitMentionText });',
        {
            __dirname: path.dirname(entryPath),
            process: {
                env: {
                    SESSION_SECRET: 'synthetic-mention-secret',
                    ...(signedIn && {
                        INITIAL_ACCESS_TOKEN: 'synthetic-mention-token',
                        INITIAL_USER_ID: '456',
                    }),
                },
            },
            console: { log() {}, error() {}, warn() {} },
            require(name) {
                if (name === 'axios')
                    return {
                        get,
                        post: () => assert.fail('Unexpected API write.'),
                        delete: () => assert.fail('Unexpected API deletion.'),
                    };
                if (name === 'dotenv') return { config() {} };
                if (name === 'fs') return { readFileSync: () => '' };
                if (name === 'https')
                    return { ...https, createServer: () => ({ listen() {} }) };
                return appRequire(name);
            },
        },
        { filename: entryPath, timeout: 3000 }
    );
}

async function startApp(t, get, signedIn = true) {
    const runtime = createApp(get, signedIn);
    const server = http.createServer(runtime.app);
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const baseURL = `http://127.0.0.1:${server.address().port}`;
    let cookie;
    return async (route) => {
        const url = new URL(route, baseURL);
        assert.equal(url.origin, baseURL);
        const response = await fetch(url, {
            redirect: 'manual',
            signal: AbortSignal.timeout(5000),
            headers: cookie ? { cookie } : {},
        });
        cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
        return response;
    };
}

test('standalone mention chunks preserve text and avoid partial handles, emails, and URLs', () => {
    const { splitMentionText } = createApp();
    const example = 'Thanks @meta, (@threads)!\n  Try @sample.name_2.';
    const chunks = splitMentionText(example);
    assert.equal(chunks.map((chunk) => chunk.text).join(''), example);
    assert.deepEqual(
        Array.from(
            chunks.filter((chunk) => chunk.profileURL),
            (chunk) => ({ ...chunk })
        ),
        [
            { text: '@meta', profileURL: 'https://www.threads.com/@meta' },
            {
                text: '@threads',
                profileURL: 'https://www.threads.com/@threads',
            },
            {
                text: '@sample.name_2',
                profileURL: 'https://www.threads.com/@sample.name_2',
            },
        ]
    );
    for (const text of ['@meta', '(@meta', '@meta!', '(@meta)!']) {
        const result = splitMentionText(text);
        assert.equal(result.map((chunk) => chunk.text).join(''), text);
        assert.deepEqual(
            Array.from(
                result.filter((chunk) => chunk.profileURL),
                (chunk) => ({ ...chunk })
            ),
            [{ text: '@meta', profileURL: 'https://www.threads.com/@meta' }]
        );
    }
    for (const text of [
        'mail@example.com https://www.threads.com/@meta /@threads',
        'www.example.com/@meta https://example.com/?author=@threads',
        '@invalid-handle @invalid..handle @partialé @invalid/handle @invalid#tail',
        '@invalid.. @invalid@example.com @@invalid',
        'Ordinary text without mention tokens.',
    ]) {
        const plain = splitMentionText(text);
        assert.equal(plain.map((chunk) => chunk.text).join(''), text);
        assert.equal(
            plain.some((chunk) => chunk.profileURL),
            false
        );
    }
});

test('mention rendering uses escaped text and fixed bold profile links with safe non-string fallbacks', () => {
    const { splitMentionText } = createApp();
    const render = (text) =>
        pug.renderFile(path.join(__dirname, '../views/mentions.pug'), {
            title: 'Mentions',
            threads: [{ id: '123', username: 'different-author', text }],
            paging: {},
            splitMentionText,
            getPostTimestampISO: () => undefined,
            formatPostTimestamp: () => '',
        });
    const text =
        '<script>alert("x")</script>\n@meta, "@threads" <b>ordinary</b>';
    const html = render(text);
    assert.match(html, /white-space: pre-wrap/);
    assert.ok(
        html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;\n')
    );
    assert.ok(html.includes('&lt;b&gt;ordinary&lt;/b&gt;'));
    assert.ok(
        html.includes(
            '<a href="https://www.threads.com/@meta" target="_blank" rel="noopener noreferrer"><strong>@meta</strong></a>, '
        )
    );
    assert.ok(html.includes('<strong>@threads</strong>'));
    assert.doesNotMatch(
        html,
        /<script>alert|<b>ordinary|threads\.com\/@different-author/
    );
    for (const value of [
        '',
        null,
        undefined,
        0,
        false,
        ['plain'],
        { note: '<unsafe>' },
    ]) {
        const rendered = render(value);
        const cell = rendered.match(
            /<td class="thread-text"[^>]*>(?<cell>[\s\S]*?)<\/td>/
        ).groups.cell;
        const previousEscaping = pug.render('td=value', { value });
        assert.equal(cell, previousEscaping.slice(4, -5));
    }
});

test('the mentions route keeps requests, raw text, authentication, and paging unchanged', async (t) => {
    const rows = [
        {
            id: '123',
            username: 'other-author',
            text: 'Hello @meta!\n  From @threads.',
            media_type: 'TEXT_POST',
        },
    ];
    const original = JSON.stringify(rows);
    const reads = [];
    const request = await startApp(t, async (url, config) => {
        const api = new URL(url);
        reads.push(api);
        assert.equal(api.pathname, '/456/mentions');
        assert.equal(
            api.searchParams.get('fields'),
            'username,text,media_type,media_url,permalink,timestamp'
        );
        assert.equal(
            api.searchParams.get('access_token'),
            'synthetic-mention-token'
        );
        assert.ok(config.httpsAgent);
        return {
            data: {
                data: rows,
                paging: {
                    next: 'https://graph.threads.com/456/mentions?after=next%2B&limit=2&access_token=upstream-synthetic-token',
                    previous:
                        'https://graph.threads.com/456/mentions?before=back%2B&limit=2&access_token=upstream-synthetic-token',
                },
            },
        };
    });
    const response = await request('/mentions?before=old&limit=2');
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes('<strong>@meta</strong>'));
    assert.equal(reads.length, 1);
    assert.equal(reads[0].searchParams.get('before'), 'old');
    assert.equal(reads[0].searchParams.get('limit'), '2');
    assert.doesNotMatch(
        html,
        /upstream-synthetic-token|synthetic-mention-token/
    );
    const next = new URL(
        html
            .match(/href="(?<href>[^"]+)">Next<\/a>/)
            .groups.href.replaceAll('&amp;', '&')
    );
    assert.equal(next.pathname, '/mentions');
    assert.equal(next.searchParams.get('after'), 'next+');
    assert.equal(next.searchParams.has('before'), false);
    assert.equal(next.searchParams.has('access_token'), false);
    const nextPage = await request(next);
    assert.equal(nextPage.status, 200);
    await nextPage.text();
    assert.equal(reads.length, 2);
    assert.equal(reads[1].searchParams.get('after'), 'next+');
    assert.equal(reads[1].searchParams.has('before'), false);
    assert.equal(JSON.stringify(rows), original);
    const signedOut = await startApp(
        t,
        () => assert.fail('Signed-out API read.'),
        false
    );
    const rejected = await signedOut('/mentions?limit=2');
    assert.equal(rejected.status, 302);
    assert.equal(
        rejected.headers.get('location'),
        '/?return_url=%2Fmentions%3Flimit%3D2'
    );
    await rejected.text();
});
