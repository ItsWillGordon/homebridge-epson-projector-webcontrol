// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// HTTP Digest sign-in (RFC 7616, MD5 with qop "auth", the form the projector asks for; checked in the tests against
// the worked example in RFC 2617). One session per realm and user, so two pages in different realms (or with
// different accounts) never share a nonce or a counter.
const crypto = require('node:crypto');

const md5 = (text) => crypto.createHash('md5').update(text).digest('hex');

// Returns the challenge's parameters, or null when it is not a Digest challenge with a realm and a nonce.
function parseChallenge(header) {
    const text = String(header || '');
    if (!/^\s*Digest\s/i.test(text)) { return null; }
    const params = {};
    const re = /(\w+)=(?:"([^"]*)"|([^\s,]+))/g;
    let match;
    while ((match = re.exec(text.replace(/^\s*Digest\s+/i, '')))) {
        params[match[1].toLowerCase()] = match[2] !== undefined ? match[2] : match[3];
    }
    return params.nonce && params.realm !== undefined ? params : null;
}

// Only MD5 with qop "auth". A challenge with no qop at all (the 1997 form of Digest) is not supported: signing it
// as if it had asked for "auth" would be refused and then look like a wrong password.
function supports(challenge) {
    const algorithm = String(challenge.algorithm || 'MD5').toUpperCase();
    const qops = String(challenge.qop || '').split(',').map((q) => q.trim().toLowerCase());
    return algorithm === 'MD5' && qops.includes('auth');
}

const MAX_SESSIONS = 8;   // two pages and two accounts need four at most

class DigestSessions {
    constructor() {
        this.sessions = new Map();
    }

    static key(realm, user) {
        return `${realm}\n${user}`;
    }

    // The newest sessions are kept. A device that names a new realm on every answer cannot make the list grow.
    remember(challenge, user) {
        const key = DigestSessions.key(challenge.realm, user);
        this.sessions.delete(key);
        this.sessions.set(key, { challenge, count: 0 });
        while (this.sessions.size > MAX_SESSIONS) { this.sessions.delete(this.sessions.keys().next().value); }
    }

    forget(realm, user) {
        this.sessions.delete(DigestSessions.key(realm, user));
    }

    // The Authorization header for one request, or undefined when there is no challenge for this realm yet.
    // cnonce is random; the tests pass a fixed one to compare with a published example.
    header({ realm, user, password, method, uri, cnonce = crypto.randomBytes(8).toString('hex') }) {
        const session = this.sessions.get(DigestSessions.key(realm, user));
        if (!session) { return undefined; }
        const { challenge } = session;
        session.count += 1;
        const nc = session.count.toString(16).padStart(8, '0');
        const ha1 = md5(`${user}:${challenge.realm}:${password}`);
        const ha2 = md5(`${method}:${uri}`);
        const response = md5(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:auth:${ha2}`);
        const parts = [
            `username="${user}"`, `realm="${challenge.realm}"`, `nonce="${challenge.nonce}"`, `uri="${uri}"`,
            'algorithm=MD5', `response="${response}"`, 'qop=auth', `nc=${nc}`, `cnonce="${cnonce}"`,
        ];
        if (challenge.opaque) { parts.push(`opaque="${challenge.opaque}"`); }
        return `Digest ${parts.join(', ')}`;
    }
}

module.exports = { parseChallenge, supports, DigestSessions };
