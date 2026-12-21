// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// Tests for the Epson projector plugin. A mock projector (test/mock-projector.js: real Digest, two realms, the power
// state machine with its "power off?" prompt) runs on 127.0.0.1; a fake clock (test/fake-clock.js) drives every
// timer, so warm-ups and back-offs take milliseconds. Nothing here touches a real device, Homebridge or the network
// beyond 127.0.0.1. The passwords below are throwaway test values that exist only in this file.
// After every test, a safety check runs on the mock's record: every key press must follow a status read no older
// than 5 s that showed "on" or "standby" (never warming up, cooling down or unknown).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EpsonProjectorPlatform, readSettings, PLUGIN_NAME } = require('../index.js');
const { TIMING } = require('../lib/controller');
const { HueGuard } = require('../lib/hue-guard');
const { DigestSessions, parseChallenge, supports } = require('../lib/digest');
const { plain } = require('../lib/text');
const { parsePowerReply, parseCommandReply } = require('../lib/projector');
const { createFakeClock } = require('./fake-clock');
const { createMockProjector } = require('./mock-projector');
const { fakeApi, COMM_FAILURE } = require('./fake-homebridge');
const { selfSigned } = require('./self-signed');

const WEB_PW = 'Wc-test-7Q';
const REMOTE_PW = 'Rm-test-4K';
const HUE_KEY = 'hue-test-key-0000';
const started = Date.now();
// A connection without TLS for the Hue stand-ins that are only about answers; it reports a made-up fingerprint.
const plainConnect = (host, port) => {
    const socket = net.connect({ host, port });
    const ready = new Promise((resolve, reject) => { socket.once('connect', () => resolve('a'.repeat(64))); socket.once('error', reject); });
    return { socket, ready };
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epson-test-'));
const storageRoot = path.join(tmp, 'homebridge');
const secretsDir = path.join(tmp, 'config');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));   // also after a crash or a failed run
fs.mkdirSync(storageRoot, { mode: 0o700 });
fs.mkdirSync(secretsDir, { mode: 0o700 });
const secretFile = (name, value, mode = 0o600) => {
    const file = path.join(secretsDir, name);
    fs.writeFileSync(file, value);
    fs.chmodSync(file, mode);
    return file;
};
const webFile = secretFile('web-control-password', `${WEB_PW}\n`);
const remoteFile = secretFile('remote-password', `${REMOTE_PW}\n`);
const hueKeyFile = secretFile('hue-key', HUE_KEY);
const ACCOUNTS = { 'Web Control': { EPSONWEB: WEB_PW } };
const allLogs = [];

// ---- test rig -----------------------------------------------------------------------------------------------------
const lightsAre = (on1, on2) => [
    { id: 'L1', id_v1: '/lights/1', metadata: { name: 'Light A' }, on: { on: on1 } },
    { id: 'L2', id_v1: '/lights/2', metadata: { name: 'Light B' }, on: { on: on2 } },
    { id: 'L3', id_v1: '/lights/3', metadata: { name: 'Light C' }, on: { on: true } },
];
const GUARD = { hueHost: '127.0.0.1', hueKeyFile, lights: ['Light A', 'Light B'], delaySeconds: 4 };
// The mock projector asks "power off?" and wants a second press, and most key tests are about that sequence, so
// the rig turns on the two opt-in settings. The plugin's own defaults (one press; no key for Off once the command
// has worked) have their own tests, which pass these as false.
const RIG_DEFAULTS = { keyOffConfirm: true, offKeyFallback: true };
const rigs = [];

// shared: an earlier rig whose clock, mock projector and Homebridge storage this one reuses (a restart).
async function rig({ code = '04', mock = {}, config = {}, hue, shared, offline = false, boot = true } = {}) {
    const clock = shared ? shared.clock : createFakeClock();
    const projector = shared ? shared.projector : createMockProjector(clock, { code, accounts: ACCOUNTS, ...mock });
    if (!shared) { await projector.listen(); }
    if (offline) { await projector.close(); }
    const storageDir = shared ? shared.storageDir : fs.mkdtempSync(path.join(storageRoot, 'hb-'));
    const api = fakeApi(storageDir);
    const logs = [];
    const log = {
        info: (m) => { logs.push(m); allLogs.push(m); },
        warn: (m) => { logs.push(`warn ${m}`); allLogs.push(m); },
        error: (m) => { logs.push(`error ${m}`); allLogs.push(m); },
        debug: (m) => { allLogs.push(m); },
    };
    const hueRequest = hue && (async () => {
        hue.calls = (hue.calls || 0) + 1;
        if (hue.hang) { return new Promise(() => {}); }   // a bridge that never answers and never fails
        if (hue.slowMs) { await new Promise((resolve) => clock.setTimeout(resolve, hue.slowMs)); }
        if (hue.down) { throw new Error('bridge did not answer in 5 s'); }
        return JSON.parse(JSON.stringify(hue.lights));
    });
    const platform = new EpsonProjectorPlatform(log, { platform: 'EpsonProjectorWebControl', name: 'Epson Projector', host: '127.0.0.1', port: projector.port, passwordFile: webFile, ...RIG_DEFAULTS, ...config }, api, { clock, hueRequest });
    clock.isIdle = () => !platform.client || platform.client.inFlight === projector.held;
    const { Characteristic } = api.hap;
    const t = {
        clock, projector, api, platform, logs, storageDir,
        async boot() { api.events.didFinishLaunching(); await clock.advance(0); },
        advance: (seconds) => clock.advance(seconds * 1000),
        home() { try { return platform.getActive(); } catch (e) { assert.equal(e.hapStatus, COMM_FAILURE); return 'no response'; } },
        set: (value) => platform.tv.chars.get(Characteristic.Active).set(value),
        lastUpdate() { const u = platform.tv.updates.filter(([k]) => k === Characteristic.Active); return u.length ? u[u.length - 1][1] : undefined; },
        keys: () => projector.keys().length,
        reads: () => projector.events.filter((e) => e.type === 'read').length,
        has: (text) => logs.some((l) => l.includes(text)),
        count: (text) => logs.filter((l) => l.includes(text)).length,
        stop() { if (platform.controller) { platform.controller.stop(); } },
    };
    rigs.push(t);
    if (boot) { await t.boot(); }
    return t;
}

const rejectsWithCommFailure = (promise) => assert.rejects(promise, (e) => e.hapStatus === COMM_FAILURE);

// Every key press must follow a fresh read that showed on or standby; every PWR OFF a fresh read showing on, and
// every PWR ON a fresh read showing standby.
const allowedBefore = { key: ['01', '04', '00', '09'], 'PWR OFF': ['01'], 'PWR ON': ['04', '00', '09'] };
function assertPressesWereSafe(projector) {
    projector.events.forEach((event, i) => {
        if (event.type !== 'key' && event.type !== 'command') { return; }
        const what = event.type === 'key' ? 'key' : event.command;
        const before = projector.events.slice(0, i).reverse().find((e) => e.type === 'read');
        assert.ok(before, `${what} at ${event.at} had no read before it`);
        assert.ok(event.at - before.at <= TIMING.FRESH_READ_MS, `${what} at ${event.at} followed a read ${event.at - before.at} ms old`);
        assert.ok(allowedBefore[what].includes(before.code), `${what} sent after a read of ${before.code}`);
    });
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---- sign-in and reading ----------------------------------------------------------------------------------------
test('Digest sign-in works, the Referer is accepted, the realm is logged, standby shows Off', async () => {
    const t = await rig({ code: '04' });
    assert.equal(t.home(), 0);
    assert.ok(t.has('the status page asks for sign-in to realm "Web Control" (signing in as EPSONWEB)'));
    assert.ok(t.projector.events.some((e) => e.type === 'read' && e.code === '04'));
    assert.ok(!t.projector.events.some((e) => e.type === '403'));
});

test('later reads reuse the Digest session (one 401 in total)', async () => {
    const t = await rig({ code: '04' });
    await t.advance(300);
    assert.equal(t.reads(), 6);
    assert.equal(t.projector.events.filter((e) => e.type === '401').length, 1);
});

test('an expired nonce ("stale") is renewed without calling the password wrong', async () => {
    const t = await rig({ code: '01' });
    t.projector.expireNonces();
    await t.advance(15);
    assert.equal(t.reads(), 2);
    assert.equal(t.home(), 1);
    assert.ok(!t.has('refused'));
});

test('wrong password: No Response, said once with realm and user, 5-minute back-off, Off fails, nothing pressed', async () => {
    const bad = secretFile('wrong', 'not-it-1\n');
    const t = await rig({ code: '01', config: { passwordFile: bad } });
    assert.equal(t.home(), 'no response');
    assert.equal(t.count('the status page refused user EPSONWEB for realm "Web Control"'), 1);
    const attempts = () => t.projector.events.filter((e) => e.type === '401').length;
    const before = attempts();
    await t.advance(299);
    assert.equal(attempts(), before, 'no retry inside 5 minutes');
    await t.advance(2);
    assert.ok(attempts() > before, 'retried after 5 minutes');
    assert.equal(t.count('refused user EPSONWEB'), 1, 'not repeated');
    await rejectsWithCommFailure(t.set(0));
    assert.equal(t.keys(), 0);
});

test('each known power code shows the right state in Home', async () => {
    const want = { '00': 0, '01': 1, '02': 1, '03': 0, '04': 0, '05': 0, '09': 0 };
    for (const [code, active] of Object.entries(want)) {
        const t = await rig({ code });
        assert.equal(t.home(), active, `code ${code}`);
        t.stop();
    }
});

test('error standby (05) is logged as a warning to check the projector', async () => {
    const t = await rig({ code: '05' });
    assert.ok(t.has('error standby (check the projector'));
});

test('an unknown power code is "unknown", never off: No Response, logged once, On and Off send nothing', async () => {
    const t = await rig({ code: '07' });
    assert.equal(t.home(), 'no response');
    assert.equal(t.lastUpdate() instanceof Error, true, 'Home was told: No Response');
    await t.advance(60);
    assert.equal(t.count('power code 07'), 1);
    await rejectsWithCommFailure(t.set(0));
    await rejectsWithCommFailure(t.set(1));
    await t.advance(60);
    assert.equal(t.keys(), 0);
});

test('a garbage answer is "unknown", never off, and nothing is pressed', async () => {
    const t = await rig({ code: '04' });
    t.projector.garbage = true;
    await t.advance(60);
    assert.equal(t.home(), 'no response');
    assert.ok(t.has('the power answer could not be read'));
    await rejectsWithCommFailure(t.set(0));
    await rejectsWithCommFailure(t.set(1));
    assert.equal(t.keys(), 0);
});

test('the power reply parser accepts plain JSON and JSONP, and rejects junk', async () => {
    assert.equal(parsePowerReply('{"projector":{"feature":{"reply":"01"}}}'), '01');
    assert.equal(parsePowerReply('PWR?({"projector":{"feature":{"reply":"04"}}})'), '04');
    for (const junk of ['', '<html>', '{"projector":{}}', '{"projector":{"feature":{"reply":"ERR"}}}', '{"projector":{"feature":{"reply":4}}}']) {
        assert.throws(() => parsePowerReply(junk), (e) => e.kind === 'unknown', junk);
    }
});

test('a 403 from the power key page is logged with its status code; nothing changes', async () => {
    const t = await rig({ code: '04', mock: { keyReferer: '/cgi-bin/remote' } });
    await t.set(1);
    await t.advance(30);
    assert.ok(t.has('the power key page answered 403 (forbidden)'));
    assert.equal(t.projector.code, '04');
    assert.equal(t.home(), 0);
});

// ---- two realms / two accounts ----------------------------------------------------------------------------------
const remoteRealm = { keyRealm: 'Remote Control', accounts: { ...ACCOUNTS, 'Remote Control': { EPSONREMOTE: REMOTE_PW } } };

test('401 on the power key page only: its realm is logged, the press is refused, reading carries on', async () => {
    const t = await rig({ code: '04', mock: remoteRealm });
    await t.set(1);
    await t.advance(10);
    assert.ok(t.has('the power key page asks for sign-in to realm "Remote Control" (signing in as EPSONWEB)'));
    assert.ok(t.has('On stopped: the power key page refused user EPSONWEB for realm "Remote Control"'));
    assert.equal(t.keys(), 0);
    const reads = t.reads();
    await t.advance(60);
    assert.ok(t.reads() > reads, 'status reads still work');
    assert.equal(t.home(), 0);
});

test('keyUser EPSONREMOTE with its own password file: On works, both realms keep their own sessions', async () => {
    const t = await rig({ code: '04', mock: remoteRealm, config: { keyUser: 'EPSONREMOTE', keyPasswordFile: remoteFile } });
    await t.set(1);
    await t.advance(60);
    assert.equal(t.keys(), 1);
    assert.equal(t.projector.code, '01');
    assert.ok(t.has('the power key page asks for sign-in to realm "Remote Control" (signing in as EPSONREMOTE)'));
    assert.equal(t.home(), 1);
    assert.ok(!t.has('refused'));
});

// ---- password files ---------------------------------------------------------------------------------------------
test('password file missing: said once, No Response, nothing reaches the projector, Off fails; picked up later', async () => {
    const later = path.join(secretsDir, 'later');
    const t = await rig({ code: '01', config: { passwordFile: later } });
    assert.ok(t.has(`the web control password file ${later} does not exist yet`));
    assert.equal(t.home(), 'no response');
    await rejectsWithCommFailure(t.set(0));
    await t.advance(600);
    assert.equal(t.count('does not exist yet'), 1);
    assert.equal(t.projector.events.length, 0, 'not one request reached the projector');
    fs.writeFileSync(later, WEB_PW, { mode: 0o600 });
    await t.advance(300);
    assert.equal(t.home(), 1);
    assert.ok(t.has('the projector is answering again'));
});

test('an empty password file is treated like a missing one', async () => {
    const empty = secretFile('empty', '\n');
    const t = await rig({ code: '01', config: { passwordFile: empty } });
    assert.ok(t.has(`${empty} is empty`));
    assert.equal(t.projector.events.length, 0);
});

test('password file readable by others: warned once with the chmod fix, still used', async () => {
    const open = secretFile('too-open', WEB_PW, 0o644);
    const t = await rig({ code: '04', config: { passwordFile: open } });
    await t.advance(120);
    assert.equal(t.count(`can be read by other users (mode 644). Fix: chmod 600 ${open}`), 1);
    assert.equal(t.home(), 0);
});

test('password file inside the Homebridge folder: warned that it ends up in backups', async () => {
    const storage = fs.mkdtempSync(path.join(storageRoot, 'hb-'));
    const inside = path.join(storage, 'epson-password');
    fs.writeFileSync(inside, WEB_PW, { mode: 0o600 });
    const shared = { clock: createFakeClock(), storageDir: storage };
    shared.projector = createMockProjector(shared.clock, { code: '04', accounts: ACCOUNTS });
    await shared.projector.listen();
    const t = await rig({ shared, config: { passwordFile: inside } });
    assert.ok(t.has('copied into every Homebridge backup'));
    assert.equal(t.home(), 0);
});

test('config defaults: name Projector, password file under ~/.config, power key shares it, limits applied', async () => {
    const s = readSettings({ host: 'projector.example' }, '/home/someone');
    assert.equal(s.accessoryName, 'Projector');
    assert.equal(s.passwordFile, '/home/someone/.config/epson-projector/web-control-password');
    assert.equal(s.keyPasswordFile, s.passwordFile);
    assert.equal(s.user, 'EPSONWEB');
    assert.equal(s.keyUser, 'EPSONWEB');
    assert.equal(s.dryRun, false);
    assert.equal(s.allowOn, true);
    assert.equal(s.guard, null);
    assert.deepEqual(s.poll, { onMs: 15000, standbyMs: 60000, backoffMaxMs: 300000 });
    assert.equal(s.commandWaitMs, 120000);
    const low = readSettings({ pollOnSeconds: 1, pollStandbySeconds: 1, commandWaitSeconds: 1, keyPasswordFile: '~/r' }, '/h');
    assert.deepEqual([low.poll.onMs, low.poll.standbyMs, low.commandWaitMs, low.keyPasswordFile], [5000, 15000, 30000, '/h/r']);
    assert.deepEqual(s.errors, [], 'a good config has no errors');
    assert.equal(readSettings({}, '/h').guard, null, 'no "onGuard" is no guard');
    assert.ok(readSettings({ onGuard: { lights: [] } }, '/h').guard.problem, 'a guard with no lights blocks On');
});

// ---- Off --------------------------------------------------------------------------------------------------------
test('Off when on: reads, presses, re-reads, confirms with a second press inside the prompt, then checks it went off', async () => {
    const t = await rig({ code: '01' });
    await t.set(0);
    assert.equal(t.home(), 0, 'Home shows the request at once');
    await t.advance(15);
    const keys = t.projector.keys();
    assert.equal(keys.length, 2);
    assert.equal(keys[0].prompt, false);
    assert.equal(keys[1].prompt, true, 'the second press landed on the open prompt');
    assert.ok(keys[1].at - keys[0].at < TIMING.CONFIRM_WINDOW_MS);
    assert.ok(t.has('turned off with the power key: the projector is cooling down'));
    await t.advance(30);
    assert.equal(t.projector.code, '04');
    assert.equal(t.keys(), 2);
    assert.equal(t.home(), 0);
});

test('Off when already in standby (04 or 00): nothing is sent, Home is not failed', async () => {
    for (const code of ['04', '00']) {
        const t = await rig({ code });
        await t.set(0);
        await t.advance(60);
        assert.equal(t.keys(), 0);
        assert.ok(t.has('Off requested: the projector is already in standby; nothing sent'));
        t.stop();
    }
});

test('Off when cooling down or in error standby: nothing is sent', async () => {
    for (const code of ['03', '05']) {
        const t = await rig({ code });
        await t.set(0);
        await t.advance(60);
        assert.equal(t.keys(), 0);
        assert.ok(t.has('nothing sent'));
        t.stop();
    }
});

test('Off when unreachable: nothing is sent and Home is told it failed', async () => {
    const t = await rig({ code: '01', offline: true });
    assert.equal(t.home(), 'no response');
    assert.ok(t.has('Home shows "No Response"'));
    await rejectsWithCommFailure(t.set(0));
    assert.ok(t.has('Off requested, but the projector is not answering; nothing sent'));
    assert.equal(t.projector.events.length, 0);
});

test('Off during warm-up waits, sends nothing while warming, then turns it off once it is on', async () => {
    const t = await rig({ code: '02' });
    t.clock.setTimeout(() => t.projector.setCode('01'), 25000);
    await t.set(0);
    assert.equal(t.home(), 0);
    await t.advance(20);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('Off is waiting: the projector is warming up'));
    await t.advance(30);
    assert.equal(t.keys(), 2);
    await t.advance(30);
    assert.equal(t.projector.code, '04');
});

test('a projector that turns off on one press gets no second press', async () => {
    const t = await rig({ code: '01', mock: { singlePressOff: true } });
    await t.set(0);
    await t.advance(30);
    assert.equal(t.keys(), 1);
    assert.ok(t.has('turned off with one press'));
});

test('a slow re-read after the first press: no late second press; retried once the prompt has surely closed', async () => {
    const t = await rig({ code: '01' });
    t.projector.afterKey = () => { t.projector.slowNext.push(4500); t.projector.afterKey = null; };   // the re-read is slow
    await t.set(0);
    await t.advance(60);
    assert.ok(t.has('the "power off?" prompt may have closed; no second press'));
    const keys = t.projector.keys();
    assert.equal(keys.length, 3);
    assert.ok(keys[1].at - keys[0].at >= TIMING.PROMPT_CLEAR_MS, 'second try waited for the prompt to close');
    assert.deepEqual(keys.map((k) => k.prompt), [false, false, true]);
    await t.advance(30);
    assert.equal(t.projector.code, '04');
});

test('a lost first press: the next press opens the prompt, the check sees it still on, one clean retry turns it off', async () => {
    const t = await rig({ code: '01' });
    t.projector.dropKeys = 1;
    await t.set(0);
    await t.advance(60);
    assert.equal(t.keys(), 4);
    assert.ok(t.has('Off did not take on try 1'));
    assert.ok(t.has('turned off with the power key: the projector is'));
    await t.advance(30);
    assert.equal(t.projector.code, '04');
});

test('a projector that ignores the key: two tries, then it gives up and Home shows On', async () => {
    const t = await rig({ code: '01' });
    t.projector.ignoreKeys = true;
    await t.set(0);
    await t.advance(90);
    assert.equal(t.keys(), 4);
    assert.ok(t.has('gave up on Off: the explicit command and the power key did not work'));
    assert.equal(t.home(), 1);
    await t.advance(120);
    assert.equal(t.keys(), 4, 'no more presses after giving up');
});

test('On arriving between the two Off presses cancels the confirming press: the projector stays on', async () => {
    const t = await rig({ code: '01' });
    await t.set(0);
    await t.advance(0.5);
    await t.set(1);
    await t.advance(30);
    assert.equal(t.keys(), 1);
    assert.ok(t.has('no second press, so the projector stays on'));
    assert.equal(t.projector.code, '01');
    assert.equal(t.home(), 1);
});

// ---- On ---------------------------------------------------------------------------------------------------------
test('On from standby: one press, warm-up, On; no further presses', async () => {
    const t = await rig({ code: '04' });
    await t.set(1);
    assert.equal(t.home(), 1);
    await t.advance(45);
    assert.equal(t.keys(), 1);
    assert.ok(t.has('turned on with the power key: the projector is warming up'));
    await t.advance(120);
    assert.equal(t.projector.code, '01');
    assert.equal(t.keys(), 1);
});

test('On when already on or warming up: nothing is sent', async () => {
    for (const code of ['01', '02']) {
        const t = await rig({ code });
        await t.set(1);
        await t.advance(30);
        assert.equal(t.keys(), 0);
        assert.ok(t.has('nothing sent'));
        t.stop();
    }
});

test('On during cool-down waits for standby, then presses once', async () => {
    const t = await rig({ code: '03' });
    t.clock.setTimeout(() => t.projector.setCode('04'), 15000);
    await t.set(1);
    await t.advance(10);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('On is waiting: the projector is cooling down'));
    await t.advance(60);
    assert.equal(t.keys(), 1);
    assert.equal(t.projector.code, '01');
});

test('a waiting On gives up after commandWaitSeconds and sends nothing', async () => {
    const t = await rig({ code: '03', config: { commandWaitSeconds: 30 } });
    await t.set(1);
    await t.advance(40);
    assert.ok(t.has('gave up waiting to send On: after 30 s'));
    assert.equal(t.keys(), 0);
    assert.equal(t.home(), 0);
});

test('On when unreachable or in error standby: nothing is sent and Home is told it failed', async () => {
    const off = await rig({ code: '04', offline: true });
    await rejectsWithCommFailure(off.set(1));
    const bad = await rig({ code: '05' });
    await rejectsWithCommFailure(bad.set(1));
    await bad.advance(60);
    assert.equal(bad.keys(), 0);
});

test('allowOn false: On is ignored (Home not failed), the tile returns to Off, nothing is sent', async () => {
    const t = await rig({ code: '04', config: { allowOn: false } });
    await t.set(1);
    await t.advance(1);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('On request ignored: "allowOn" is false'));
    assert.equal(t.lastUpdate(), 0);
    await t.set(0);
    assert.equal(t.keys(), 0);
});

// ---- the On guard -----------------------------------------------------------------------------------------------
test('guard: the listed lights off a few seconds later (a film scene): On is sent', async () => {
    const hue = { lights: lightsAre(false, false) };
    const t = await rig({ code: '04', config: { onGuard: GUARD }, hue });
    await t.set(1);
    assert.equal(t.home(), 1, 'Home shows On while the guard decides');
    await t.advance(3);
    assert.equal(t.keys(), 0, 'nothing before the delay');
    await t.advance(10);
    assert.equal(t.keys(), 1);
    assert.ok(t.has('On allowed: Light A and Light B are off'));
});

test('guard: the listed lights on ("turn everything on"): On is ignored, tile back to Off', async () => {
    const hue = { lights: lightsAre(true, true) };
    const t = await rig({ code: '04', config: { onGuard: GUARD }, hue });
    await t.set(1);
    await t.advance(30);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('On ignored: Light A and Light B are on, so On is not sent'));
    assert.equal(t.lastUpdate(), 0);
    assert.equal(t.home(), 0);
});

test('guard: one of the two lights on is enough to block On', async () => {
    const t = await rig({ code: '04', config: { onGuard: GUARD }, hue: { lights: lightsAre(false, true) } });
    await t.set(1);
    await t.advance(30);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('On ignored: Light B is on'));
});

test('guard: Hue bridge not answering, or a light that does not exist: On is blocked (safe side)', async () => {
    const down = await rig({ code: '04', config: { onGuard: GUARD }, hue: { lights: [], down: true } });
    await down.set(1);
    await down.advance(30);
    assert.equal(down.keys(), 0);
    assert.ok(down.has('On ignored: the Hue bridge could not be read'));
    const missing = await rig({ code: '04', config: { onGuard: { ...GUARD, lights: ['Light Z'] } }, hue: { lights: lightsAre(false, false) } });
    await missing.set(1);
    await missing.advance(30);
    assert.equal(missing.keys(), 0);
    assert.ok(missing.has('the Hue bridge has no light "Light Z"'));
});

test('guard: lights can be given by Hue id', async () => {
    const t = await rig({ code: '04', config: { onGuard: { ...GUARD, lights: ['L1', 'L2'] } }, hue: { lights: lightsAre(false, false) } });
    await t.set(1);
    await t.advance(10);
    assert.equal(t.keys(), 1);
});

test('guard: incomplete onGuard (no key file) blocks On and says what is missing', async () => {
    const t = await rig({ code: '04', config: { onGuard: { lights: ['Light A'], hueHost: '127.0.0.1' } }, hue: { lights: lightsAre(false, false) } });
    await t.set(1);
    await t.advance(10);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('"onGuard" needs hueKeyFile'));
});

test('guard: Off inside the delay, or while the bridge is being asked, cancels the On', async () => {
    const t = await rig({ code: '04', config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false) } });
    await t.set(1);
    await t.advance(2);
    await t.set(0);
    await t.advance(30);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('the On request that was being checked is replaced'));
    const slow = await rig({ code: '04', config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false), slowMs: 2000 } });
    await slow.set(1);
    await slow.advance(5);           // the guard is asking the bridge now
    await slow.set(0);
    await slow.advance(30);
    assert.equal(slow.keys(), 0);
});

// ---- the explicit command (powerMethod) -------------------------------------------------------------------------
const sent = (t) => t.projector.events.filter((e) => e.type === 'command').map((e) => e.command);
const stateFile = (t) => path.join(t.storageDir, 'epson-projector-webcontrol.json');
const learned = (t) => JSON.parse(fs.readFileSync(stateFile(t), 'utf8')).learned;

test('command model: Off sends PWR OFF once, no key, confirms cooling down, remembers it', async () => {
    const t = await rig({ code: '01', mock: { commands: 'supported' } });
    await t.set(0);
    await t.advance(10);
    assert.deepEqual(sent(t), ['PWR OFF']);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('sending PWR OFF'));
    assert.ok(t.has('turned off with PWR OFF: the projector is cooling down'));
    assert.ok(t.has('remembering that the explicit command works for Off'));
    assert.deepEqual(learned(t), { off: 'command' });
    await t.advance(30);
    assert.equal(t.projector.code, '04');
});

test('command model: On sends PWR ON once from standby, no key', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported' } });
    await t.set(1);
    await t.advance(45);
    assert.deepEqual(sent(t), ['PWR ON']);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('turned on with PWR ON: the projector is warming up'));
    assert.equal(t.projector.code, '01');
});

test('ERR model: PWR OFF is refused, the key sequence turns it off, and the next Off goes straight to the key', async () => {
    const t = await rig({ code: '01', mock: { commands: 'err' } });
    await t.set(0);
    await t.advance(40);
    assert.ok(t.has('PWR OFF was not accepted (the projector answered ERR)'));
    assert.ok(t.has('Off: the explicit command did not work, trying the power key'));
    assert.equal(t.keys(), 2);
    assert.equal(t.projector.code, '04');
    assert.deepEqual(learned(t), { off: 'key' });
    t.projector.setCode('01');
    await t.advance(15);
    await t.set(0);
    await t.advance(40);
    assert.deepEqual(sent(t), ['PWR OFF'], 'no second PWR OFF: the remembered key went first');
    assert.equal(t.keys(), 4);
});

test('silent model: PWR OFF answered but nothing happens; after 10 s the key sequence turns it off', async () => {
    const t = await rig({ code: '01', mock: { commands: 'ignored' } });
    await t.set(0);
    await t.advance(60);
    assert.ok(t.has('PWR OFF was answered, but after 10 s the projector is still on'));
    assert.equal(t.keys(), 2);
    assert.equal(t.projector.code, '04');
});

test('OFF-only model: Off by command, On falls back to the key; each direction remembers its own way', async () => {
    const t = await rig({ code: '01', mock: { commands: 'off-only' } });
    await t.set(0);
    await t.advance(40);
    assert.equal(t.projector.code, '04');
    await t.set(1);
    await t.advance(60);
    assert.deepEqual(sent(t), ['PWR OFF', 'PWR ON']);
    assert.equal(t.keys(), 1);
    assert.equal(t.projector.code, '01');
    assert.deepEqual(learned(t), { off: 'command', on: 'key' });
});

test('a model without the command page (HTTP 404) falls back to the key', async () => {
    const t = await rig({ code: '01', mock: { commands: 'not-found' } });
    await t.set(0);
    await t.advance(40);
    assert.ok(t.has('PWR OFF was not accepted (the status page answered 404)'));
    assert.equal(t.keys(), 2);
    assert.equal(t.projector.code, '04');
});

test('the remembered command stops working: the key takes over and is remembered instead', async () => {
    const t = await rig({ code: '01', mock: { commands: 'supported' } });
    await t.set(0);
    await t.advance(40);
    assert.deepEqual(learned(t), { off: 'command' });
    t.projector.setCode('01');
    t.projector.commands = 'ignored';
    await t.advance(15);
    await t.set(0);
    await t.advance(60);
    assert.equal(t.keys(), 2);
    assert.equal(t.projector.code, '04');
    assert.deepEqual(learned(t), { off: 'key' });
});

test('the remembered key stops working: the command is tried next and remembered instead', async () => {
    const t = await rig({ code: '01', mock: { commands: 'err' } });
    await t.set(0);
    await t.advance(40);
    assert.deepEqual(learned(t), { off: 'key' });
    t.projector.setCode('01');
    t.projector.ignoreKeys = true;
    t.projector.commands = 'supported';
    await t.advance(15);
    await t.set(0);
    await t.advance(90);
    assert.ok(t.has('Off: the power key did not work, trying the explicit command'));
    assert.equal(t.projector.code, '04');
    assert.deepEqual(learned(t), { off: 'command' });
});

test('the remembered way survives a restart', async () => {
    const first = await rig({ code: '01', mock: { commands: 'err' } });
    await first.set(0);
    await first.advance(40);
    first.stop();
    first.projector.setCode('01');
    const again = await rig({ shared: first });
    await again.set(0);
    await again.advance(40);
    assert.deepEqual(sent(again), ['PWR OFF'], 'only the first run tried the command');
    assert.equal(again.keys(), 4);
});

test('a command whose effect comes late: the fallback never toggles it the wrong way', async () => {
    const t = await rig({ code: '01', mock: { commands: 'supported', lagMs: 11000 } });
    await t.set(0);
    await t.advance(120);
    assert.equal(t.projector.code, '04');
    const after = t.projector.events.filter((e) => e.type === 'read').map((e) => e.code);
    assert.ok(!after.slice(1).includes('02'), 'never warmed up again');
});

test('the command is never sent for Off in standby, cooling, unknown or unreachable, nor for On unless in standby', async () => {
    for (const [code, value] of [['04', 0], ['09', 0], ['03', 0], ['07', 0], ['07', 1], ['08', 1], ['01', 1], ['02', 1], ['05', 1]]) {
        const t = await rig({ code, mock: { commands: 'supported' } });
        await t.set(value).catch(() => {});
        await t.advance(30);
        assert.deepEqual(sent(t), [], `code ${code}, ${value ? 'On' : 'Off'}`);
        t.stop();
    }
    const gone = await rig({ code: '01', offline: true, mock: { commands: 'supported' } });
    await rejectsWithCommFailure(gone.set(0));
    const cooling = await rig({ code: '03', mock: { commands: 'supported' } });
    cooling.clock.setTimeout(() => cooling.projector.setCode('04'), 15000);
    await cooling.set(1);
    await cooling.advance(10);
    assert.deepEqual(sent(cooling), [], 'On waits for standby before PWR ON');
    await cooling.advance(30);
    assert.deepEqual(sent(cooling), ['PWR ON']);
});

test('the state is read again right before the command: changed by the remote meanwhile, nothing is sent', async () => {
    const off = await rig({ code: '01', mock: { commands: 'supported' } });
    await off.advance(4);
    off.projector.setCode('04');     // the last read (4 s ago) still says on
    await off.set(0);
    await off.advance(30);
    assert.deepEqual(sent(off), []);
    assert.equal(off.keys(), 0);
    assert.ok(off.has('Off needs nothing more: the projector is in standby'));
    const on = await rig({ code: '04', mock: { commands: 'supported' } });
    await on.advance(4);
    on.projector.setCode('01');
    await on.set(1);
    await on.advance(30);
    assert.deepEqual(sent(on), []);
    assert.equal(on.keys(), 0);
});

test('powerMethod "key" never sends the command; "command" never presses the key', async () => {
    const key = await rig({ code: '01', mock: { commands: 'supported' }, config: { powerMethod: 'key' } });
    await key.set(0);
    await key.advance(40);
    assert.deepEqual(sent(key), []);
    assert.equal(key.keys(), 2);
    const command = await rig({ code: '01', mock: { commands: 'err' }, config: { powerMethod: 'command' } });
    await command.set(0);
    await command.advance(40);
    assert.equal(command.keys(), 0);
    assert.ok(command.has('gave up on Off: the explicit command did not work'));
    assert.equal(command.home(), 1);
    assert.equal(fs.readFileSync(stateFile(command), 'utf8').includes('"learned":{}'), true, 'nothing learned outside auto');
});

test('the command reply parser: ERR, error flag and junk are not accepted', async () => {
    assert.deepEqual(parseCommandReply('{"projector":{"feature":{"reply":""}}}'), { accepted: true });
    assert.equal(parseCommandReply('{"projector":{"feature":{"reply":"ERR"}}}').accepted, false);
    assert.equal(parseCommandReply('{"projector":{"feature":{"error":true}}}').accepted, false);
    assert.equal(parseCommandReply('<html>').accepted, false);
    const s = readSettings({}, '/h');
    assert.equal(s.powerMethod, 'auto');
    assert.equal(readSettings({ powerMethod: 'telepathy' }, '/h').powerMethod, 'auto');
    assert.equal(readSettings({ powerMethod: 'key' }, '/h').powerMethod, 'key');
});

test('guard: Hue v1 light numbers ("1", "/lights/2") work, and the log names the lights', async () => {
    const t = await rig({ code: '04', config: { onGuard: { ...GUARD, lights: ['1', '/lights/2'] } }, hue: { lights: lightsAre(true, false) } });
    await t.set(1);
    await t.advance(10);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('On ignored: Light A (1) is on'));
});

// ---- dry run ----------------------------------------------------------------------------------------------------
test('dryRun Off: reads the state, logs the two presses it would send, sends none, tile returns to On', async () => {
    const t = await rig({ code: '01', config: { dryRun: true } });
    assert.ok(t.has('DRY RUN'));
    await t.set(0);
    await t.advance(30);
    assert.equal(t.keys(), 0);
    assert.ok(!t.projector.events.some((e) => e.page === 'key'), 'the power key page was never contacted');
    assert.ok(t.has('dry run: would send PWR OFF, falling back to the power key twice; nothing sent'));
    assert.ok(!t.projector.events.some((e) => e.type === 'command'), 'no command was sent');
    assert.equal(t.home(), 1);
    assert.ok(t.reads() >= 2);
});

test('dryRun On through the guard: logs the press it would send, sends none', async () => {
    const t = await rig({ code: '04', config: { dryRun: true, onGuard: GUARD }, hue: { lights: lightsAre(false, false) } });
    await t.set(1);
    await t.advance(30);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('dry run: would send PWR ON, falling back to the power key once; nothing sent'));
    assert.ok(!t.projector.events.some((e) => e.type === 'command'));
    assert.equal(t.home(), 0);
});

test('dryRun: the client itself refuses to press, without any network traffic', async () => {
    const t = await rig({ code: '01', config: { dryRun: true } });
    const before = t.projector.events.length;
    await assert.rejects(t.platform.client.pressPowerKey(), (e) => e.kind === 'dry-run');
    assert.equal(t.projector.events.length, before);
});

// ---- polling ----------------------------------------------------------------------------------------------------
test('polling: every 60 s in standby, every 15 s while on or warming up', async () => {
    const standby = await rig({ code: '04' });
    await standby.advance(600);
    assert.equal(standby.reads(), 11);
    const on = await rig({ code: '01' });
    await on.advance(120);
    assert.equal(on.reads(), 9);
    const warming = await rig({ code: '02' });
    await warming.advance(60);
    assert.equal(warming.reads(), 5);
});

test('polling backs off when unreachable (60, 120, 240, then every 300 s) and says so once', async () => {
    const t = await rig({ code: '04', offline: true, boot: false });
    let attempts = 0;
    await t.boot();
    const real = t.platform.client.readPower.bind(t.platform.client);
    t.platform.client.readPower = () => { attempts += 1; return real(); };
    await t.advance(1020);
    assert.equal(attempts, 5, 'at 60, 180, 420, 720 and 1020 s');
    assert.equal(t.count('the projector is not answering'), 1);
    assert.equal(t.count('could not connect (ECONNREFUSED)'), 1);
});

test('one request at a time: a command arriving during a slow poll waits for it', async () => {
    const t = await rig({ code: '01' });
    await t.advance(14);
    t.projector.slowNext = [3000];
    await t.advance(2);                  // the 15 s poll is being held by the projector
    assert.equal(t.projector.held, 1);
    const off = t.set(0);
    await t.advance(60);
    await off;
    assert.ok(t.reads() > 2);
    assert.equal(t.projector.maxOpen, 1);
    assert.equal(t.keys(), 2);
});

test('an answer slower than 5 s counts as not answering; it says so once, and once when it is back', async () => {
    const t = await rig({ code: '01' });
    t.projector.slowNext = [6000];
    await t.advance(21);
    assert.equal(t.home(), 'no response');
    assert.equal(t.count('no answer within 5 s'), 1);
    await t.advance(60);
    assert.equal(t.home(), 1);
    assert.equal(t.count('the projector is answering again'), 1);
});

// ---- restarts ---------------------------------------------------------------------------------------------------
test('restart in each state with nothing waiting: the right state shows and nothing is pressed', async () => {
    const want = { '04': 0, '02': 1, '01': 1, '03': 0 };
    for (const [code, active] of Object.entries(want)) {
        const first = await rig({ code });
        first.stop();
        const again = await rig({ shared: first });
        assert.equal(again.home(), active, `code ${code}`);
        await again.advance(120);
        assert.equal(again.keys(), 0, `code ${code}`);
        again.stop();
    }
    const gone = await rig({ code: '01', offline: true });
    gone.stop();
    const again = await rig({ shared: gone });
    assert.equal(again.home(), 'no response');
});

test('restart while an Off waits for warm-up: the Off is picked up and carried out', async () => {
    const first = await rig({ code: '02' });
    first.clock.setTimeout(() => first.projector.setCode('01'), 40000);
    await first.set(0);
    await first.advance(10);
    first.stop();
    const again = await rig({ shared: first });
    assert.ok(again.has('An Off request was waiting when Homebridge stopped; picking it up'));
    assert.equal(again.home(), 0);
    await again.advance(60);
    assert.equal(again.keys(), 2);
    await again.advance(30);
    assert.equal(again.projector.code, '04');
});

test('restart with an expired waiting request: dropped, said so, nothing sent', async () => {
    const first = await rig({ code: '01', boot: false });
    fs.writeFileSync(path.join(first.storageDir, 'epson-projector-webcontrol.json'), JSON.stringify({ pending: { want: 'off', until: first.clock.now() - 1000 }, lastPressAt: 0 }));
    await first.boot();
    assert.ok(first.has('but it has expired; nothing will be sent'));
    await first.advance(60);
    assert.equal(first.keys(), 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(first.storageDir, 'epson-projector-webcontrol.json'), 'utf8')).pending, null);
});

test('restart straight after a press: a waiting Off first waits for any prompt to close', async () => {
    const first = await rig({ code: '01', boot: false });
    const now = first.clock.now();
    fs.writeFileSync(path.join(first.storageDir, 'epson-projector-webcontrol.json'), JSON.stringify({ pending: { want: 'off', until: now + 100000 }, lastPressAt: now - 2000 }));
    await first.boot();
    await first.advance(30);
    assert.ok(first.has('waiting 8 s so no "power off?" prompt'));
    const keys = first.projector.keys();
    assert.equal(keys.length, 2);
    assert.ok(keys[0].at >= now - 2000 + TIMING.PROMPT_CLEAR_MS);
});

test('the state is read again right before a press: turned off by the remote meanwhile, nothing is pressed', async () => {
    const first = await rig({ code: '01', boot: false });
    const now = first.clock.now();
    fs.writeFileSync(path.join(first.storageDir, 'epson-projector-webcontrol.json'), JSON.stringify({ pending: { want: 'off', until: now + 100000 }, lastPressAt: now - 2000 }));
    await first.boot();
    await first.advance(2);
    first.projector.setCode('04');   // the Epson remote, while the plugin waits for the prompt to close
    await first.advance(30);
    assert.equal(first.keys(), 0);
    assert.ok(first.has('Off needs nothing more: the projector is in standby'));
});

test('the saved state file holds no secret', async () => {
    const t = await rig({ code: '01' });
    await t.set(0);
    const text = fs.readFileSync(path.join(t.storageDir, 'epson-projector-webcontrol.json'), 'utf8');
    assert.ok(text.includes('"want":"off"'));
    for (const secret of [WEB_PW, REMOTE_PW, HUE_KEY]) { assert.ok(!text.includes(secret)); }
    await t.advance(30);
});

// ---- Homebridge glue --------------------------------------------------------------------------------------------
test('published as one external Television "Projector" with one inert input', async () => {
    const t = await rig({ code: '04' });
    assert.equal(t.api.published.length, 1);
    const [plugin, accessories] = t.api.published[0];
    assert.equal(plugin, PLUGIN_NAME);
    assert.equal(accessories.length, 1);
    const acc = accessories[0];
    const { Service, Characteristic, Categories } = t.api.hap;
    assert.equal(acc.category, Categories.TELEVISION);
    assert.equal(acc.displayName, 'Projector');
    const tv = acc.getService(Service.Television);
    assert.equal(tv.chars.get(Characteristic.ConfiguredName).value, 'Projector');
    assert.equal(tv.chars.get(Characteristic.SleepDiscoveryMode).value, 1);
    assert.equal(tv.chars.get(Characteristic.ActiveIdentifier).get(), 1);
    assert.equal(tv.linked.length, 1);
    assert.equal(acc.getService(Service.InputSource).chars.get(Characteristic.ConfiguredName).value, 'HDMI');
    assert.equal(acc.getService(Service.AccessoryInformation).chars.get(Characteristic.Model).value, 'Epson projector');
});

test('the shutdown hook is in place before the first read finishes; stopping leaves no timers', async () => {
    const t = await rig({ code: '04', boot: false });
    t.projector.slowNext = [3000];
    t.api.events.didFinishLaunching();
    await t.clock.settle();
    assert.equal(t.projector.held, 1, 'first read still waiting');
    assert.equal(typeof t.api.events.shutdown, 'function');
    await t.advance(5);
    t.api.events.shutdown();
    assert.equal(t.clock.pendingTimers(), 0);
});

test('no host in the config: one error line, nothing published', async () => {
    const t = await rig({ code: '04', config: { host: '' } });
    assert.ok(t.has('error Needs "host"'));
    assert.equal(t.api.published.length, 0);
});

test('no password, Authorization header, nonce or Hue key ever appears in a log line', async () => {
    const text = allLogs.join('\n');
    assert.ok(allLogs.length > 100);
    for (const secret of [WEB_PW, REMOTE_PW, HUE_KEY, 'not-it-1']) { assert.ok(!text.includes(secret), 'a secret was logged'); }
    assert.ok(!/Digest |Authorization|nonce|response=/i.test(text), 'digest material was logged');
});

// ---- extra tests from the first review ------------------------------------------------------------------------
const cmds = (t) => t.projector.events.filter((e) => e.type === 'command');
test('start-up in every state, with learned methods and an old press time: no command, no key, ever', async () => {
    for (const code of ['00', '01', '02', '03', '04', '05', '07', '09']) {
        const first = await rig({ code, mock: { commands: 'supported' }, boot: false, config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false) } });
        fs.writeFileSync(path.join(first.storageDir, 'epson-projector-webcontrol.json'), JSON.stringify({ pending: null, lastPressAt: first.clock.now() - 1000, learned: { on: 'key', off: 'command' } }));
        await first.boot();
        await first.advance(3600);
        assert.equal(first.keys(), 0, `key at ${code}`);
        assert.equal(cmds(first).length, 0, `command at ${code}`);
        first.stop();
    }
});
test('a restored waiting On (saved 10 s before a restart) must not fire at start-up, even with the guard lights ON', async () => {
    const first = await rig({ code: '04', mock: { commands: 'supported' }, boot: false, config: { onGuard: GUARD }, hue: { lights: lightsAre(true, true) } });
    fs.writeFileSync(path.join(first.storageDir, 'epson-projector-webcontrol.json'), JSON.stringify({ pending: { want: 'on', until: first.clock.now() + 110000 }, lastPressAt: 0 }));
    await first.boot();
    await first.advance(300);
    assert.equal(cmds(first).length + first.keys(), 0, `sent: ${JSON.stringify(cmds(first))} keys ${first.keys()}`);
    assert.equal(first.projector.code, '04');
});
test('Off (an everything-off scene) arriving while an On is being carried out is not lost', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported' } });
    await t.set(1);
    await t.advance(1);                // PWR ON sent, waiting for warm-up to show
    await t.set(0);                    // the everything-off scene
    await t.advance(300);
    assert.ok(['03', '04'].includes(t.projector.code), `projector left at ${t.projector.code}\n${t.logs.join('\n')}`);
});
test('unexpected PWR? answers are "unknown", never off or on', async () => {
    for (const body of ['{"projector":{"feature":{"reply":"1"}}}', '{"projector":{"feature":{"reply":"ERR"}}}', '{"projector":{"feature":{}}}', '[]', '', '<html>', '{"projector":{"feature":{"reply":"01 "}}}', 'cb({"projector":{"feature":{"reply":"0A"}}})']) {
        let kind;
        try { const code = parsePowerReply(body); kind = code; } catch (e) { kind = e.kind; }
        assert.ok(kind === 'unknown' || !['00', '01', '02', '03', '04', '05'].includes(kind), `${body} -> ${kind}`);
    }
});
test('a wrong password: at most 2 requests per 5 min (no retry storm), and On/Off send nothing', async () => {
    const t = await rig({ code: '01', mock: { commands: 'supported' }, config: { passwordFile: secretFile('wrong', 'nope-123') } });
    await t.advance(3600);
    const n401 = t.projector.events.filter((e) => e.type === '401').length;
    assert.ok(n401 <= 2 * 13 + 2, `${n401} refusals in an hour`);
    await rejectsWithCommFailure(t.set(0));
    await t.advance(60);
    assert.equal(cmds(t).length + t.keys(), 0);
});
test('guard by v2 ids, Hue bridge unreachable: On blocked', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported' }, config: { onGuard: { ...GUARD, lights: ['L1', 'L2'] } }, hue: { lights: lightsAre(false, false), down: true } });
    await t.set(1); await t.advance(60);
    assert.equal(cmds(t).length + t.keys(), 0);
});
test('PWR OFF answered but projector slow (still 01 for 12 s, then cools): no key ever turns it back on', async () => {
    const t = await rig({ code: '01', mock: { commands: 'ignored' } });
    // PWR OFF "ignored" by the mock; simulate the projector acting late on it, 12 s after the command
    t.clock.setTimeout(() => { t.projector.setCode('03'); t.clock.setTimeout(() => t.projector.setCode('04'), 20000); }, 12000);
    await t.set(0); await t.advance(120);
    assert.ok(['03', '04'].includes(t.projector.code), `left at ${t.projector.code}`);
    assert.ok(!t.projector.keys().some((k) => k.code === '04' || k.code === '00'), 'a key was pressed in standby');
});

// ---- restored and overlapping requests, two sign-ins -------------------------------------------------------------
const saveState = (t, state) => fs.writeFileSync(stateFile(t), JSON.stringify({ lastPressAt: 0, ...state }));
// No more than `max` refusals (401) from one page inside any 5-minute window.
const assertRefusalRate = (t, page, max = 2) => {
    const at = t.projector.events.filter((e) => e.type === '401' && e.page === page).map((e) => e.at);
    at.forEach((start) => {
        const n = at.filter((x) => x >= start && x < start + 300000).length;
        assert.ok(n <= max, `${n} refusals from the ${page} page within 5 min of ${start}`);
    });
    return at.length;
};

test('restored On (10 s old), guard lights off, standby: the guard is asked again, then PWR ON after a fresh read', async () => {
    const hue = { lights: lightsAre(false, false) };
    const t = await rig({ code: '04', mock: { commands: 'supported' }, boot: false, config: { onGuard: GUARD }, hue });
    saveState(t, { pending: { want: 'on', at: t.clock.now() - 10000, until: t.clock.now() + 110000, guardAt: t.clock.now() - 10000 } });
    await t.boot();
    await t.advance(60);
    assert.ok(t.has('the Hue guard is asked again before On is sent'));
    assert.ok(t.has('On still allowed'));
    assert.ok(hue.calls >= 1, 'the guard was not asked');
    assert.deepEqual(sent(t), ['PWR ON']);
    assert.ok(['02', '01'].includes(t.projector.code));
});

test('restored On, guard lights now ON: dropped, nothing sent, Home shows the real state', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported' }, boot: false, config: { onGuard: GUARD }, hue: { lights: lightsAre(true, false) } });
    saveState(t, { pending: { want: 'on', at: t.clock.now() - 5000, until: t.clock.now() + 115000 } });
    await t.boot();
    await t.advance(300);
    assert.ok(t.has('On dropped'));
    assert.equal(sent(t).length + t.keys(), 0);
    assert.equal(t.home(), 0);
    assert.equal(JSON.parse(fs.readFileSync(stateFile(t), 'utf8')).pending, null);
});

test('restored On whose original request is 125 s old: expired even though the saved "until" is later', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported' }, boot: false, config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false) } });
    saveState(t, { pending: { want: 'on', at: t.clock.now() - 125000, until: t.clock.now() + 600000 } });
    await t.boot();
    await t.advance(300);
    assert.ok(t.has('but it has expired; nothing will be sent'));
    assert.equal(sent(t).length + t.keys(), 0);
});

test('restored On during cool-down: 120 s from the original request run out before standby, nothing sent, logged', async () => {
    const t = await rig({ code: '03', mock: { commands: 'supported' }, boot: false, config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false) } });
    t.clock.setTimeout(() => t.projector.setCode('04'), 30000);       // standby 30 s after start
    saveState(t, { pending: { want: 'on', at: t.clock.now() - 100000, until: t.clock.now() + 20000 } });
    await t.boot();
    await t.advance(300);
    assert.equal(sent(t).length + t.keys(), 0);
    assert.ok(t.logs.some((l) => l.startsWith('warn') && l.includes('gave up waiting to send On')));
    assert.equal(t.projector.code, '04');
});

test('restored On during cool-down, inside the limit: waits for standby, re-checks the guard there, then PWR ON', async () => {
    const t = await rig({ code: '03', mock: { commands: 'supported' }, boot: false, config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false) } });
    t.clock.setTimeout(() => t.projector.setCode('04'), 30000);
    saveState(t, { pending: { want: 'on', at: t.clock.now() - 60000, until: t.clock.now() + 60000 } });
    await t.boot();
    await t.advance(25);
    assert.equal(sent(t).length, 0, 'sent during cool-down');
    await t.advance(60);
    assert.deepEqual(sent(t), ['PWR ON']);
    assert.ok(t.has('On still allowed'));
});

test('restored On, no guard configured, projector already on: nothing sent', async () => {
    const t = await rig({ code: '01', mock: { commands: 'supported' }, boot: false });
    saveState(t, { pending: { want: 'on', at: t.clock.now() - 5000, until: t.clock.now() + 115000 } });
    await t.boot();
    await t.advance(120);
    assert.equal(sent(t).length + t.keys(), 0);
    assert.ok(t.has('On needs nothing more'));
});

test('restored On whose limit runs out while the Hue guard is being asked (slow bridge): nothing sent after the limit', async () => {
    const hue = { lights: lightsAre(false, false), slowMs: 5000 };
    const t = await rig({ code: '04', mock: { commands: 'supported' }, boot: false, config: { onGuard: GUARD }, hue });
    saveState(t, { pending: { want: 'on', at: t.clock.now() - 118000, until: t.clock.now() + 2000 } });
    await t.boot();
    await t.advance(120);
    assert.equal(sent(t).length + t.keys(), 0);
    assert.ok(t.has('gave up waiting to send On'));
});

test('restored On with allowOn false: dropped at start-up', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported' }, boot: false, config: { allowOn: false } });
    saveState(t, { pending: { want: 'on', at: t.clock.now() - 5000, until: t.clock.now() + 115000 } });
    await t.boot();
    await t.advance(120);
    assert.ok(t.has('dropped, "allowOn" is false'));
    assert.equal(sent(t).length + t.keys(), 0);
});

test('Off during an On, warm-up longer than the limit: the Off is never sent, the give-up is logged', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported', warmMs: 400000 } });
    await t.set(1);
    await t.advance(1);
    await t.set(0);
    assert.ok(t.has('Off requested while On is being carried out'));
    await t.advance(300);
    assert.deepEqual(sent(t), ['PWR ON']);
    assert.ok(t.logs.some((l) => l.startsWith('warn') && l.includes('gave up waiting to send Off')));
});

test('Off during an On: carried out once the projector shows on (PWR OFF after a fresh "on" read)', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported' } });
    await t.set(1);
    await t.advance(1);
    await t.set(0);
    await t.advance(120);
    assert.deepEqual(sent(t), ['PWR ON', 'PWR OFF']);
    assert.equal(t.projector.code, '04');
    assert.equal(t.home(), 0);
});

test('On, Off, On while the first On is carried out: the last (On) wins, no PWR OFF', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported' } });
    await t.set(1);
    await t.advance(1);
    await t.set(0);
    await t.set(1);
    await t.advance(120);
    assert.deepEqual(sent(t), ['PWR ON']);
    assert.equal(t.projector.code, '01');
    assert.equal(t.home(), 1);
});

test('Off queued behind an On, then the state turns unknown: nothing more sent, the Off gives up', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported' } });
    await t.set(1);
    await t.advance(1);
    await t.set(0);
    t.projector.garbage = true;
    await t.advance(300);
    assert.deepEqual(sent(t), ['PWR ON']);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('gave up waiting to send Off'));
});

test('mirror: On during cool-down waits for standby and goes only if the guard passes at that moment', async () => {
    const hue = { lights: lightsAre(false, false) };
    const t = await rig({ code: '01', mock: { commands: 'supported' }, config: { onGuard: GUARD }, hue });
    await t.set(0);
    await t.advance(3);                                    // PWR OFF sent, cooling
    assert.deepEqual(sent(t), ['PWR OFF']);
    await t.set(1);
    await t.advance(6);                                    // guard passed, On waits for standby
    assert.ok(t.has('On allowed'));
    hue.lights = lightsAre(true, true);                     // "turn everything on" meanwhile
    await t.advance(120);
    assert.deepEqual(sent(t), ['PWR OFF']);
    assert.ok(t.has('On dropped'));
    assert.equal(t.projector.code, '04');
});

test('mirror: On during cool-down, guard still passing at standby: PWR ON', async () => {
    const t = await rig({ code: '01', mock: { commands: 'supported' }, config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false) } });
    await t.set(0);
    await t.advance(3);
    await t.set(1);
    await t.advance(120);
    assert.deepEqual(sent(t), ['PWR OFF', 'PWR ON']);
    assert.ok(['02', '01'].includes(t.projector.code));
});

test('mirror: On during a cool-down longer than the limit: never sent', async () => {
    const t = await rig({ code: '01', mock: { commands: 'supported', coolMs: 400000 } });
    await t.set(0);
    await t.advance(3);
    await t.set(1);
    await t.advance(300);
    assert.deepEqual(sent(t), ['PWR OFF']);
    assert.ok(t.has('gave up waiting to send On'));
});

test('two Offs (the second while the first is carried out): one PWR OFF, projector off', async () => {
    const t = await rig({ code: '01', mock: { commands: 'supported' } });
    await t.set(0);
    await t.advance(1);
    await t.set(0);
    await t.advance(120);
    assert.deepEqual(sent(t), ['PWR OFF']);
    assert.equal(t.projector.code, '04');
});

test('two Offs by the power key (second between the two presses): exactly two presses, projector off', async () => {
    const t = await rig({ code: '01', config: { powerMethod: 'key' } });
    await t.set(0);
    await t.advance(0.5);
    await t.set(0);
    await t.advance(120);
    assert.equal(t.keys(), 2);
    assert.equal(t.projector.code, '04');
});

test('Off during an unknown state: refused at once, nothing sent, and nothing later either', async () => {
    const t = await rig({ code: '07', mock: { commands: 'supported' } });
    await rejectsWithCommFailure(t.set(0));
    t.projector.setCode('01');
    await t.advance(300);
    assert.equal(sent(t).length + t.keys(), 0);
    assert.equal(t.home(), 1);
});

test('status page with the wrong sign-in, power key page with the right one: the other is tried once after 5 min and kept', async () => {
    const t = await rig({ code: '04', mock: remoteRealm, config: { user: 'EPSONREMOTE', passwordFile: remoteFile, keyUser: 'EPSONWEB', keyPasswordFile: webFile } });
    assert.equal(t.home(), 'no response');
    assert.ok(t.has('the status page refused user EPSONREMOTE'));
    assert.ok(t.has('the next try (in 5 min) signs in as EPSONWEB'));
    const after = t.projector.events.length;
    await t.advance(299);
    assert.equal(t.projector.events.length, after, 'a request inside the 5 minutes');
    await t.advance(2);
    assert.equal(t.home(), 0);
    assert.ok(t.has('the status page accepted user EPSONWEB (user EPSONREMOTE was refused)'));
    const refusals = t.projector.events.filter((e) => e.type === '401').length;
    await t.advance(600);
    assert.equal(t.projector.events.filter((e) => e.type === '401').length, refusals, 'the working sign-in was not kept');
    assert.ok(t.reads() >= 10);
});

test('power key page refuses EPSONWEB but takes the configured EPSONREMOTE: no refusal at all (final config)', async () => {
    const t = await rig({ code: '01', mock: { ...remoteRealm, commands: 'err' }, config: { user: 'EPSONWEB', passwordFile: webFile, keyUser: 'EPSONREMOTE', keyPasswordFile: remoteFile } });
    await t.set(0);
    await t.advance(60);
    assert.equal(t.keys(), 2);
    assert.equal(t.projector.code, '04');
    assert.ok(!t.has('refused'));
});

test('both sign-ins wrong for an hour, polling every 60 s: at most 2 refusals per 5 min, both users tried in turn', async () => {
    const wrong = secretFile('wrong-2', 'nope-456\n');
    const t = await rig({ code: '01', config: { passwordFile: wrong, keyUser: 'EPSONREMOTE', keyPasswordFile: wrong, pollUnreachableMaxSeconds: 60 } });
    await t.advance(3600);
    const n = assertRefusalRate(t, 'status');
    assert.ok(n >= 12 && n <= 26, `${n} refusals`);
    assert.ok(t.has('refused user EPSONWEB') && t.has('refused user EPSONREMOTE'));
    await rejectsWithCommFailure(t.set(0));
    assert.equal(sent(t).length + t.keys(), 0);
    const text = t.logs.join('\n');
    for (const secret of [WEB_PW, REMOTE_PW, 'nope-456']) { assert.ok(!text.includes(secret), 'a password was logged'); }
    assert.ok(!/Digest |Authorization|nonce|response=/i.test(text));
});

test('power key page refusing both sign-ins, Off asked every 20 s for 30 min: at most 2 key-page refusals per 5 min, status reads unaffected', async () => {
    const wrong = secretFile('wrong-3', 'nope-789\n');
    const t = await rig({ code: '01', mock: remoteRealm, config: { keyUser: 'EPSONREMOTE', keyPasswordFile: wrong, powerMethod: 'key' } });
    for (let i = 0; i < 90; i += 1) {
        await t.set(0).catch(() => {});
        await t.advance(20);
    }
    assertRefusalRate(t, 'key');
    assert.equal(t.keys(), 0);
    assert.equal(t.projector.events.filter((e) => e.type === '401' && e.page === 'status').length, 1, 'the status page was disturbed');
    assert.equal(t.home(), 1);
    assert.ok(t.has('the power key page refused user EPSONREMOTE') && t.has('the power key page refused user EPSONWEB'));
});

test('one sign-in only (keyUser not set): a refusal does not switch anything and is said once', async () => {
    const bad = secretFile('wrong-4', 'nope-000\n');
    const t = await rig({ code: '01', config: { passwordFile: bad } });
    await t.advance(1800);
    assertRefusalRate(t, 'status');
    assert.ok(!t.has('the next try'));
    assert.equal(t.count('refused user EPSONWEB'), 1);
});

// ---- power code 09, A/V standby (standby with "A/V Output: Always On") -------------------------------------------
test('09 A/V standby: Home shows Off, the log says standby, no unknown warning; Off sends nothing either way', async () => {
    for (const powerMethod of ['auto', 'command', 'key']) {
        const t = await rig({ code: '09', mock: { commands: 'supported', standbyCode: '09' }, config: { powerMethod } });
        assert.equal(t.home(), 0);
        assert.ok(t.has('the projector is in standby'));
        assert.ok(!t.has('does not know'), 'no unknown-code warning');
        await t.set(0);
        await t.advance(60);
        assert.equal(t.keys() + sent(t).length, 0, `Off from 09 sent something (${powerMethod})`);
        assert.ok(t.has('Off requested: the projector is already in standby; nothing sent'));
        assert.equal(t.home(), 0);
        t.stop();
    }
});

test('09 A/V standby, guard passes: On by the explicit command, state moves to warm-up then on', async () => {
    const t = await rig({ code: '09', mock: { commands: 'supported', standbyCode: '09' }, config: { onGuard: GUARD, powerMethod: 'command' }, hue: { lights: lightsAre(false, false) } });
    await t.set(1);
    await t.advance(3);
    assert.deepEqual(sent(t), [], 'nothing before the guard delay');
    await t.advance(10);
    assert.deepEqual(sent(t), ['PWR ON']);
    assert.equal(t.keys(), 0);
    assert.ok(t.has('turned on with PWR ON: the projector is warming up'));
    assert.equal(t.projector.code, '02');
    await t.advance(60);
    assert.equal(t.projector.code, '01');
    assert.equal(t.home(), 1);
});

test('09 A/V standby, guard passes: On by the power key (key and auto fallback), one press, warm-up', async () => {
    for (const [powerMethod, commands] of [['key', 'supported'], ['auto', 'err']]) {
        const t = await rig({ code: '09', mock: { commands, standbyCode: '09' }, config: { onGuard: GUARD, powerMethod }, hue: { lights: lightsAre(false, false) } });
        await t.set(1);
        await t.advance(20);
        assert.equal(t.keys(), 1, powerMethod);
        assert.ok(t.has('turned on with the power key: the projector is warming up'), powerMethod);
        assert.equal(t.projector.code, '02');
        t.stop();
    }
});

test('09 A/V standby, guard blocks (a listed light on): On sends nothing, tile back to Off', async () => {
    const t = await rig({ code: '09', mock: { commands: 'supported', standbyCode: '09' }, config: { onGuard: GUARD }, hue: { lights: lightsAre(true, false) } });
    await t.set(1);
    await t.advance(30);
    assert.equal(t.keys() + sent(t).length, 0);
    assert.ok(t.has('On ignored: Light A is on'));
    assert.equal(t.home(), 0);
    assert.equal(t.projector.code, '09');
});

test('09 A/V standby: a full cycle On, Off returns to 09 and reads as standby; nothing sent after', async () => {
    const t = await rig({ code: '09', mock: { commands: 'supported', standbyCode: '09' } });
    await t.set(1);
    await t.advance(60);
    assert.equal(t.projector.code, '01');
    await t.set(0);
    await t.advance(60);
    assert.equal(t.projector.code, '09');
    assert.deepEqual(sent(t), ['PWR ON', 'PWR OFF']);
    assert.equal(t.home(), 0);
    await t.advance(600);
    assert.equal(sent(t).length + t.keys(), 2);
    assert.ok(!t.has('does not know'));
});

// ---- sign-in nonces, Hue timeouts, clocks, config types ----------------------------------------------------------
test('the projector forgets its nonce (a restart) and answers a plain 401: signed again with the new challenge at once, never called a wrong password', async () => {
    const t = await rig({ code: '01' });
    t.projector.forgetNonces();
    const from = t.projector.events.length;
    await t.advance(15);
    assert.deepEqual(t.projector.events.slice(from).map((e) => e.type), ['401', 'read'], 'two requests');
    assert.equal(t.home(), 1);
    assert.ok(!t.has('refused'));
});

test('nonces that expire after 10 min with a plain 401, on both pages: reading never pauses, and an Off by the power key an hour later works', async () => {
    const t = await rig({ code: '04', mock: { ...remoteRealm, nonceLifetimeMs: 600000, staleOnExpiry: false }, config: { keyUser: 'EPSONREMOTE', keyPasswordFile: remoteFile, powerMethod: 'key' } });
    await t.set(1);
    await t.advance(60);
    assert.equal(t.projector.code, '01');
    await t.advance(3600);
    assert.equal(t.home(), 1);
    await t.set(0);
    await t.advance(60);
    assert.equal(t.keys(), 3);
    assert.ok(['03', '04'].includes(t.projector.code));
    assert.ok(!t.has('refused'));
    assert.equal(t.home(), 0);
    assertRefusalRate(t, 'status');
    assertRefusalRate(t, 'key');
});

test('the password becomes wrong while signed in: one try with a fresh nonce, then refused (2 requests) and the usual 5-minute pause', async () => {
    const file = secretFile('changes', `${WEB_PW}\n`);
    const t = await rig({ code: '04', config: { passwordFile: file } });
    fs.writeFileSync(file, 'nope-666\n');
    const from = t.projector.events.length;
    await t.advance(60);
    assert.deepEqual(t.projector.events.slice(from).map((e) => e.type), ['401', '401']);
    assert.equal(t.count('the status page refused user EPSONWEB'), 1);
    assert.equal(t.home(), 'no response');
    await t.advance(299);
    assert.equal(t.projector.events.length, from + 2, 'nothing more inside 5 minutes');
});

test('Hue request: an answer cut off part-way, or one that never ends, fails within its limit; a good answer still works', async () => {
    const server = http.createServer((req, res) => {
        if (req.url.endsWith('/cut')) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
            res.write('{"data":[');
            setTimeout(() => req.socket.destroy(), 20);
        } else if (req.url.endsWith('/trickle')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            const drip = setInterval(() => res.write(' '), 50);
            res.on('close', () => clearInterval(drip));
        } else {
            res.writeHead(req.headers['hue-application-key'] === HUE_KEY ? 200 : 403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: lightsAre(false, false) }));
        }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const guard = new HueGuard({ host: '127.0.0.1', port: server.address().port, timeoutMs: 500, keySecret: { read: () => HUE_KEY }, lights: ['L1'], delayMs: 1000 }, undefined, plainConnect);
        const outcome = (promise) => Promise.race([
            promise.then(() => 'answered', (error) => `failed: ${error.message}`),
            new Promise((resolve) => { setTimeout(() => resolve('still waiting after 3 s'), 3000).unref(); }),
        ]);
        assert.match(await outcome(guard.get('cut')), /^failed: /);
        assert.equal(await outcome(guard.get('trickle')), 'failed: bridge did not answer in 0.5 s');
        assert.equal((await guard.get('light')).length, 3);
        assert.deepEqual(await guard.check(), { ok: true, reason: 'Light A (L1) is off' });
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test('a Hue check that never answers: a restored On being carried out is dropped after 10 s and the plugin carries on; a new On is ignored after 10 s', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported' }, boot: false, config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false), hang: true } });
    saveState(t, { pending: { want: 'on', at: t.clock.now() - 5000, until: t.clock.now() + 115000 } });
    await t.boot();
    await t.advance(30);
    assert.ok(t.has('On dropped: the Hue bridge did not answer within 10 s; nothing sent'));
    assert.equal(t.platform.controller.running, false, 'the controller was left busy');
    const reads = t.reads();
    await t.advance(120);
    assert.ok(t.reads() > reads, 'polling stopped');
    await t.set(1);
    await t.advance(30);
    assert.ok(t.has('On ignored: the Hue bridge did not answer within 10 s'));
    assert.equal(t.home(), 0);
    t.projector.setCode('01');        // turned on with the Epson remote
    await t.advance(60);
    await t.set(0);
    await t.advance(60);
    assert.deepEqual(sent(t), ['PWR OFF']);
    assert.ok(['03', '04'].includes(t.projector.code));
});

test('a saved press time an hour in the future (the clock was set back): a waiting Off waits 10 s at most, then turns it off', async () => {
    const t = await rig({ code: '01', boot: false });
    const now = t.clock.now();
    saveState(t, { pending: { want: 'off', at: now, until: now + 100000 }, lastPressAt: now + 3600000 });
    await t.boot();
    await t.advance(60);
    assert.ok(t.has('waiting 10 s so no "power off?" prompt'));
    assert.equal(t.keys(), 2);
    assert.ok(['03', '04'].includes(t.projector.code));
});

test('the system clock goes back an hour while an Off waits for warm-up: the Off still gives up 120 s after it was asked', async () => {
    const t = await rig({ code: '02' });
    await t.set(0);
    await t.advance(10);
    t.clock.stepWall(-3600000);
    await t.advance(115);
    assert.ok(t.has('gave up waiting to send Off'));
    assert.equal(t.home(), 1);
    assert.equal(t.keys() + sent(t).length, 0);
});

test('the system clock goes back an hour after a refused sign-in: the page is asked again after 5 min, not 65', async () => {
    const t = await rig({ code: '01', config: { passwordFile: secretFile('wrong-5', 'nope-555\n') } });
    const refusals = () => t.projector.events.filter((e) => e.type === '401').length;
    const before = refusals();
    t.clock.stepWall(-3600000);
    await t.advance(299);
    assert.equal(refusals(), before, 'asked inside the 5 minutes');
    await t.advance(2);
    assert.ok(refusals() > before, 'not asked again after 5 minutes');
});

test('config values of the wrong type: an ERROR each, then the safe side (dry run on, On ignored) or the default', async () => {
    const s = readSettings({ host: 'projector.example', dryRun: 'false', allowOn: 'true', powerMethod: 'commands', pollOnSeconds: '30', user: 7, onGuard: { ...GUARD, delaySeconds: '4' } }, '/h');
    assert.equal(s.dryRun, true);
    assert.equal(s.allowOn, false);
    assert.equal(s.powerMethod, 'auto');
    assert.equal(s.poll.onMs, 15000);
    assert.equal(s.user, 'EPSONWEB');
    assert.equal(s.guard.delayMs, 4000);
    assert.equal(s.guard.problem, undefined, 'a wrong delay alone does not block On');
    for (const start of [
        '"dryRun" must be true or false (found text); treated as true',
        '"allowOn" must be true or false (found text); treated as false',
        '"powerMethod" must be "auto", "command" or "key"; using "auto"',
        '"pollOnSeconds" must be a whole number (found text); using 15',
        '"user" must be a sign-in name with no spaces or quotes (found a number); using EPSONWEB',
        '"onGuard.delaySeconds" must be a number (found text); using 4',
    ]) {
        assert.ok(s.errors.some((e) => e.startsWith(start)), start);
    }
    assert.equal(s.errors.length, 6);
    const dry = await rig({ code: '01', mock: { commands: 'supported' }, config: { dryRun: 1 } });
    assert.ok(dry.has('error "dryRun" must be true or false (found a number); treated as true (a dry run: nothing is ever sent)'));
    assert.ok(dry.has('DRY RUN'));
    await dry.set(0);
    await dry.advance(30);
    assert.equal(sent(dry).length + dry.keys(), 0);
    const noOn = await rig({ code: '04', mock: { commands: 'supported' }, config: { allowOn: 'yes' } });
    await noOn.set(1);
    await noOn.advance(30);
    assert.equal(sent(noOn).length + noOn.keys(), 0);
    assert.ok(noOn.has('On request ignored: "allowOn" is false'));
});

test('a malformed host: an ERROR, nothing published and nothing contacted', async () => {
    for (const host of ['http://projector.example', 'projector.example ', 'projector.example:80', 'projector.example/', 10, ['projector.example']]) {
        const s = readSettings({ host }, '/h');
        assert.equal(s.host, undefined, String(host));
        assert.ok(s.errors.some((e) => e.startsWith('"host" must be the projector\'s address only')), String(host));
    }
    assert.equal(readSettings({ host: 'projector.local' }, '/h').host, 'projector.local');
    const t = await rig({ code: '04', config: { host: 'http://127.0.0.1' } });
    assert.ok(t.has('error "host" must be the projector\'s address only'));
    assert.equal(t.api.published.length, 0);
    assert.equal(t.projector.events.length, 0);
});

test('an incomplete onGuard (no lights, a misspelt key, wrong types): an ERROR at start-up and On blocked, never a guard silently switched off', async () => {
    const cases = [
        { hueHost: '127.0.0.1', hueKeyFile },
        { ...GUARD, lights: [] },
        { hueHost: '127.0.0.1', hueKeyFile, light: ['1'] },
        { ...GUARD, lights: [{ id: 1 }] },
        { ...GUARD, hueHost: 10 },
        'Light A',
        {},
    ];
    for (const onGuard of cases) {
        const s = readSettings({ host: 'projector.example', onGuard }, '/h');
        assert.ok(s.guard && s.guard.problem, JSON.stringify(onGuard));
        assert.ok(s.errors.includes(s.guard.problem));
    }
    const t = await rig({ code: '04', mock: { commands: 'supported' }, config: { onGuard: { hueHost: '127.0.0.1', hueKeyFile, light: ['1'] } }, hue: { lights: lightsAre(false, false) } });
    assert.ok(t.has('error "onGuard" lists no lights (to run without the guard, remove "onGuard"), so On is blocked until the config is fixed'));
    assert.ok(t.has('On is blocked until "onGuard" is fixed'));
    await t.set(1);
    await t.advance(30);
    assert.equal(sent(t).length + t.keys(), 0);
    assert.ok(t.has('On ignored: "onGuard" lists no lights'));
    assert.equal(t.home(), 0);
});

test('the tile stays On while the Hue bridge is being asked: a poll in that moment cannot show Off before the On', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported' }, config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false), slowMs: 3000 } });
    const { Characteristic } = t.api.hap;
    const shown = () => t.platform.tv.updates.filter(([k]) => k === Characteristic.Active).map(([, v]) => v);
    const before = shown().length;
    const reads = t.reads();
    await t.set(1);
    await t.advance(30);
    assert.deepEqual(sent(t), ['PWR ON']);
    assert.ok(t.projector.events.some((e) => e.type === 'read' && e.at > t.clock.mono() - 30000 + 4000 && e.at < t.clock.mono() - 30000 + 7000), 'no poll during the check');
    assert.ok(t.reads() > reads);
    assert.deepEqual(shown().slice(before), [1], 'Home was shown Off before the On');
});

test('the accessory UUID is made from the host (seed "epson-projector:<host>"); "accessoryId" keeps it when the host changes', async () => {
    const published = (config) => {
        const api = fakeApi(fs.mkdtempSync(path.join(storageRoot, 'hb-')));
        const log = { info() {}, warn() {}, error: (m) => { throw new Error(m); }, debug() {} };
        const platform = new EpsonProjectorPlatform(log, { platform: 'EpsonProjectorWebControl', name: 'Epson Projector', ...config }, api, { clock: createFakeClock() });
        platform.publishAccessory();   // never started: nothing is contacted
        return api.published[0][1][0];
    };
    const live = published({ host: 'projector.example' });
    assert.equal(live.UUID, 'uuid-epson-projector:projector.example');
    assert.equal(published({ host: 'moved.example', accessoryId: 'projector.example' }).UUID, live.UUID);
    assert.notEqual(published({ host: 'moved.example' }).UUID, live.UUID);
    const t = await rig({ code: '04' });
    assert.equal(t.api.published[0][1][0].UUID, 'uuid-epson-projector:127.0.0.1');
});

// ---- hardening: Digest against a published example, odd files, odd answers, text from outside ---------------------
test('the Digest response matches the worked example in RFC 2617 (section 3.5)', async () => {
    const sessions = new DigestSessions();
    const challenge = parseChallenge('Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"');
    assert.ok(supports(challenge));
    assert.equal(sessions.header({ realm: 'testrealm@host.com', user: 'Mufasa', password: 'x', method: 'GET', uri: '/dir/index.html' }), undefined, 'no challenge yet');
    sessions.remember(challenge, 'Mufasa');
    const header = sessions.header({ realm: 'testrealm@host.com', user: 'Mufasa', password: 'Circle Of Life', method: 'GET', uri: '/dir/index.html', cnonce: '0a4f113b' });
    assert.ok(header.includes('response="6629fae49393a05397450978507c4ef1"'), header);
    assert.ok(header.includes('nc=00000001') && header.includes('opaque="5ccc069c403ebaf9f0171e9517f40e41"'));
    const second = sessions.header({ realm: 'testrealm@host.com', user: 'Mufasa', password: 'Circle Of Life', method: 'GET', uri: '/dir/index.html' });
    assert.ok(second.includes('nc=00000002'), 'the counter goes up with each request on the same nonce');
});

test('challenges this plugin cannot answer are told apart: no Digest, no nonce, another algorithm, no qop', async () => {
    assert.equal(parseChallenge('Basic realm="x"'), null);
    assert.equal(parseChallenge('Digest realm="x"'), null);
    assert.equal(parseChallenge(undefined), null);
    assert.equal(supports(parseChallenge('Digest realm="x", nonce="n", qop="auth", algorithm=MD5-sess')), false);
    assert.equal(supports(parseChallenge('Digest realm="x", nonce="n", qop="auth-int"')), false);
    assert.equal(supports(parseChallenge('Digest realm="x", nonce="n"')), false);
    assert.equal(supports(parseChallenge('digest realm="x", nonce="n", qop=AUTH, algorithm=md5')), true);
});

test('a projector that asks for Digest without qop: said to be unsupported, not called a wrong password; nothing pressed', async () => {
    const t = await rig({ code: '01', mock: { qop: false } });
    assert.equal(t.home(), 'no response');
    assert.ok(t.has('the status page asked for a kind of sign-in this plugin does not support'));
    assert.ok(!t.has('refused user'));
    assert.equal(t.projector.events.filter((e) => e.type === '401').length, 1, 'one request, nothing signed');
    await rejectsWithCommFailure(t.set(0));
    assert.equal(t.keys() + sent(t).length, 0);
});

test('a password file that is a folder, far too large or unreadable: said in plain words, never opened, nothing reaches the projector', async () => {
    const folder = path.join(secretsDir, 'a-folder');
    fs.mkdirSync(folder);
    const large = secretFile('large', 'x'.repeat(5000));
    const cases = [[folder, 'is not a plain file'], [large, 'is too large to be a password or key file']];
    if (process.getuid && process.getuid() !== 0) { cases.push([secretFile('locked', `${WEB_PW}\n`, 0o000), 'cannot be read (EACCES)']); }
    for (const [file, words] of cases) {
        const t = await rig({ code: '01', config: { passwordFile: file } });
        assert.ok(t.has(`the web control password file ${file} ${words}`), words);
        assert.equal(t.home(), 'no response');
        await rejectsWithCommFailure(t.set(0));
        await t.advance(600);
        assert.equal(t.projector.events.length, 0, words);
        assert.equal(t.count(words), 1, 'said once');
        t.stop();
    }
});

test('an answer cut off part-way counts as not answering: said once, nothing pressed, and the next read recovers', async () => {
    const t = await rig({ code: '01' });
    t.projector.cutNext = 1;
    await t.advance(15);
    assert.equal(t.home(), 'no response');
    assert.equal(t.count('the answer was cut off part-way'), 1);
    assert.equal(t.keys() + sent(t).length, 0);
    await t.advance(60);
    assert.equal(t.home(), 1);
    assert.ok(t.has('the projector is answering again'));
});

test('an answer far longer than a projector answer is dropped unread: No Response, nothing pressed', async () => {
    const t = await rig({ code: '01' });
    t.projector.floodNext = 1;
    await t.advance(15);
    assert.equal(t.home(), 'no response');
    assert.ok(t.has('the answer was far longer than a projector answer'));
    await rejectsWithCommFailure(t.set(0));
    assert.equal(t.keys() + sent(t).length, 0);
    await t.advance(15);
    assert.equal(t.home(), 1);
});

test('Hue answers that are not a list of lights, or far too long, block On with a reason', async () => {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url.endsWith('/not-a-list')) { res.end('{"data":{"on":false}}'); }
        else if (req.url.endsWith('/null')) { res.end('null'); }
        else if (req.url.endsWith('/long')) { res.end(JSON.stringify({ data: [{ id: 'x'.repeat(5000) }] })); }
        else { res.end(JSON.stringify({ data: [null, 7, ...lightsAre(false, false)] })); }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const guard = new HueGuard({ host: '127.0.0.1', port: server.address().port, timeoutMs: 2000, maxAnswerChars: 2000, keySecret: { read: () => HUE_KEY }, lights: ['L1'], delayMs: 1000 }, undefined, plainConnect);
        await assert.rejects(guard.get('not-a-list'), /without a list of lights/);
        await assert.rejects(guard.get('null'), /without a list of lights/);
        await assert.rejects(guard.get('long'), /more than a light list could hold/);
        assert.equal((await guard.get('light')).length, 3, 'entries that are not lights are left out');
        assert.deepEqual(await guard.check(), { ok: true, reason: 'Light A (L1) is off' });
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test('config: whole numbers only for the port and the intervals, plain sign-in names, a plain Hue address', async () => {
    const s = readSettings({ host: 'projector.example', port: 80.5, pollOnSeconds: 7.5, commandWaitSeconds: NaN, user: 'EPSON "WEB"', keyUser: 'a\r\nX-Injected: 1' }, '/h');
    assert.deepEqual([s.port, s.poll.onMs, s.commandWaitMs, s.user, s.keyUser], [80, 15000, 120000, 'EPSONWEB', 'EPSONWEB']);
    assert.equal(s.errors.length, 5);
    assert.ok(s.errors.some((e) => e.startsWith('"port" must be a whole number (found a number); using 80')));
    assert.ok(s.errors.some((e) => e.startsWith('"keyUser" must be a sign-in name with no spaces or quotes')));
    assert.ok(s.errors.every((e) => !/[\r\n]/.test(e)), 'an error line stays one line');
    const guarded = readSettings({ host: 'projector.example', onGuard: { ...GUARD, hueHost: 'https://bridge.example/' } }, '/h');
    assert.ok(guarded.guard.problem.includes('"onGuard.hueHost" must be the bridge\'s address only'));
    assert.equal(readSettings({ host: 'projector.example', onGuard: { ...GUARD, hueHost: 'bridge.example' } }, '/h').guard.problem, undefined);
    assert.equal(readSettings({ host: 'a'.repeat(254) }, '/h').host, undefined);
});

test('text from outside cannot break a log line: a name typed in Home and a Hue light name with line breaks', async () => {
    assert.equal(plain('one\r\ntwo\u001b[31m three\u2028four'), 'one two [31m three four');
    assert.equal(plain('x'.repeat(200)).length, 83);
    const lights = [{ id: 'L1', id_v1: '/lights/1', metadata: { name: 'Light\n[1/1/2026] Projector: turned off' }, on: { on: true } }];
    const t = await rig({ code: '04', config: { onGuard: { ...GUARD, lights: ['L1'] } }, hue: { lights } });
    const { Characteristic } = t.api.hap;
    t.platform.tv.chars.get(Characteristic.ConfiguredName).set('Projector\nProjector: turned on with PWR ON');
    await t.set(1);
    await t.advance(10);
    assert.ok(t.has('renamed in Home to "Projector Projector: turned on with PWR ON"'));
    assert.ok(t.has('On ignored: Light [1/1/2026] Projector: turned off (L1) is on'));
    assert.ok(t.logs.every((l) => !/[\r\n]/.test(l)), 'a log line held a line break');
});

test('stopping while an ignored On is about to be shown as Off leaves no timers', async () => {
    const t = await rig({ code: '04', config: { allowOn: false } });
    await t.set(1);
    assert.ok(t.clock.pendingTimers() > 0);
    t.api.events.shutdown();
    assert.equal(t.clock.pendingTimers(), 0);
});

// ---- the read a press relies on, lost answers, blocked Ons, one-press Off, the pinned Hue certificate -------------
test('a slow power key page (4.5 s to ask for sign-in, 4.5 s to answer): the press still follows a read no older than 5 s', async () => {
    const t = await rig({ code: '04', config: { powerMethod: 'key' } });
    t.projector.slowKeyNext = [4500, 4500];
    await t.set(1);
    await t.advance(60);
    assert.ok(t.has('signing in took too long for the last read to still count; nothing sent, reading the state again'));
    assert.equal(t.keys(), 1);
    assert.equal(t.projector.code, '01');
    const key = t.projector.keys()[0];
    const read = t.projector.events.filter((e) => e.type === 'read' && e.at <= key.at).pop();
    assert.ok(key.at - read.at <= TIMING.FRESH_READ_MS, `the press came ${key.at - read.at} ms after the last read`);
});

test('a power key page that never answers in time: nothing is pressed late, the request stops', async () => {
    const t = await rig({ code: '04', config: { powerMethod: 'key' } });
    t.projector.slowKeyNext = [4500, 6000, 6000];
    await t.set(1);
    await t.advance(60);
    assert.equal(t.keys(), 0, 'a held press was carried out after its read went stale');
    assert.ok(t.has('On stopped: no answer within'));
    assert.equal(t.projector.code, '04');
});

test('a press sent with 2.5 s left on its read is dropped at the 5 s mark, not carried out 6.5 s after the read', async () => {
    const t = await rig({ code: '04', config: { powerMethod: 'key' } });
    t.projector.slowKeyNext = [2500, 4000];
    await t.set(1);
    await t.advance(60);
    assert.equal(t.keys(), 0, 'a held press was carried out after its read went stale');
    assert.ok(t.has('On stopped: no answer within 2.5 s'));
    assert.equal(t.projector.code, '04');
});

test('PWR OFF arrives but its answer is lost, and the state shows it late: the power key is never tried', async () => {
    const t = await rig({ code: '01', mock: { commands: 'supported', lagMs: 8000 } });
    t.projector.loseAnswerNext = 1;
    await t.set(0);
    await t.advance(60);
    assert.deepEqual(sent(t), ['PWR OFF']);
    assert.equal(t.keys(), 0, 'the toggle key followed a command that may have worked');
    assert.ok(t.has('PWR OFF got no usable answer'));
    assert.ok(['03', '04'].includes(t.projector.code));
    assert.equal(t.home(), 0);
});

test('PWR ON whose answer is lost: no key press, the projector warms up once', async () => {
    const t = await rig({ code: '04', mock: { commands: 'supported', lagMs: 8000 } });
    t.projector.loseAnswerNext = 1;
    await t.set(1);
    await t.advance(90);
    assert.deepEqual(sent(t), ['PWR ON']);
    assert.equal(t.keys(), 0);
    assert.equal(t.projector.code, '01');
});

test('an On that is ignored ("allowOn" false) does not cancel an Off waiting for warm-up', async () => {
    const t = await rig({ code: '02', mock: { commands: 'supported' }, config: { allowOn: false } });
    t.clock.setTimeout(() => t.projector.setCode('01'), 20000);
    await t.set(0);
    await t.advance(5);
    await t.set(1);
    await t.advance(60);
    assert.ok(t.has('On request ignored: "allowOn" is false'));
    assert.deepEqual(sent(t), ['PWR OFF'], 'the waiting Off was dropped');
    assert.ok(['03', '04'].includes(t.projector.code));
});

test('an On that the guard refuses does not cancel a waiting Off; an On that the guard allows replaces it', async () => {
    const refused = await rig({ code: '02', mock: { commands: 'supported' }, config: { onGuard: GUARD }, hue: { lights: lightsAre(true, true) } });
    refused.clock.setTimeout(() => refused.projector.setCode('01'), 20000);
    await refused.set(0);
    await refused.advance(2);
    await refused.set(1);
    await refused.advance(60);
    assert.ok(refused.has('are on, so On is not sent (most likely a blanket "turn everything on"); the Off that was waiting stays'));
    assert.deepEqual(sent(refused), ['PWR OFF'], 'the waiting Off was dropped');
    assert.equal(refused.home(), 0);
    refused.stop();
    const allowed = await rig({ code: '02', mock: { commands: 'supported' }, config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false) } });
    allowed.clock.setTimeout(() => allowed.projector.setCode('01'), 20000);
    await allowed.set(0);
    await allowed.advance(2);
    await allowed.set(1);
    await allowed.advance(60);
    assert.deepEqual(sent(allowed), []);
    assert.equal(allowed.projector.code, '01');
    assert.equal(allowed.home(), 1);
});

test('by default a key Off is one press: no second press on a projector that asks "power off?", and the log says what to set', async () => {
    const t = await rig({ code: '01', config: { powerMethod: 'key', keyOffConfirm: false } });
    await t.set(0);
    await t.advance(60);
    assert.equal(t.keys(), 1, 'a second press was sent without being asked for');
    assert.ok(t.has('one press of the power key did not turn it off'));
    assert.ok(t.has('set "keyOffConfirm" to true'));
    assert.ok(t.has('gave up on Off: the power key did not work'));
    assert.equal(t.projector.code, '01');
    assert.equal(t.home(), 1);
});

test('by default a projector that turns off on one press but shows it 3 s late gets exactly one press', async () => {
    const t = await rig({ code: '01', mock: { singlePressOff: true, lagMs: 3000 }, config: { powerMethod: 'key', keyOffConfirm: false } });
    await t.set(0);
    await t.advance(60);
    assert.equal(t.keys(), 1);
    assert.ok(t.has('turned off with one press of the power key'));
    assert.ok(['03', '04'].includes(t.projector.code));
    assert.equal(readSettings({ host: 'projector.example' }, '/h').keyOffConfirm, false);
    assert.equal(readSettings({ host: 'projector.example', keyOffConfirm: 'true' }, '/h').keyOffConfirm, false, 'a wrong type is the safe side');
});

test('once PWR OFF has worked, a later failure of it does not bring in the power key (unless "offKeyFallback" is on)', async () => {
    const t = await rig({ code: '01', mock: { commands: 'supported' }, config: { offKeyFallback: false } });
    await t.set(0);
    await t.advance(60);
    assert.ok(t.has('remembering that the explicit command works for Off'));
    t.projector.setCode('01');
    t.projector.commands = 'err';
    await t.advance(60);
    await t.set(0);
    await t.advance(60);
    assert.equal(t.keys(), 0, 'the toggle key was used although the command had worked before');
    assert.ok(t.has('gave up on Off: the explicit command did not work'));
    assert.equal(t.home(), 1);
    assert.equal(readSettings({ host: 'projector.example' }, '/h').offKeyFallback, false);
});

test('the Hue bridge certificate is pinned on first use: a different certificate later gets no key and blocks On, until the pin is removed', async () => {
    const seenKeys = [];
    const bridge = (pair, port = 0) => new Promise((resolve) => {
        const server = https.createServer({ key: pair.key, cert: pair.cert }, (req, res) => {
            seenKeys.push(req.headers['hue-application-key']);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: lightsAre(false, false) }));
        });
        server.listen(port, '127.0.0.1', () => resolve(server));
    });
    const close = (server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
    const first = selfSigned();
    const notes = [];
    let pin = null;
    const pins = { get: () => pin, set: (value) => { pin = value; } };
    let server = await bridge(first);
    const { port } = server.address();
    const guard = new HueGuard({ host: '127.0.0.1', port, timeoutMs: 3000, keySecret: { read: () => HUE_KEY }, lights: ['L1'], delayMs: 1000, pins, note: (text) => notes.push(text) });
    try {
        assert.deepEqual(await guard.check(), { ok: true, reason: 'Light A (L1) is off' });
        assert.deepEqual(pin, { host: '127.0.0.1', sha256: first.sha256 });
        assert.equal(notes.length, 1);
        assert.ok(notes[0].startsWith('pinned the certificate of the Hue bridge at 127.0.0.1'));
        assert.equal((await guard.check()).ok, true, 'the same certificate is accepted again');
        assert.equal(notes.length, 1, 'pinned once');
        assert.deepEqual(seenKeys, [HUE_KEY, HUE_KEY]);
        await close(server);
        server = await bridge(selfSigned(), port);          // something else now answers at the bridge's address
        const verdict = await guard.check();
        assert.equal(verdict.ok, false);
        assert.ok(verdict.reason.startsWith('the Hue bridge at 127.0.0.1 shows a different certificate from the one pinned on first use, so the Hue key was not sent and On is blocked'), verdict.reason);
        assert.ok(verdict.reason.includes('remove "huePin"'));
        assert.equal(seenKeys.length, 2, 'the key was sent to a bridge with another certificate');
        assert.equal(pin.sha256, first.sha256, 'the pin was replaced by itself');
        pin = null;                                           // the documented reset
        assert.equal((await guard.check()).ok, true);
        assert.equal(seenKeys.length, 3);
        assert.notEqual(pin.sha256, first.sha256);
    } finally {
        await close(server);
    }
});

test('the pin lives in the state file beside the waiting request, survives saves and a restart, and a pin for another address is not used', async () => {
    const first = await rig({ code: '02', config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false) } });
    const { pins } = first.platform.controller.guard;
    assert.equal(pins.get(), null);
    pins.set({ host: '127.0.0.1', sha256: 'b'.repeat(64) });
    await first.set(0);                                        // a waiting Off is saved to the same file
    const saved = JSON.parse(fs.readFileSync(stateFile(first), 'utf8'));
    assert.deepEqual(saved.huePin, { host: '127.0.0.1', sha256: 'b'.repeat(64) });
    assert.equal(saved.pending.want, 'off');
    first.stop();
    const second = await rig({ shared: first, config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false) } });
    assert.deepEqual(second.platform.controller.guard.pins.get(), { host: '127.0.0.1', sha256: 'b'.repeat(64) });
    const moved = new HueGuard({ host: 'other.example', keySecret: { read: () => HUE_KEY }, lights: ['L1'], delayMs: 1000, pins: second.platform.controller.guard.pins });
    assert.equal(moved.pinProblem('c'.repeat(64)), undefined, 'a new address starts with its own first use');
    assert.deepEqual(second.platform.controller.guard.pins.get(), { host: 'other.example', sha256: 'c'.repeat(64) });
    fs.writeFileSync(stateFile(second), JSON.stringify({ huePin: { host: 'x', sha256: 'not-a-fingerprint' } }));
    const third = await rig({ shared: first, config: { onGuard: GUARD }, hue: { lights: lightsAre(false, false) } });
    assert.equal(third.platform.controller.guard.pins.get(), null, 'a damaged pin is no pin');
});

test('a config value never reaches the log: an address pasted with a sign-in in it, text where a switch belongs', async () => {
    // Put together here so no address with a sign-in in it sits in this file as one piece of text.
    const withSignIn = (scheme, user, host) => `${scheme}://${user}:pasted-pw-1${'@'}${host}`;
    const pasted = withSignIn('http', 'admin', 'projector.example/');
    const s = readSettings({ host: pasted, user: 'admin pasted-pw-1', dryRun: 'pasted-pw-1', powerMethod: 'pasted-pw-1', port: 'pasted-pw-1', passwordFile: 7, onGuard: { hueHost: withSignIn('https', 'k', 'bridge.example'), hueKeyFile: 9, lights: [{ key: 'pasted-pw-1' }], delaySeconds: 'pasted-pw-1' } }, '/h');
    assert.ok(s.errors.length >= 8);
    assert.ok(s.errors.every((e) => !/pasted|admin|projector\.example|bridge\.example/.test(e)), s.errors.join(' | '));
    assert.ok(s.errors.some((e) => e.startsWith('"host" must be the projector\'s address only, an IPv4 address or a host name')));
    const t = await rig({ code: '04', config: { host: pasted, accessoryId: 5 } });
    assert.equal(t.api.published.length, 0);
    assert.ok(t.logs.length > 0);
    assert.ok(t.logs.every((l) => !/pasted|admin:/.test(l)), 'a config value was logged');
});

test('a projector that names a new realm in every challenge cannot make the list of sign-in sessions grow', async () => {
    const t = await rig({ code: '01', mock: { rotateRealm: true } });
    await t.advance(7200);
    assert.ok(t.projector.realms >= 20, `${t.projector.realms} challenges`);
    assert.ok(t.platform.client.sessions.sessions.size <= 1, `${t.platform.client.sessions.sessions.size} sessions kept`);
    assert.equal(t.home(), 'no response');
    assert.equal(t.keys() + sent(t).length, 0);
    const sessions = new DigestSessions();
    for (let i = 0; i < 50; i += 1) { sessions.remember({ realm: `r${i}`, nonce: 'n' }, 'u'); }
    assert.equal(sessions.sessions.size, 8, 'the list is capped whatever the caller does');
    assert.ok(sessions.sessions.has(DigestSessions.key('r49', 'u')), 'the newest are the ones kept');
});

test('no password, Authorization header, nonce or Hue key in any log line', async () => {
    const text = allLogs.join('\n');
    for (const secret of [WEB_PW, REMOTE_PW, HUE_KEY, 'not-it-1', 'nope-555', 'nope-666']) { assert.ok(!text.includes(secret), 'a secret was logged'); }
    assert.ok(!/Digest |Authorization|nonce|response=/i.test(text), 'digest material was logged');
});

// ---- runner -----------------------------------------------------------------------------------------------------
(async () => {
    let passed = 0;
    for (const { name, fn } of tests) {
        rigs.length = 0;
        try {
            await fn();
            rigs.forEach((t) => assertPressesWereSafe(t.projector));
            passed += 1;
            console.log('  ok  ', name);
        } catch (error) {
            process.exitCode = 1;
            console.log('  FAIL', name, '\n      ', error.stack || error.message);
        }
        for (const t of rigs) {
            t.stop();
            await t.projector.close().catch(() => {});
        }
    }
    console.log(`\n${passed} of ${tests.length} checks passed in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    process.exit(process.exitCode ?? 0);
})();
