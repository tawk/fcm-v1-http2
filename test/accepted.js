'use strict';

const assert = require('assert').strict;
const EventEmitter = require('events');
const http2 = require('http2');
const { google } = require('googleapis');
const Client = require('../index');

// Only the HTTP/2 peer and OAuth token exchange are simulated.
async function run() {
    const originalConnect = http2.connect;
    const originalAuthorize = google.auth.JWT.prototype.authorize;
    const originalTimeout = global.setTimeout;
    const client = new Client({ serviceAccount: { project_id: 'demo' } });
    const replies = new Map();
    const observed = [];
    const observe = (token, name) => observed.push([token, name]);
    const name = 'projects/demo/messages/0:123%ab-c.1_~+';
    const accepted = { status: 200, body: { name } };
    const unregistered = { code: 404, details: [{ errorCode: 'UNREGISTERED' }] };

    google.auth.JWT.prototype.authorize = cb => cb(null, { access_token: 'fixture' });
    global.setTimeout = (cb, delay) => delay === 10000 ? setImmediate(cb) : originalTimeout(cb, delay);
    http2.connect = () => {
        const session = new EventEmitter();
        session.close = () => {};
        session.request = () => {
            const request = new EventEmitter();
            let token;
            request.setEncoding = () => {};
            request.write = data => { token = JSON.parse(data).message.token; };
            request.end = () => setImmediate(() => {
                const reply = replies.get(token).shift();
                assert.ok(reply, 'unexpected extra request for ' + token);
                if (reply.reset) {
                    session.destroyed = reply.reconnect;
                    request.emit('error', new Error('fixture reset'));
                    return;
                }
                if (reply.status) request.emit('response', { ':status': reply.status });
                request.aborted = reply.aborted;
                request.rstCode = reply.rstCode;
                request.emit('data', reply.raw || JSON.stringify(reply.body));
                request.emit('end');
            });
            return request;
        };
        return session;
    };
    try {
        replies.set('a', [{ reset: true }, accepted]);
        replies.set('b', [{ status: 200, body: { name: 'projects/demo/messages/b' } }]);
        replies.set('gone', [{ status: 200, body: { name, error: unregistered } }]);
        assert.deepEqual(await client.sendMulticast({}, ['a', 'b', 'gone'], observe), [['gone']]);
        assert.deepEqual(observed.splice(0), [['b', 'projects/demo/messages/b'], ['a', name]]);

        replies.set('a', [{ reset: true, reconnect: true }, accepted]);
        assert.deepEqual(await client.sendMulticast({}, ['a'], observe), []);
        assert.deepEqual(observed.splice(0), [['a', name]]);

        // Even when the library's legacy promise resolves, evidence requires a successful peer response.
        for (const reply of [
            { body: { name } }, { status: 500, body: { name } }, { status: 200, body: {} },
            { status: 200, body: { name, statusCode: 400 } }, { ...accepted, aborted: true },
            { ...accepted, rstCode: 2 }, ...['projects/other/messages/1', 'projects/demo/messages/',
                'projects/demo/messages/has space', 'projects/demo/messages/too/many',
                'projects/demo/messages/' + 'a'.repeat(512)].map(value => ({ status: 200, body: { name: value } }))
        ]) {
            replies.set('a', [reply]);
            assert.deepEqual(await client.sendMulticast({}, ['a'], observe), []);
        }
        replies.set('a', Array(4).fill({ status: 200, raw: 'truncated json' }));
        await assert.rejects(client.sendMulticast({}, ['a'], observe), SyntaxError);
        const error = { code: 403, status: 'PERMISSION_DENIED' };
        replies.set('a', [{ status: 403, body: { name, error } }]);
        await assert.rejects(client.sendMulticast({}, ['a'], observe), e => e.code === 403);
        assert.deepEqual(observed, []);

        for (const observer of [undefined, () => { throw Error('observer failed'); },
            () => Promise.reject(Error('observer failed'))]) {
            replies.set('a', [accepted]);
            assert.deepEqual(await client.sendMulticast({}, ['a'], observer), []);
        }
        console.log('Verified FCM success, token correlation, retries, exclusions and observer isolation.');
    } finally {
        http2.connect = originalConnect;
        google.auth.JWT.prototype.authorize = originalAuthorize;
        global.setTimeout = originalTimeout;
    }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
