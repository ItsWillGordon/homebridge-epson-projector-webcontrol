// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// The blanket-command guard for On. A film scene turns the room's main lights off; "Hey Siri, turn everything on"
// turns them on. So a few seconds after an On request, On is honoured only if every listed Philips Hue light is
// off. Anything that stops the check (bridge not answering, a light not found, an incomplete config) blocks On:
// the safe side, because the projector's own Auto Power On still works.
//
// The bridge is reached over TLS. Its certificate is signed by Hue's own authority for the bridge's id, not for its
// address, so the usual check does not apply. The certificate is pinned on first use instead: its SHA-256
// fingerprint is saved the first time, and from then on the key is sent only to a bridge showing that certificate.
const crypto = require('node:crypto');
const http = require('node:http');
const tls = require('node:tls');
const { plain } = require('./text');

const TIMEOUT_MS = 5000;   // a whole request (connect, answer, last byte) gets this long, then it is dropped
const MAX_ANSWER_CHARS = 4 * 1024 * 1024;   // a light list is a few kB per light; anything larger is dropped unread

// Unless the bridge says plainly that the light is off, it counts as on.
function isLit(light) {
    return !(light.on && light.on.on === false);
}

// A light is given by its v2 id (a UUID), its v1 number ("1" or "/lights/1"), or its name. Ids survive a rename.
function matches(light, wanted) {
    return light.id === wanted || light.id_v1 === wanted || light.id_v1 === `/lights/${wanted}` || (light.metadata && light.metadata.name === wanted);
}

// For the log: the light's current name, with the id it was given by if that differs.
function nameOf({ wanted, light }) {
    const name = light.metadata && typeof light.metadata.name === 'string' ? plain(light.metadata.name) : undefined;
    return name && name !== wanted ? `${name} (${wanted})` : wanted;
}

function listNames(names) {
    return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
}

// Opens the TLS connection without sending anything. ready resolves with the certificate's SHA-256 fingerprint
// (hex) once the handshake is done. Replaceable for tests.
function tlsConnect(host, port = 443) {
    const socket = tls.connect({ host, port, rejectUnauthorized: false });
    const ready = new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.once('secureConnect', () => {
            const certificate = socket.getPeerCertificate();
            if (!certificate || !certificate.raw) { reject(new Error('bridge showed no certificate')); return; }
            resolve(crypto.createHash('sha256').update(certificate.raw).digest('hex'));
        });
    });
    return { socket, ready };
}

class HueGuard {
    // settings: { host, keySecret, lights, delayMs, problem, pins, note }; port, timeoutMs and maxAnswerChars only for
    // tests. pins: { get(), set(pin) } keeps { host, sha256 } across restarts (the state file); note(text) logs.
    // request(path) and connect(host, port) are replaceable for tests.
    constructor(settings, request, connect = tlsConnect) {
        this.host = settings.host;
        this.port = settings.port;
        this.timeoutMs = settings.timeoutMs || TIMEOUT_MS;
        this.maxAnswerChars = settings.maxAnswerChars || MAX_ANSWER_CHARS;
        this.keySecret = settings.keySecret;
        this.lights = settings.lights;
        this.delayMs = settings.delayMs;
        this.problem = settings.problem;
        this.pins = settings.pins || { pin: null, get() { return this.pin; }, set(pin) { this.pin = pin; } };
        this.note = settings.note || (() => {});
        this.connect = connect;
        this.request = request || ((path) => this.get(path));
    }

    describe() {
        return this.lights.length > 0 ? listNames(this.lights) : 'the "onGuard" lights';
    }

    // { ok, reason } in plain words.
    async check() {
        if (this.problem) { return { ok: false, reason: this.problem }; }
        let lights;
        try { lights = await this.request('light'); }
        catch (error) {
            return { ok: false, reason: error.pinMismatch ? error.message : `the Hue bridge could not be read (${error.message})` };
        }
        const found = this.lights.map((wanted) => ({ wanted, light: lights.find((l) => matches(l, wanted)) }));
        const missing = found.filter((f) => !f.light).map((f) => `"${f.wanted}"`);
        if (missing.length > 0) { return { ok: false, reason: `the Hue bridge has no light ${listNames(missing)}` }; }
        const lit = found.filter((f) => isLit(f.light)).map((f) => nameOf(f));
        if (lit.length > 0) {
            return { ok: false, reason: `${listNames(lit)} ${lit.length > 1 ? 'are' : 'is'} on, so On is not sent (most likely a blanket "turn everything on")` };
        }
        return { ok: true, reason: `${listNames(found.map(nameOf))} ${found.length > 1 ? 'are' : 'is'} off` };
    }

    // The error for a certificate that is not the pinned one, or undefined when it may be used. The first
    // certificate seen for this address is pinned.
    pinProblem(sha256) {
        const pin = this.pins.get();
        if (!pin || pin.host !== this.host) {
            this.pins.set({ host: this.host, sha256 });
            this.note(`pinned the certificate of the Hue bridge at ${this.host} (SHA-256 ${sha256.slice(0, 16)}...); the Hue key is sent only to a bridge that shows this certificate`);
            return undefined;
        }
        if (pin.sha256 === sha256) { return undefined; }
        const error = new Error(`the Hue bridge at ${this.host} shows a different certificate from the one pinned on first use, so the Hue key was not sent and On is blocked. If the bridge was replaced or reset, remove "huePin" from the plugin's state file and restart`);
        error.pinMismatch = true;
        return error;
    }

    // One GET on the bridge's local API (v2), answering the list in "data". The key is sent only after the
    // certificate matched the pin.
    // It always settles: a hard timer covers the whole exchange, and an answer cut off part-way (error, abort, or
    // the connection closing before the last byte) rejects instead of waiting for an end that never comes.
    get(path) {
        return new Promise((resolve, reject) => {
            const key = this.keySecret.read();
            const { socket, ready } = this.connect(this.host, this.port);
            let timer;
            // The first reason given is the one reported.
            const giveUp = (error) => {
                clearTimeout(timer);
                reject(error);
                socket.destroy();
            };
            timer = setTimeout(() => giveUp(new Error(`bridge did not answer in ${this.timeoutMs / 1000} s`)), this.timeoutMs);
            timer.unref?.();
            socket.on('error', giveUp);
            ready.then((sha256) => {
                const problem = this.pinProblem(sha256);
                if (problem) { giveUp(problem); return; }
                // The request goes out on the connection that was just checked, and on no other.
                const agent = new http.Agent({ keepAlive: false, maxSockets: 1 });
                agent.createConnection = () => socket;
                const req = http.request({
                    agent,
                    host: this.host,
                    path: `/clip/v2/resource/${path}`,
                    method: 'GET',
                    headers: { 'hue-application-key': key },
                }, (res) => {
                    let text = '';
                    res.setEncoding('utf8');
                    res.on('data', (chunk) => {
                        text += chunk;
                        if (text.length > this.maxAnswerChars) { giveUp(new Error('bridge sent more than a light list could hold')); }
                    });
                    res.on('error', giveUp);
                    res.on('close', () => { if (!res.complete) { giveUp(new Error('bridge closed the connection before the answer was complete')); } });
                    res.on('end', () => {
                        clearTimeout(timer);
                        let json;
                        try { json = JSON.parse(text); }
                        catch { reject(new Error(`bridge answered ${res.statusCode} with no JSON`)); return; }
                        if (res.statusCode !== 200) { reject(new Error(`bridge answered ${res.statusCode}`)); return; }
                        if (!json || !Array.isArray(json.data)) { reject(new Error('bridge answered without a list of lights')); return; }
                        resolve(json.data.filter((light) => light && typeof light === 'object'));
                    });
                });
                req.on('error', giveUp);
                req.end();
            }, giveUp);
        });
    }
}

module.exports = { HueGuard };
