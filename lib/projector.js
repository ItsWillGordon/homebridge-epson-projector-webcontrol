// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// The projector's web control over HTTP (port 80) with Digest sign-in. Two pages are used:
//   status page  /cgi-bin/json_query?jsoncallback=PWR?        answers the power code (read only)
//                /cgi-bin/json_query?jsoncallback=PWR%20OFF   the explicit ESC/VP21 commands PWR OFF / PWR ON, the
//                                                             request form used by IrateNinja/homebridge-epson-projector
//   power key    /cgi-bin/directsend?KEY=3B                    presses the power key, exactly like the remote
// Each page has its own sign-in (user and password file): the status page EPSONWEB with the Web Control Password,
// the power key page EPSONREMOTE with the Remote Password (the manual puts the remote-control page behind that
// second account). If a page refuses its own sign-in and the other page's sign-in differs, that other sign-in is
// tried once, at the next attempt, and whichever works is kept for that page. After any refusal a page is left
// alone for REFUSED_PAUSE_MS, so repeated refusals cost at most 2 requests (challenge + one signed try) per page per
// 5 minutes. No password, nonce or Authorization header is ever logged; only user names and realms.
// Requests go out one at a time: a new one starts only when the last one has finished. Every request has a time
// limit for the whole exchange, and an answer is read only up to MAX_ANSWER_CHARS.
const http = require('node:http');
const { parseChallenge, supports, DigestSessions } = require('./digest');
const { SecretMissingError } = require('./secrets');
const { plain } = require('./text');

const STATUS_PATH = '/cgi-bin/json_query?jsoncallback=PWR?';
const KEY_PATH = '/cgi-bin/directsend?KEY=3B';
const REFERER_PATH = '/cgi-bin/webconf';
const REFUSED_PAUSE_MS = 5 * 60 * 1000;
const MAX_ANSWER_CHARS = 64 * 1024;   // a power answer is a few dozen characters
const MIN_SEND_BUDGET_MS = 2000;      // a command or key press is not sent with less than this left before its deadline

// kind: 'no-password' | 'refused' | 'unreachable' | 'unknown' (answered, but not with a power code) | 'dry-run'
//       | 'stale' (a command or key press was NOT sent: the read it relied on would have been too old)
class ProjectorError extends Error {
    constructor(kind, message) {
        super(message);
        this.kind = kind;
    }
}

// The "feature" object of a json_query answer (JSON, possibly wrapped as JSONP), or undefined.
function featureOf(body) {
    const text = String(body || '');
    try { return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)).projector.feature; }
    catch { return undefined; }
}

// The power code from the status page's answer.
function parsePowerReply(body) {
    const feature = featureOf(body);
    const reply = feature && feature.reply;
    if (typeof reply !== 'string' || !/^[0-9A-F]{2}$/i.test(reply)) {
        throw new ProjectorError('unknown', 'the power answer could not be read');
    }
    return reply.toUpperCase();
}

// Whether the projector accepted an explicit command. ESC/VP21 answers "ERR" to a command it cannot carry out;
// the web form may also flag "error": true. Anything unreadable counts as not accepted. Acceptance alone proves
// little: the caller confirms by reading the power state afterwards.
function parseCommandReply(body) {
    const feature = featureOf(body);
    if (!feature) { return { accepted: false, detail: 'the answer could not be read' }; }
    if (feature.error === true || String(feature.reply).toUpperCase() === 'ERR') { return { accepted: false, detail: 'the projector answered ERR' }; }
    return { accepted: true };
}

const commandPath = (command) => `/cgi-bin/json_query?jsoncallback=${encodeURIComponent(command)}`;

class ProjectorClient {
    constructor({ host, port, clock, log, label, timeoutMs, dryRun, status, key }) {
        this.host = host;
        this.port = port;
        this.clock = clock;
        this.log = log;
        this.label = label;
        this.timeoutMs = timeoutMs;
        this.dryRun = dryRun;
        // identities[0] is the page's own sign-in; identities[1] (when it differs) the other page's. use: the one in use.
        const page = (name, path, own, other) => ({
            name, path, realm: undefined, use: 0, closedUntil: 0, refusal: undefined,
            identities: own.user === other.user && own.secret === other.secret ? [own] : [own, other],
        });
        this.pages = {
            status: page('status page', STATUS_PATH, status, key),
            key: page('power key page', KEY_PATH, key, status),
        };
        this.sessions = new DigestSessions();
        this.queue = Promise.resolve();
        this.inFlight = 0;
    }

    readPower() {
        return this.oneAtATime(async () => parsePowerReply((await this.fetch(this.pages.status)).body));
    }

    // deadline (monotonic ms): the moment the state read that allows this press stops counting as fresh. The request
    // is not sent with less than MIN_SEND_BUDGET_MS left (kind 'stale', nothing sent), and it is dropped at the
    // deadline, so a slow sign-in or a slow answer can never put a press behind an old read.
    pressPowerKey(deadline) {
        if (this.dryRun) {
            return Promise.reject(new ProjectorError('dry-run', 'dry run: the power key is never pressed'));
        }
        return this.oneAtATime(() => this.fetch(this.pages.key, this.pages.key.path, deadline));
    }

    // "PWR OFF" or "PWR ON" through the status page (same account). Resolves { accepted, detail }; an HTTP error
    // status counts as not accepted (the model may simply not offer the command); sign-in and network problems throw.
    // deadline: as for pressPowerKey.
    sendPowerCommand(command, deadline) {
        if (this.dryRun) {
            return Promise.reject(new ProjectorError('dry-run', 'dry run: no command is ever sent'));
        }
        return this.oneAtATime(async () => {
            let res;
            try { res = await this.fetch(this.pages.status, commandPath(command), deadline); }
            catch (error) {
                if (error.kind === 'unknown') { return { accepted: false, detail: error.message }; }
                throw error;
            }
            return parseCommandReply(res.body);
        });
    }

    oneAtATime(task) {
        const run = this.queue.then(task, task);
        this.queue = run.catch(() => {});
        return run;
    }

    async fetch(page, path = page.path, deadline = undefined) {
        // After a refusal the page is not asked again for REFUSED_PAUSE_MS: the same refusal is reported, no request.
        if (this.clock.mono() < page.closedUntil) { throw new ProjectorError('refused', page.refusal); }
        const who = page.identities[page.use];
        let password;
        try { password = who.secret.read(); }
        catch (error) {
            if (error instanceof SecretMissingError) { throw new ProjectorError('no-password', error.message); }
            throw error;
        }
        let res;
        try { res = await this.signedGet(page, who, path, password, deadline); }
        catch (error) {
            if (error.kind === 'refused') { this.pauseAfterRefusal(page, who, error); }
            throw error;
        }
        if (page.use !== 0 && page.announced !== page.use) {
            page.announced = page.use;
            this.log.warn(`${this.label}: the ${page.name} accepted user ${who.user} (user ${page.identities[0].user} was refused); it signs in as ${who.user} from now on. Correct the config so a restart does not repeat the refusal`);
        }
        if (res.status === 200) { return res; }
        if (res.status === 403) {
            throw new ProjectorError('unknown', `the ${page.name} answered 403 (forbidden); the Referer header may need changing`);
        }
        throw new ProjectorError('unknown', `the ${page.name} answered ${res.status}`);
    }

    // GET with Digest sign-in: send with the current session if there is one; on a 401 take the new challenge and
    // try once more. A refusal of a request signed with a challenge from this attempt, unless it only says the nonce
    // expired ("stale"), means the user or password is wrong. A request signed with an earlier attempt's nonce may be
    // refused only because the projector dropped that nonce (a restart, or a nonce lifetime answered without
    // "stale"), so it is signed once more with the new challenge before anything counts as a refusal.
    // At most 2 requests per attempt.
    async signedGet(page, who, path, password, deadline) {
        const authorize = () => this.sessions.header({ realm: page.realm, user: who.user, password, method: 'GET', uri: path });
        let sent = page.realm === undefined ? undefined : authorize();
        let earlierNonce = sent !== undefined;
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const res = await this.send(path, sent, deadline);
            if (res.status !== 401) { return res; }
            const challenge = parseChallenge(res.headers['www-authenticate']);
            if (!challenge || !supports(challenge)) {
                throw new ProjectorError('refused', `the ${page.name} asked for a kind of sign-in this plugin does not support`);
            }
            this.noteRealm(page, who, challenge.realm);
            if (sent && !earlierNonce && !/^true$/i.test(challenge.stale || '')) {
                this.sessions.forget(challenge.realm, who.user);
                const error = new ProjectorError('refused', `the ${page.name} refused user ${who.user} for realm "${plain(challenge.realm)}"`);
                error.signIn = true;
                throw error;
            }
            this.sessions.remember(challenge, who.user);
            sent = authorize();
            earlierNonce = false;
        }
        throw new ProjectorError('refused', `the ${page.name} kept asking for a new sign-in`);
    }

    // Logged on the first 401 from each page and whenever the realm changes: this line shows whether the power key
    // page shares the status page's account.
    // A page that changes its realm leaves no session behind under the old one.
    noteRealm(page, who, realm) {
        if (page.realm === realm) { return; }
        if (page.realm !== undefined) {
            for (const identity of page.identities) { this.sessions.forget(page.realm, identity.user); }
        }
        page.realm = realm;
        this.log.info(`${this.label}: the ${page.name} asks for sign-in to realm "${plain(realm)}" (signing in as ${who.user})`);
    }

    // A refused sign-in: the page rests for REFUSED_PAUSE_MS; if the other page's sign-in differs, the next attempt
    // uses it (once; if that is refused too, the next attempt goes back to the page's own, and so on).
    pauseAfterRefusal(page, who, error) {
        page.closedUntil = this.clock.mono() + REFUSED_PAUSE_MS;
        page.refusal = error.message;
        if (!error.signIn || page.identities.length < 2) { return; }
        page.use = 1 - page.use;
        const next = page.identities[page.use];
        this.log.info(`${this.label}: the ${page.name} refused user ${who.user}; the next try (in ${REFUSED_PAUSE_MS / 60000} min) signs in as ${next.user}, the ${page === this.pages.status ? 'power key page' : 'status page'}'s sign-in`);
    }

    send(path, authorization, deadline) {
        let timeoutMs = this.timeoutMs;
        if (deadline !== undefined) {
            const left = deadline - this.clock.mono();
            if (left < MIN_SEND_BUDGET_MS) {
                return Promise.reject(new ProjectorError('stale', 'the last state read would be too old by the time this request arrived; not sent'));
            }
            timeoutMs = Math.min(timeoutMs, left);
        }
        const headers = { Referer: `http://${this.host}${REFERER_PATH}`, Connection: 'close' };
        if (authorization) { headers.Authorization = authorization; }
        this.inFlight += 1;
        return new Promise((resolve, reject) => {
            const cutOff = () => reject(new ProjectorError('unreachable', 'the answer was cut off part-way'));
            const req = http.request({ host: this.host, port: this.port, path, method: 'GET', headers, agent: false }, (res) => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => {
                    body += chunk;
                    if (body.length > MAX_ANSWER_CHARS) { giveUp(new ProjectorError('unknown', 'the answer was far longer than a projector answer')); }
                });
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
                res.on('error', cutOff);
                res.on('close', () => { if (!res.complete) { cutOff(); } });
            });
            // The first reason given is the one reported; closing the connection afterwards changes nothing.
            const giveUp = (error) => {
                reject(error);
                req.destroy();
            };
            const timer = this.clock.setTimeout(() => {
                giveUp(new ProjectorError('unreachable', `no answer within ${Math.round(timeoutMs / 100) / 10} s`));
            }, timeoutMs);
            req.on('error', (error) => reject(error instanceof ProjectorError ? error : new ProjectorError('unreachable', `could not connect (${error.code || error.message})`)));
            req.on('close', () => this.clock.clearTimeout(timer));
            req.end();
        }).finally(() => { this.inFlight -= 1; });
    }
}

module.exports = { ProjectorClient, ProjectorError, parsePowerReply, parseCommandReply, REFUSED_PAUSE_MS };
