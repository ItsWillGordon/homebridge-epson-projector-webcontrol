// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// The little that must survive a Homebridge restart: a request still waiting for the projector to settle (an Off
// that arrived during warm-up, an On during cool-down), the time of the last key press (so that a restart straight
// after a press cannot land a press on an open "power off?" prompt), and which way (explicit command or power key)
// last worked for On and for Off, and the fingerprint of the Hue bridge's certificate as first seen (public data,
// kept so a different certificate later is noticed). No secrets are ever stored here.
const fs = require('node:fs');

class Store {
    constructor(file, log, label) {
        this.file = file;
        this.log = log;
        this.label = label;
        this.failed = false;
        this.data = undefined;   // read from the file the first time it is needed
    }

    load() {
        if (this.data) { return this.data; }
        try {
            const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            const pending = data.pending && ['on', 'off'].includes(data.pending.want) && Number.isFinite(data.pending.until) ? data.pending : null;
            this.data = { pending, lastPressAt: Number.isFinite(data.lastPressAt) ? data.lastPressAt : 0, learned: Store.learned(data.learned), huePin: Store.pin(data.huePin) };
        } catch {
            this.data = { pending: null, lastPressAt: 0, learned: {}, huePin: null };
        }
        return this.data;
    }

    // { host, sha256 }: the certificate fingerprint pinned for the Hue bridge at that address, or null.
    static pin(saved) {
        return saved && typeof saved.host === 'string' && typeof saved.sha256 === 'string' && /^[0-9a-f]{64}$/.test(saved.sha256) ? { host: saved.host, sha256: saved.sha256 } : null;
    }

    static learned(saved) {
        const learned = {};
        for (const want of ['on', 'off']) {
            if (saved && ['command', 'key'].includes(saved[want])) { learned[want] = saved[want]; }
        }
        return learned;
    }

    // Changes the given fields and writes everything; fields not given keep their value.
    save(changes) {
        this.data = { ...this.load(), ...changes };
        try {
            fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data));
            fs.renameSync(`${this.file}.tmp`, this.file);
            this.failed = false;
        } catch (error) {
            if (!this.failed) {
                this.failed = true;
                this.log.warn(`${this.label}: could not save its state to ${this.file} (${error.message}); a restart would forget a waiting request`);
            }
        }
    }
}

module.exports = { Store };
