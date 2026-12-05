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
const exampleLocation = {
    id: '123',
    name: 'Example Location',
    address: 'Example Address',
    city: 'Example City',
    country: 'Example Country',
    latitude: 0,
    longitude: 0,
    postal_code: 'EXAMPLE',
};

async function startApp(t, get, signedIn = true, graphBase) {
    let source = fs.readFileSync(entry, 'utf8');
    if (graphBase) {
        const declaration = /const GRAPH_API_BASE_URL =[\s\S]*?;/g;
        assert.equal(Array.from(source.matchAll(declaration)).length, 1);
        source = source.replace(
            declaration,
            `const GRAPH_API_BASE_URL = ${JSON.stringify(graphBase)};`
        );
    }
    const app = vm.runInNewContext(
        source + '\napp;',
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

test('location search opens selected details and the prefilled publishing form', async (t) => {
    const calls = [];
    const longID = '9007199254740993123';
    const query = 'Café & /Menlo Park';
    let results = [
        {
            ...exampleLocation,
            id: longID,
            name: '<script>Search Location</script>',
        },
        { ...exampleLocation, id: 456 },
        { ...exampleLocation, id: Number.MAX_SAFE_INTEGER + 1 },
        { ...exampleLocation, id: '../me' },
    ];
    const request = await startApp(t, async (url, options) => {
        const target = new URL(url);
        calls.push(target);
        assert.ok(options.httpsAgent);
        assert.equal(options.maxRedirects, 0);
        assert.equal(target.origin, 'https://graph.threads.com');
        assert.equal(target.searchParams.get('access_token'), 'test-token');
        assert.equal(
            target.searchParams.get('fields'),
            'id,name,address,city,country,latitude,longitude,postal_code'
        );
        if (target.pathname === '/location_search') {
            assert.equal(target.searchParams.get('q'), query);
            return { data: { data: results } };
        }
        return {
            data: {
                ...exampleLocation,
                id: target.pathname.slice(1),
                name: '<script>Example Location</script>',
                postal_code: undefined,
                access_token: 'synthetic-response-token',
            },
        };
    });
    const response = await request('/locationSearch?locationId=%20%20123%20');
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].pathname, '/123');
    const html = await response.text();
    assert.match(html, /name="locationId" value="123"/);
    assert.match(html, /&lt;script&gt;Example Location&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>Example Location/);
    assert.match(html, /<td>Latitude<\/td><td>0<\/td>/);
    assert.match(html, /<td>Longitude<\/td><td>0<\/td>/);
    assert.match(html, /Example Address/);
    assert.match(html, /<td>Postal Code<\/td><td><\/td>/);
    assert.doesNotMatch(
        html,
        /test-token|synthetic-response-token|access_token|undefined/
    );

    const searched = await request(
        '/locationSearch?q=' + encodeURIComponent(`  ${query}  `)
    );
    assert.equal(searched.status, 200);
    const searchHTML = await searched.text();
    assert.match(searchHTML, /<th>Location ID<\/th>/);
    assert.match(searchHTML, new RegExp(`<tr><td>${longID}</td><td>`));
    assert.match(searchHTML, /&lt;script&gt;Search Location&lt;\/script&gt;/);
    const hrefs = Array.from(
        searchHTML.matchAll(/href="(?<href>[^"]+)"/g),
        (match) => match.groups.href.replaceAll('&amp;', '&')
    );
    const details = hrefs.filter((href) =>
        href.startsWith('/locationSearch?locationId=')
    );
    const publishing = hrefs.filter((href) =>
        href.startsWith('/upload?locationId=')
    );
    assert.deepEqual(
        details.map((href) =>
            new URL(href, 'http://example.invalid').searchParams.get(
                'locationId'
            )
        ),
        [longID, '456']
    );
    assert.deepEqual(
        publishing.map((href) =>
            new URL(href, 'http://example.invalid').searchParams.get(
                'locationId'
            )
        ),
        [longID, '456']
    );
    assert.equal(
        new URL(details[0], 'http://example.invalid').searchParams.get('q'),
        query
    );
    const selected = await request(details[0]);
    assert.equal(selected.status, 200);
    const selectedHTML = await selected.text();
    assert.match(
        selectedHTML,
        new RegExp(`name="locationId" value="${longID}"`)
    );
    assert.match(selectedHTML, /name="q" value="Café &amp; \/Menlo Park"/);
    assert.deepEqual(
        calls.map((url) => url.pathname),
        ['/123', '/location_search', `/${longID}`]
    );

    const upload = await request(publishing[0]);
    assert.equal(upload.status, 200);
    const uploadHTML = await upload.text();
    const form = uploadHTML.match(
        /<form[^>]*action="\/upload"[^>]*method="POST"[^>]*>(?<fields>[\s\S]*?)<\/form>/
    );
    assert.ok(form);
    const input = form.groups.fields.match(
        /<input[^>]*name="locationId"[^>]*>/
    );
    assert.ok(input);
    assert.match(input[0], new RegExp(`value="${longID}"`));
    assert.doesNotMatch(input[0], /\bdisabled\b/);
    assert.match(
        form.groups.fields,
        /href="\/locationSearch"[^>]*>Search Locations<\/a>/
    );
    assert.equal(calls.length, 3);
    results = [];
    const empty = await request(
        '/locationSearch?q=' + encodeURIComponent(query)
    );
    assert.equal(empty.status, 200);
    const emptyHTML = await empty.text();
    assert.match(emptyHTML, /No locations found/);
    assert.match(emptyHTML, /name="q" value="Café &amp; \/Menlo Park"/);
    assert.doesNotMatch(
        emptyHTML,
        /\/upload\?locationId=|\/locationSearch\?locationId=/
    );
    assert.match(emptyHTML, /<h1>Public Location Search<\/h1>/);
    const legacyQuery = `?locationId=${longID}&q=${encodeURIComponent(
        'Café & Park+Place'
    )}`;
    const callsBeforeRedirect = calls.length;
    const legacy = await request(`/locationDetails${legacyQuery}`);
    assert.equal(legacy.status, 302);
    assert.equal(
        legacy.headers.get('location'),
        `/locationSearch${legacyQuery}`
    );
    assert.equal(calls.length, callsBeforeRedirect);
    assert.doesNotMatch(emptyHTML, /Don’t tag private residences/);
    let foreignCalls = 0;
    const foreignRequest = await startApp(
        t,
        () => {
            foreignCalls++;
            throw new Error('Unexpected foreign request.');
        },
        true,
        'https://example.invalid/'
    );
    for (const route of [
        '/locationSearch?locationId=123',
        '/locationSearch?q=Menlo%20Park',
    ]) {
        const rejected = await foreignRequest(route);
        assert.equal(foreignCalls, 0);
        assert.equal(rejected.status, 502);
        const body = await rejected.text();
        assert.match(body, /Unable to load locations\. Try again\./);
        assert.match(
            body,
            route.includes('locationId=')
                ? /name="locationId" value="123"/
                : /name="q" value="Menlo Park"/
        );
        assert.doesNotMatch(
            body,
            /test-token|example\.invalid|Unexpected foreign request/
        );
    }
});

test('blank, invalid and signed-out inputs do not make API requests', async (t) => {
    let calls = 0;
    const get = () => {
        calls++;
        throw new Error('Unexpected API call');
    };
    const request = await startApp(t, get);
    for (const route of [
        '/locationSearch',
        '/locationSearch?locationId=%20',
        '/locationSearch?q=',
        '/locationSearch?q=%20',
    ]) {
        assert.equal((await request(route)).status, 200);
    }
    for (const value of [
        '0',
        '12\n3',
        '../me',
        'https://example.com',
        'not-a-number',
    ]) {
        assert.equal(
            (
                await request(
                    '/locationSearch?locationId=' + encodeURIComponent(value)
                )
            ).status,
            400
        );
    }
    for (const route of [
        '/locationSearch?locationId[]=123',
        '/locationSearch?locationId[toString]=123',
        '/locationSearch?q[]=park',
        '/locationSearch?q=park&q=place',
        '/locationSearch?q[toString]=park',
    ]) {
        assert.equal((await request(route)).status, 400);
    }
    assert.equal(calls, 0);
    const signedOut = await startApp(t, get, false);
    assert.equal(
        (await signedOut('/locationSearch?locationId=123')).status,
        302
    );
    assert.equal(
        (await signedOut('/locationSearch?q=Menlo%20Park')).status,
        302
    );
    assert.equal(calls, 0);
});

test('API errors and mismatched responses preserve the form without displaying location data', async (t) => {
    let lookupFailure;
    let searchResult = new Error(
        'synthetic-secret test-token https://example.invalid/private'
    );
    const request = await startApp(t, async (url) => {
        if (new URL(url).pathname === '/location_search') {
            if (searchResult instanceof Error) throw searchResult;
            return { data: searchResult };
        }
        if (lookupFailure) throw lookupFailure;
        return { data: { ...exampleLocation, id: '124' } };
    });
    for (const failure of [
        {
            response: {
                data: {
                    error: { message: '<script>Permission denied</script>' },
                },
            },
        },
        {
            response: {
                data: {
                    error: {
                        message:
                            'provider-secret https://example.invalid/provider',
                    },
                },
            },
        },
        new Error('client-secret https://example.invalid/client'),
        null, // Mismatched ID.
    ]) {
        lookupFailure = failure;
        const response = await request(
            '/locationSearch?locationId=123&q=Menlo%20Park'
        );
        assert.equal(response.status, 502);
        const body = await response.text();
        assert.match(body, /Unable to load locations\. Try again\./);
        assert.match(body, /name="locationId" value="123"/);
        assert.match(body, /name="q" value="Menlo Park"/);
        assert.doesNotMatch(
            body,
            /Permission denied|provider-secret|client-secret|test-token|example\.invalid|Use In Post|\/upload\?locationId=|Example Address/
        );
    }
    for (const failure of [
        searchResult,
        { error: { message: 'synthetic-secret' }, data: [] },
        { data: {} },
        { data: [{ id: '../me' }] },
    ]) {
        searchResult = failure;
        const response = await request('/locationSearch?q=Menlo%20Park');
        assert.equal(response.status, 502);
        const body = await response.text();
        assert.match(body, /Unable to load locations\. Try again\./);
        assert.match(body, /name="q" value="Menlo Park"/);
        assert.doesNotMatch(
            body,
            /synthetic-secret|test-token|example\.invalid\/private|No locations found|Use In Post|Example Address/
        );
    }
});

test('location lookup rate limit stops API work and also bounds signed-out requests', async (t) => {
    let calls = 0;
    const request = await startApp(t, async (url) => {
        calls++;
        return {
            data:
                new URL(url).pathname === '/location_search'
                    ? { data: [exampleLocation] }
                    : exampleLocation,
        };
    });
    for (let i = 0; i < 60; i++) {
        const response = await request(
            i === 0
                ? '/locationSearch?q=Menlo%20Park'
                : '/locationSearch?locationId=123'
        );
        assert.equal(response.status, 200);
        await response.text();
    }
    const blocked = await request('/locationSearch?q=Menlo%20Park');
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    const blockedHTML = await blocked.text();
    assert.match(blockedHTML, /Too many location requests/);
    assert.match(blockedHTML, /name="q" value="Menlo Park"/);
    assert.equal(calls, 60);
    let signedOutCalls = 0;
    const signedOut = await startApp(
        t,
        () => {
            signedOutCalls++;
            throw new Error('Unexpected API call');
        },
        false
    );
    for (let i = 0; i < 60; i++) {
        const response = await signedOut('/locationSearch');
        assert.equal(response.status, 302);
        await response.text();
    }
    assert.equal((await signedOut('/locationSearch')).status, 429);
    assert.equal(signedOutCalls, 0);
});
