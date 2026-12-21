// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// A mock Epson web control on 127.0.0.1. It checks HTTP Digest exactly (per realm and account), checks the Referer,
// and runs the power state machine on the fake clock:
//   standby (04) --key--> warming (02) --warmMs--> on (01) --key--> prompt --key within promptMs--> cooling (03)
//   --coolMs--> standby (04). Keys during warming and cooling are ignored, as the source notes describe. A state
//   change shows in "PWR?" only lagMs after the key, to stand for a projector that takes a moment to react. The
//   prompt and its length are assumptions: they were not measured on a projector.
// The explicit commands "PWR ON" / "PWR OFF" (json_query) follow one of five models (option "commands"):
//   'err' (default: answers ERR, like a model without the command), 'supported', 'ignored' (answers as if accepted
//   but does nothing), 'off-only' (PWR OFF works, PWR ON answers ERR), 'not-found' (HTTP 404).
// A supported command answers ERR while warming up or cooling down (ESC/VP21) and does nothing if already there.
// Faults on demand: offline, slow answers, garbage answers, answers cut off part-way (cutNext), answers that never
// stop (floodNext), unknown codes, lost keys, ignored keys, a slow power key page (slowKeyNext), and a command or
// key that is carried out but never answered (loseAnswerNext). Option qop: false leaves "qop" out of the challenge;
// rotateRealm names a new realm in every challenge.
// Nonces: expireNonces() makes the projector answer "stale=TRUE"; forgetNonces() (a projector restart) and the
// option nonceLifetimeMs with staleOnExpiry: false make it answer a plain 401, as some embedded servers do.
// The mock keeps its time on the clock's monotonic timeline (clock.mono()): the projector's own clock is not the computer's.
const http = require('node:http');
const crypto = require('node:crypto');

const md5 = (text) => crypto.createHash('md5').update(text).digest('hex');
const parseAuth = (header) => {
    const out = {};
    const re = /(\w+)=(?:"([^"]*)"|([^\s,]+))/g;
    let m;
    while ((m = re.exec(header.replace(/^Digest\s+/i, '')))) { out[m[1]] = m[2] !== undefined ? m[2] : m[3]; }
    return out;
};

const STANDBY = ['04', '00', '09'];   // 09: A/V standby (A/V Output "Always On"); behaves as standby

function createMockProjector(clock, options = {}) {
    const o = {
        code: '04',
        statusRealm: 'Web Control',
        keyRealm: 'Web Control',
        accounts: {},              // realm -> { user: password }
        warmMs: 30000,
        coolMs: 20000,
        promptMs: 5000,
        lagMs: 300,
        singlePressOff: false,     // some projectors turn off on one press (no prompt)
        keyReferer: '/cgi-bin/webconf',
        commands: 'err',
        standbyCode: '04',         // the code shown in standby after a cool-down ('09': A/V standby)
        nonceLifetimeMs: 0,        // 0: a nonce never expires by age
        staleOnExpiry: true,       // false: an expired nonce gets a plain 401 (no "stale=TRUE")
        qop: true,                 // false: the challenge names no qop (the 1997 form of Digest)
        rotateRealm: false,        // true: every challenge names a realm never used before
        ...options,
    };
    const m = {
        code: o.code,
        promptUntil: 0,
        events: [],                // { type: 'read' | 'key' | '401' | '403', at, code, page }
        held: 0,
        open: 0,
        maxOpen: 0,
        slowNext: [],              // fake-clock delays for the next answers, one per request
        slowKeyNext: [],           // the same, for requests to the power key page only
        loseAnswerNext: 0,         // the next n commands or key presses are carried out, but the answer never comes
        realms: 0,
        garbage: false,
        dropKeys: 0,               // the next n keys answer 200 but do nothing (a lost press)
        ignoreKeys: false,
        cutNext: 0,                // the next n answers stop part-way and the connection closes
        floodNext: 0,              // the next n answers are 200 kB of filler
        afterKey: null,            // called after each key press (tests use it to slow the next answer)
        commands: o.commands,      // the command model; tests may change it mid-run
        nonces: new Map(),         // nonce -> { state: 'valid' | 'expired', at }
        port: 0,
    };
    const later = (ms, fn) => clock.setTimeout(fn, ms);
    const keys = () => m.events.filter((e) => e.type === 'key');

    const challenge = (realm, stale) => {
        const nonce = crypto.randomBytes(12).toString('hex');
        m.nonces.set(nonce, { state: 'valid', at: clock.mono() });
        return `Digest realm="${realm}", charset="UTF-8", nonce="${nonce}"${o.qop ? ', qop="auth"' : ''}${stale ? ', stale=TRUE' : ''}`;
    };
    const verdict = (req, realm) => {
        if (!req.headers.authorization) { return 'none'; }
        const a = parseAuth(req.headers.authorization);
        const nonce = m.nonces.get(a.nonce);
        if (nonce && nonce.state === 'expired') { return 'stale'; }
        if (nonce && o.nonceLifetimeMs && clock.mono() - nonce.at > o.nonceLifetimeMs) { return o.staleOnExpiry ? 'stale' : 'bad'; }
        const password = (o.accounts[realm] || {})[a.username];
        if (!nonce || password === undefined || a.realm !== realm || a.uri !== req.url || a.qop !== 'auth' || !a.nc || !a.cnonce) { return 'bad'; }
        const expect = md5(`${md5(`${a.username}:${realm}:${password}`)}:${a.nonce}:${a.nc}:${a.cnonce}:auth:${md5(`GET:${req.url}`)}`);
        return expect === a.response ? 'good' : 'bad';
    };

    const pressKey = () => {
        m.events.push({ type: 'key', at: clock.mono(), code: m.code, prompt: clock.mono() < m.promptUntil });
        if (m.afterKey) { m.afterKey(); }
        if (m.ignoreKeys) { return; }
        if (m.dropKeys > 0) { m.dropKeys -= 1; return; }
        if (STANDBY.includes(m.code)) {
            turnOn();
        } else if (m.code === '01') {
            if (o.singlePressOff || clock.mono() < m.promptUntil) {
                m.promptUntil = 0;
                turnOff();
            } else {
                m.promptUntil = clock.mono() + o.promptMs;
            }
        }
    };

    const turnOff = () => later(o.lagMs, () => { m.code = '03'; later(o.coolMs, () => { m.code = o.standbyCode; }); });
    const turnOn = () => later(o.lagMs, () => { m.code = '02'; later(o.warmMs, () => { m.code = '01'; }); });

    // Returns the JSON reply for an explicit command, or null for a 404.
    const runCommand = (command) => {
        m.events.push({ type: 'command', at: clock.mono(), command, code: m.code });
        const model = m.commands;
        if (model === 'not-found') { return null; }
        if (model === 'ignored') { return { reply: '' }; }
        const works = model === 'supported' || (model === 'off-only' && command === 'PWR OFF');
        if (!works) { return { reply: 'ERR' }; }
        if (m.code === '02' || m.code === '03') { return { reply: 'ERR' }; }
        if (command === 'PWR OFF' && m.code === '01') { m.promptUntil = 0; turnOff(); }
        if (command === 'PWR ON' && STANDBY.includes(m.code)) { turnOn(); }
        return { reply: '' };
    };

    const pageOf = (req) => {
        const { pathname } = new URL(req.url, 'http://x');
        return pathname === '/cgi-bin/json_query' ? 'status' : pathname === '/cgi-bin/directsend' ? 'key' : null;
    };
    const isAction = (req) => pageOf(req) === 'key' || /jsoncallback=PWR%20O/.test(req.url);

    const answer = (req, res) => {
        const url = new URL(req.url, 'http://x');
        const page = pageOf(req);
        const realm = `${page === 'key' ? o.keyRealm : o.statusRealm}${o.rotateRealm ? ` ${m.realms += 1}` : ''}`;
        const v = verdict(req, realm);
        if (v !== 'good') {
            m.events.push({ type: '401', at: clock.mono(), page });
            res.writeHead(401, { 'WWW-Authenticate': challenge(realm, v === 'stale') });
            res.end('Unauthorized');
            return;
        }
        const wantReferer = `http://${req.headers.host.split(':')[0]}${page === 'key' ? o.keyReferer : '/cgi-bin/webconf'}`;
        if (req.headers.referer !== wantReferer) {
            m.events.push({ type: '403', at: clock.mono(), page });
            res.writeHead(403);
            res.end('Forbidden');
            return;
        }
        const command = page === 'status' ? url.searchParams.get('jsoncallback') : null;
        if (command === 'PWR OFF' || command === 'PWR ON') {
            const reply = runCommand(command);
            res.writeHead(reply ? 200 : 404, { 'Content-Type': 'application/json' });
            res.end(reply ? JSON.stringify({ projector: { feature: reply } }) : '');
        } else if (page === 'status' && url.search === '?jsoncallback=PWR?') {
            m.events.push({ type: 'read', at: clock.mono(), code: m.code });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(m.garbage ? '<html>Internal error' : JSON.stringify({ projector: { feature: { reply: m.code } } }));
        } else if (page === 'key' && url.searchParams.get('KEY') === '3B') {
            pressKey();
            res.writeHead(200);
            res.end('');
        } else {
            res.writeHead(404);
            res.end('');
        }
    };

    const server = http.createServer((req, res) => {
        m.open += 1;
        m.maxOpen = Math.max(m.maxOpen, m.open);
        res.on('close', () => { m.open -= 1; });
        if (m.cutNext > 0) {
            m.cutNext -= 1;
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '200' });
            res.write('{"projector":{"feature":');
            setImmediate(() => req.socket.destroy());
            return;
        }
        if (m.floodNext > 0) {
            m.floodNext -= 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('x'.repeat(200000));
            return;
        }
        // Held until the plugin gives up and closes the connection; with "act", carried out first.
        const hold = (act) => {
            let holding = true;
            m.held += 1;
            res.on('close', () => { if (holding) { holding = false; m.held -= 1; } });
            if (act) { answer(req, { writeHead() {}, end() {} }); }
        };
        if (m.loseAnswerNext > 0 && isAction(req) && req.headers.authorization) {
            m.loseAnswerNext -= 1;
            hold(true);
            return;
        }
        const delay = (pageOf(req) === 'key' && m.slowKeyNext.shift()) || m.slowNext.shift();
        if (!delay) { answer(req, res); return; }
        // Held until the fake clock reaches the delay, or until the plugin gives up and closes the connection.
        let holding = true;
        const release = () => { if (holding) { holding = false; m.held -= 1; return true; } return false; };
        m.held += 1;
        res.on('close', release);
        later(delay, () => { if (release()) { answer(req, res); } });
    });

    m.keys = keys;
    m.listen = (port = 0) => new Promise((resolve) => server.listen(port, '127.0.0.1', () => { m.port = server.address().port; resolve(m); }));
    m.close = () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
    m.expireNonces = () => { for (const nonce of m.nonces.values()) { nonce.state = 'expired'; } };
    m.forgetNonces = () => { m.nonces.clear(); };
    m.setCode = (code) => { m.code = code; };
    return m;
}

module.exports = { createMockProjector };
