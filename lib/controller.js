// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// The power logic: reads the projector's state on a timer, decides what each On or Off request needs, and acts
// only when the state makes it safe. Two ways to act, tried in order (powerMethod "auto"):
//   1. the explicit ESC/VP21 command (PWR OFF / PWR ON) through the status page: not a toggle, so it is the safe
//      first choice; it counts as working only if the state then moves (cooling down / warming up) within
//      COMMAND_CONFIRM_MS, and an ERR answer, an error status or no movement means "try the other way";
//   2. the power key, which is a toggle, under strict rules (below).
// Whichever way worked is remembered per direction (persisted) and tried first next time; if it stops working,
// the other way is tried and remembered instead. Rules for both ways:
//   - a command or press is always preceded by a fresh read (never older than FRESH_READ_MS) showing the expected
//     state: "on" for Off, "standby" for On;
//   - On presses once, and only from standby;
//   - Off presses only from "on", once. Only with "keyOffConfirm" does it re-read and press a confirming second
//     time, and then only if the projector is still on within CONFIRM_WINDOW_MS of the first press. The plugin
//     cannot see whether a "power off?" prompt is open, so that second press rests on an assumption and is opt-in;
//   - a command or press whose answer is lost is never followed by the other way: the state is read again instead;
//   - once the explicit command has worked for Off, the power key is not used for Off unless "offKeyFallback" is on;
//   - an On that is ignored ("allowOn") or refused by the guard leaves a waiting Off in place;
//   - in standby, warming up, cooling down, error standby, an unknown state or unreachable, nothing is sent;
//   - Off during warm-up and On during cool-down wait for the projector to settle, up to commandWaitMs counted from
//     the original request (also across a restart);
//   - the latest request wins: an Off that arrives while an On is being carried out is kept and carried out once the
//     projector is on (and the reverse); a repeat of the request being carried out changes nothing;
//   - an On is sent only after the Hue guard passed within GUARD_FRESH_MS: an On that waited (cool-down, a request
//     queued behind an Off, or one restored after a restart) asks the guard again right before anything is sent;
//   - every result is checked by reading the state again, and every decision is logged in plain words.
// Every interval, limit and freshness check inside a run uses the monotonic clock (clock.mono()); only the times
// saved to the state file (when Home asked, the request's limit, the last press) are wall-clock times (clock.now()).
const { activeFor, decide, describe, powerFromCode } = require('./power');
const { sleep } = require('./clock');

const FRESH_READ_MS = 5000;      // a press needs a read no older than this
const KEY_GAP_MS = 1500;         // first press -> re-read -> confirming press
const CONFIRM_WINDOW_MS = 4000;  // the confirming press goes only this soon after the first (assumed prompt time, not measured)
const PROMPT_CLEAR_MS = 10000;   // after any press, a new Off waits this long so a prompt is assumed closed
const CHECK_EVERY_MS = 2000;     // how often a result is checked
const ON_CONFIRM_MS = 20000;     // after On, warming up or on must show within this
const OFF_CONFIRM_MS = 12000;    // after Off, cooling down or standby must show within this
const WAITING_POLL_MS = 5000;    // polling while a request waits or the guard decides
const OFF_ATTEMPTS = 2;          // a lost press is retried once, from the top, after any prompt has closed
const COMMAND_CONFIRM_MS = 10000; // after PWR OFF / PWR ON, cooling down / warming up must show within this
const GUARD_FRESH_MS = 5000;     // an On is sent without asking the Hue guard again only this soon after it passed
const GUARD_DEADLINE_MS = 10000; // a Hue guard check that has not answered by then counts as "no"
const METHODS = { command: 'the explicit command', key: 'the power key' };
const COMMANDS = { on: 'PWR ON', off: 'PWR OFF' };

class RequestFailed extends Error {}

const FAILURE_STATES = new Set(['no-password', 'refused', 'unreachable', 'unknown']);

class PowerController {
    constructor({ client, clock, log, label, dryRun, allowOn, guard, store, poll, commandWaitMs, powerMethod, keyOffConfirm, offKeyFallback, onShow }) {
        this.client = client;
        this.clock = clock;
        this.log = log;
        this.label = label;
        this.dryRun = dryRun;
        this.allowOn = allowOn;
        this.guard = guard;
        this.store = store;
        this.poll = poll;                 // { onMs, standbyMs, backoffMaxMs }
        this.commandWaitMs = commandWaitMs;
        this.powerMethod = powerMethod;   // 'auto' | 'command' | 'key'
        this.keyOffConfirm = keyOffConfirm === true;     // a key Off may press a confirming second time
        this.offKeyFallback = offKeyFallback === true;   // the key may still be used for Off after the command has worked
        this.learned = {};                // { on, off }: the way that last worked, per direction ('auto' only)
        this.onShow = onShow;
        this.power = 'unknown';
        this.readAt = -Infinity;          // monotonic
        this.failures = 0;
        this.lastProblem = undefined;
        this.unknownCodes = new Set();
        // { want: 'on' | 'off', at, until, endsAt, guardAt }: at = when Home asked and until = its limit (wall clock,
        // saved); endsAt = the same limit and guardAt = when the guard passed (monotonic, never saved)
        this.pending = null;
        this.carrying = undefined;        // the direction being carried out while running
        this.waitingNoted = undefined;
        this.running = false;
        this.lastPressAt = 0;             // wall clock, saved
        this.lastPressMono = -Infinity;   // the same press, monotonic
        this.guardTimer = null;
        this.showTimer = null;
        this.guardToken = 0;
        this.checking = false;            // an On is with the Hue guard (its delay or its check)
        this.pollTimer = null;
        this.shown = undefined;
        this.stopped = false;
    }

    say(text) { this.log.info(`${this.label}: ${text}`); }
    warn(text) { this.log.warn(`${this.label}: ${text}`); }

    // ---- life cycle ---------------------------------------------------------------------------------------------
    async start() {
        this.restore();
        await this.read();
        this.drive();
        this.schedule();
    }

    stop() {
        this.stopped = true;
        this.clock.clearTimeout(this.pollTimer);
        this.clock.clearTimeout(this.guardTimer);
        this.clock.clearTimeout(this.showTimer);
        this.pollTimer = null;
        this.guardTimer = null;
        this.showTimer = null;
    }

    restore() {
        const saved = this.store.load();
        const now = this.clock.now();
        // A saved press time later than now (the system clock went back) is not trusted as it stands: it counts as
        // now, so the wait for a "power off?" prompt to close is never longer than PROMPT_CLEAR_MS.
        this.lastPressAt = Math.min(saved.lastPressAt, now);
        this.lastPressMono = this.clock.mono() - (now - this.lastPressAt);
        this.learned = saved.learned;
        if (!saved.pending) { return; }
        const { want, at } = saved.pending;
        const word = want === 'on' ? 'An On' : 'An Off';
        // The limit counts from the original request; never later than commandWaitMs from it (or from now).
        const until = Math.min(saved.pending.until, Number.isFinite(at) ? at + this.commandWaitMs : Infinity, now + this.commandWaitMs);
        if (want === 'on' && !this.allowOn) {
            this.say('An On request was waiting when Homebridge stopped; dropped, "allowOn" is false');
            this.save();
        } else if (until > now) {
            // A restored On has no guard pass (guardAt): the guard and the state are checked again before anything is sent.
            this.pending = { want, at, until, endsAt: this.clock.mono() + (until - now) };
            this.say(`${word} request was waiting when Homebridge stopped; picking it up (it expires in ${Math.round((until - now) / 1000)} s${want === 'on' && this.guard ? '; the Hue guard is asked again before On is sent' : ''})`);
        } else {
            this.say(`${word} request was waiting when Homebridge stopped, but it has expired; nothing will be sent for it`);
            this.save();
        }
    }

    // Only the wall-clock times are saved: monotonic times mean nothing after a restart.
    save() {
        const p = this.pending;
        this.store.save({ pending: p && { want: p.want, at: p.at, until: p.until }, lastPressAt: this.lastPressAt, learned: this.learned });
    }

    // ---- what Home sees -----------------------------------------------------------------------------------------
    // While a request is waiting, with the Hue guard or being carried out, Home shows the requested state; otherwise
    // the real one.
    homeValue() {
        if (this.guardTimer || this.checking) { return 1; }
        if (this.pending) { return this.pending.want === 'on' ? 1 : 0; }
        return activeFor(this.power);
    }

    publish() {
        const value = this.homeValue();
        if (value === this.shown) { return; }
        this.shown = value;
        this.onShow(value);
    }

    // Home stores the value it wrote only after the request handler returns, so a request that is ignored on the
    // spot needs the real state pushed a moment later, or the tile would keep showing the ignored value.
    showRealStateSoon() {
        this.clock.clearTimeout(this.showTimer);
        this.showTimer = this.clock.setTimeout(() => {
            this.showTimer = null;
            this.shown = undefined;
            this.publish();
        }, 500);
    }

    // ---- reading ------------------------------------------------------------------------------------------------
    async read() {
        try {
            this.noteCode(await this.client.readPower());
        } catch (error) {
            this.noteFailure(error);
        }
        this.publish();
        return this.power;
    }

    async readIfStale() {
        return this.clock.mono() - this.readAt <= FRESH_READ_MS ? this.power : this.read();
    }

    noteCode(code) {
        const power = powerFromCode(code);
        if (power === 'unknown' && !this.unknownCodes.has(code)) {
            this.unknownCodes.add(code);
            this.warn(`the projector reported power code ${code}, which this plugin does not know; treating it as unknown (nothing will be sent)`);
        }
        this.readAt = this.clock.mono();
        this.failures = 0;
        this.lastProblem = undefined;
        this.setPower(power);
    }

    noteFailure(error) {
        const power = FAILURE_STATES.has(error.kind) ? error.kind : 'unreachable';
        this.readAt = this.clock.mono();
        this.failures += 1;
        if (power !== this.power || error.message !== this.lastProblem) {
            this.lastProblem = error.message;
            this.warn(`${error.message}; Home shows "No Response" and nothing will be sent`);
        }
        this.setPower(power);
    }

    setPower(power) {
        if (power === this.power) { return; }
        const was = this.power;
        this.power = power;
        if (was === 'unreachable' || was === 'refused' || was === 'no-password') { this.say('the projector is answering again'); }
        this.say(`the projector is ${describe(power)}`);
    }

    // ---- polling ------------------------------------------------------------------------------------------------
    nextPollMs() {
        if (this.pending || this.guardTimer || this.checking) { return WAITING_POLL_MS; }
        switch (this.power) {
            case 'standby':
            case 'error-standby':
                return this.poll.standbyMs;
            case 'unreachable':
                return Math.min(this.poll.standbyMs * 2 ** Math.max(0, this.failures - 1), this.poll.backoffMaxMs);
            case 'refused':
            case 'no-password':
                return this.poll.backoffMaxMs;
            default:
                return this.poll.onMs;
        }
    }

    schedule() {
        this.clock.clearTimeout(this.pollTimer);
        if (this.stopped) { return; }
        this.pollTimer = this.clock.setTimeout(() => { this.tick().catch((error) => this.warn(`polling failed: ${error.message}`)); }, this.nextPollMs());
    }

    async tick() {
        this.pollTimer = null;
        if (!this.running) {
            await this.read();
            this.drive();
        }
        this.schedule();
    }

    // ---- requests from Home -------------------------------------------------------------------------------------
    // Resolves once the request is decided (Home is answered then); presses carry on in the background.
    // Rejects with RequestFailed when nothing can be sent because the true state is not known.
    async request(want) {
        this.cancelGuard();
        if (want === 'on' && !this.allowOn) {
            // An ignored On changes nothing: an Off that is waiting stays.
            this.say('On request ignored: "allowOn" is false in the config (the projector\'s own Auto Power On starts it)');
            this.showRealStateSoon();
            return;
        }
        if (want === 'on' && this.guard) {
            this.startGuard();
            return;
        }
        await this.accept(want, this.asked());
    }

    // When Home asked, on both clocks: the wall-clock time is saved, the monotonic one drives the limit.
    asked() {
        return { at: this.clock.now(), mono: this.clock.mono() };
    }

    // The time limit counts from when Home asked (asked). guardAt: when the Hue guard passed (On only, monotonic).
    pendingFor(want, asked, guardAt) {
        return { want, at: asked.at, until: asked.at + this.commandWaitMs, endsAt: asked.mono + this.commandWaitMs, guardAt };
    }

    async accept(want, asked, guardAt) {
        const word = want === 'on' ? 'On' : 'Off';
        if (this.running) {
            if (this.carrying === want && this.pending && this.pending.want === want) {
                this.say(`${word} requested again while it is being carried out; nothing more to do`);
                return;
            }
            // The state is about to change under the request being carried out: the new request waits for it to
            // settle, and wins (drive() takes it up when the current one ends). The same direction as the one being
            // carried out (after an opposite request came in between) simply replaces that opposite request.
            this.pending = this.pendingFor(want, asked, guardAt);
            this.waitingNoted = undefined;
            this.save();
            this.publish();
            this.say(`${word} requested while ${this.carrying === 'on' ? 'On' : 'Off'} is being carried out; it is decided as soon as that settles`);
            return;
        }
        const power = await this.readIfStale();
        const verdict = decide(want, power);
        if (verdict === 'fail') {
            this.clearPending();
            this.say(`${word} requested, but the projector is ${describe(power)}; nothing sent`);
            throw new RequestFailed(`projector is ${describe(power)}`);
        }
        if (verdict === 'done') {
            this.clearPending();
            this.say(`${word} requested: the projector is already ${describe(power)}; nothing sent`);
            return;
        }
        this.pending = this.pendingFor(want, asked, guardAt);
        this.waitingNoted = undefined;
        this.save();
        this.publish();
        this.say(`${word} requested: the projector is ${describe(power)}`);
        this.drive();
        this.schedule();
    }

    clearPending() {
        if (this.pending) {
            this.pending = null;
            this.save();
        }
        this.publish();
    }

    // ---- the On guard -------------------------------------------------------------------------------------------
    // A waiting Off stays in place while the guard decides: it is replaced only if the guard lets the On through.
    startGuard() {
        const token = ++this.guardToken;
        const asked = this.asked();
        this.checking = true;
        this.say(`On requested: checking in ${this.guard.delayMs / 1000} s that ${this.guard.describe()} ${this.guard.lights.length !== 1 ? 'are' : 'is'} off before sending it`);
        this.guardTimer = this.clock.setTimeout(() => {
            this.guardTimer = null;
            this.finishGuard(token, asked).catch((error) => this.warn(`On not sent: ${error.message}`));
        }, this.guard.delayMs);
        this.publish();
        this.schedule();
    }

    // Home keeps showing On ("checking") until the guard's answer is decided, so a poll during the Hue check cannot
    // push Off to Home before the On.
    async finishGuard(token, asked) {
        try {
            const verdict = await this.checkGuard();
            if (token !== this.guardToken || this.stopped) { return; }
            if (!verdict.ok) {
                this.say(`On ignored: ${verdict.reason}${this.pending && this.pending.want === 'off' ? '; the Off that was waiting stays' : ''}`);
                return;
            }
            this.say(`On allowed: ${verdict.reason}`);
            await this.accept('on', asked, this.clock.mono());
        } finally {
            if (token === this.guardToken) {
                this.checking = false;
                this.publish();
            }
        }
    }

    // The Hue guard's verdict, or "no" after GUARD_DEADLINE_MS: nothing the bridge does (or fails to do) can keep a
    // request, or the controller, waiting.
    checkGuard() {
        return new Promise((resolve) => {
            const timer = this.clock.setTimeout(() => {
                resolve({ ok: false, reason: `the Hue bridge did not answer within ${GUARD_DEADLINE_MS / 1000} s` });
            }, GUARD_DEADLINE_MS);
            Promise.resolve()
                .then(() => this.guard.check())
                .catch((error) => ({ ok: false, reason: `the Hue check failed (${error.message})` }))
                .then((verdict) => {
                    this.clock.clearTimeout(timer);
                    resolve(verdict);
                });
        });
    }

    cancelGuard() {
        this.guardToken += 1;
        const wasChecking = this.checking;
        this.checking = false;
        this.clock.clearTimeout(this.guardTimer);
        this.guardTimer = null;
        if (wasChecking) { this.say('the On request that was being checked is replaced by the new request'); }
    }

    // ---- carrying out a waiting request -------------------------------------------------------------------------
    drive() {
        if (this.running || !this.pending || this.stopped) { return; }
        const { want } = this.pending;
        const word = want === 'on' ? 'On' : 'Off';
        if (this.clock.mono() >= this.pending.endsAt) {
            this.warn(`gave up waiting to send ${word}: after ${this.commandWaitMs / 1000} s the projector is still ${describe(this.power)}; nothing sent`);
            this.clearPending();
            return;
        }
        const verdict = decide(want, this.power);
        if (verdict === 'done') {
            this.say(`${word} needs nothing more: the projector is ${describe(this.power)}`);
            this.clearPending();
            return;
        }
        if (verdict !== 'act') {
            if (this.waitingNoted !== this.power) {
                this.waitingNoted = this.power;
                this.say(`${word} is waiting: the projector is ${describe(this.power)}`);
            }
            return;
        }
        this.running = true;
        this.carrying = want;
        this.carryOut(want)
            .catch((error) => {
                this.warn(`${word} stopped: ${error.message}; nothing more sent`);
                this.clearPendingFor(want);
            })
            .finally(() => {
                this.running = false;
                this.carrying = undefined;
                this.publish();
                this.schedule();
            });
    }

    stillWanted(want) {
        return !this.stopped && this.pending !== null && this.pending.want === want;
    }

    // A first command or press goes only inside the request's time limit (its "until", counted from when Home
    // asked, also across a restart); drive() then reports the expiry and ends the request.
    stillInTime(want) {
        return this.stillWanted(want) && this.clock.mono() < this.pending.endsAt;
    }

    // Reads now and reports whether the projector is in the expected state, so the next press is safe.
    async confirmState(expected) {
        const power = await this.read();
        return power === expected && this.clock.mono() - this.readAt <= FRESH_READ_MS;
    }

    notePress() {
        this.lastPressAt = this.clock.now();
        this.lastPressMono = this.clock.mono();
        this.save();
    }

    // Sends a command or key press that relies on the last read showing "expected". The request carries that
    // read's deadline (never later than "limit"); if a slow sign-in used the time up, nothing was sent, and the
    // state is read once more before one more try. Resolves undefined when nothing was sent because the state is
    // no longer the expected one (or, with retry false, because the time ran out).
    async sendFresh(expected, send, limit = Infinity, retry = true) {
        for (let attempt = 0; ; attempt += 1) {
            try { return await send(Math.min(this.readAt + FRESH_READ_MS, limit)); }
            catch (error) {
                if (error.kind !== 'stale' || attempt > 0) { throw error; }
                if (!retry) { return undefined; }
                this.say('signing in took too long for the last read to still count; nothing sent, reading the state again');
                if (!(await this.confirmState(expected))) { return undefined; }
            }
        }
    }

    // True once the press was sent and answered; undefined when it was not sent (see sendFresh).
    async press(what, expected, limit, retry) {
        this.say(`pressing the power key (${what})`);
        return this.sendFresh(expected, async (deadline) => {
            this.notePress();
            await this.client.pressPowerKey(deadline);
            this.notePress();
            return true;
        }, limit, retry);
    }

    async waitFor(states, withinMs) {
        const until = this.clock.mono() + withinMs;
        while (this.clock.mono() < until && !this.stopped) {
            await sleep(this.clock, CHECK_EVERY_MS);
            if (states.includes(await this.read())) { return true; }
        }
        return false;
    }

    // Ends the request that was carried out, but never a newer opposite request that arrived meanwhile (drive() takes
    // that one up next).
    finish(text) {
        this.say(text);
        this.clearPendingFor(this.carrying);
    }

    clearPendingFor(want) {
        if (this.pending && this.pending.want !== want) { this.publish(); return; }
        this.clearPending();
    }

    // Before an On is sent: the Hue guard must have passed just now. An On that waited, or was restored after a
    // restart, asks it again. Returns false (and ends the request) when the guard now says no.
    async guardStillPasses() {
        if (!this.guard || (this.pending.guardAt !== undefined && this.clock.mono() - this.pending.guardAt <= GUARD_FRESH_MS)) { return true; }
        this.say(`On waited; checking again that ${this.guard.describe()} ${this.guard.lights.length !== 1 ? 'are' : 'is'} off before sending it`);
        const verdict = await this.checkGuard();
        if (!this.stillWanted('on')) { return false; }
        if (!verdict.ok) {
            this.finish(`On dropped: ${verdict.reason}; nothing sent`);
            return false;
        }
        this.pending.guardAt = this.clock.mono();
        this.say(`On still allowed: ${verdict.reason}`);
        return true;
    }

    // ---- the two ways ---------------------------------------------------------------------------------------------
    methodOrder(want) {
        if (this.powerMethod !== 'auto') { return [this.powerMethod]; }
        // Off by the explicit command has worked before: a failure now is more likely a passing fault than a model
        // without the command, so the toggle key stays out of it unless the config asks for it.
        if (want === 'off' && this.learned.off === 'command' && !this.offKeyFallback) { return ['command']; }
        return this.learned[want] === 'key' ? ['key', 'command'] : ['command', 'key'];
    }

    learn(want, method) {
        if (this.powerMethod !== 'auto' || this.learned[want] === method) { return; }
        this.learned = { ...this.learned, [want]: method };
        this.save();
        this.say(`remembering that ${METHODS[method]} works for ${want === 'on' ? 'On' : 'Off'}; it is tried first from now on`);
    }

    // Tries each way in order. Each returns 'done' (confirmed), 'failed' (did not work; the projector is still in
    // the state it started from, so the next way may be tried) or 'stop' (the state or the request changed: leave
    // the decision to drive(), which re-reads and decides again).
    async carryOut(want) {
        const word = want === 'on' ? 'On' : 'Off';
        const order = this.methodOrder(want);
        if (want === 'on' && !(await this.guardStillPasses())) { return; }
        if (this.dryRun) {
            if (await this.confirmState(want === 'on' ? 'standby' : 'on')) {
                this.finish(`dry run: would send ${order.map((m) => (m === 'command' ? COMMANDS[want] : `the power key ${want === 'on' || !this.keyOffConfirm ? 'once' : 'twice'}`)).join(', falling back to ')}; nothing sent`);
            }
            return;
        }
        for (const [i, method] of order.entries()) {
            const outcome = method === 'command' ? await this.viaCommand(want) : await (want === 'on' ? this.keyOn() : this.keyOff());
            if (outcome === 'done') {
                this.learn(want, method);
                return;
            }
            if (outcome === 'stop') { return; }
            if (i + 1 < order.length) { this.say(`${word}: ${METHODS[method]} did not work, trying ${METHODS[order[i + 1]]}`); }
        }
        this.finish(`gave up on ${word}: ${order.map((m) => METHODS[m]).join(' and ')} did not work; the projector is ${describe(this.power)} and Home shows its real state`);
    }

    // The explicit command. Idempotent on the projector, but still sent only from the state it is meant for.
    async viaCommand(want) {
        const command = COMMANDS[want];
        const expected = want === 'on' ? 'standby' : 'on';
        if (!(await this.confirmState(expected)) || !this.stillInTime(want)) { return 'stop'; }
        this.say(`sending ${command}`);
        let answer;
        try { answer = await this.sendFresh(expected, (deadline) => this.client.sendPowerCommand(command, deadline)); }
        catch (error) {
            // No answer does not mean the projector did not get it. The toggle key must not follow a command that
            // may have worked, so nothing else is tried: the state is read again and the request decided afresh.
            this.warn(`${command} got no usable answer (${error.message}); it may or may not have arrived, so the power key is not tried. Reading the state again`);
            return 'stop';
        }
        if (!answer) { return 'stop'; }
        if (!answer.accepted) {
            this.say(`${command} was not accepted (${answer.detail})`);
            return 'failed';
        }
        const target = want === 'on' ? ['warming', 'on'] : ['cooling', 'standby'];
        if (await this.waitFor(target, COMMAND_CONFIRM_MS)) {
            this.finish(`turned ${want} with ${command}: the projector is ${describe(this.power)}`);
            return 'done';
        }
        this.say(`${command} was answered, but after ${COMMAND_CONFIRM_MS / 1000} s the projector is still ${describe(this.power)}`);
        return this.power === (want === 'on' ? 'standby' : 'on') ? 'failed' : 'stop';
    }

    async keyOn() {
        if (!(await this.confirmState('standby')) || !this.stillInTime('on')) { return 'stop'; }
        if (!(await this.press('On, the only press', 'standby'))) { return 'stop'; }
        if (await this.waitFor(['warming', 'on'], ON_CONFIRM_MS)) {
            this.finish(`turned on with the power key: the projector is ${describe(this.power)}`);
            return 'done';
        }
        this.say(`the power key did not turn it on: after ${ON_CONFIRM_MS / 1000} s the projector is still ${describe(this.power)}`);
        return this.power === 'standby' ? 'failed' : 'stop';
    }

    // Never longer than PROMPT_CLEAR_MS, whatever the clocks or the state file say.
    async waitForPromptToClear() {
        const wait = Math.min(PROMPT_CLEAR_MS, this.lastPressMono + PROMPT_CLEAR_MS - this.clock.mono());
        if (wait <= 0) { return; }
        this.say(`waiting ${Math.ceil(wait / 1000)} s so no "power off?" prompt from an earlier press can still be open`);
        await sleep(this.clock, wait);
    }

    // By default one press, checked. The plugin has no way to see whether a "power off?" prompt is open, so the
    // confirming second press (and the retry that goes with it) happens only with "keyOffConfirm": on a projector
    // that turns off on one press but shows it late, a second press would turn it back on.
    async keyOff() {
        for (let attempt = 1; attempt <= (this.keyOffConfirm ? OFF_ATTEMPTS : 1); attempt += 1) {
            await this.waitForPromptToClear();
            if (!this.stillWanted('off') || !(await this.confirmState('on')) || !this.stillInTime('off')) { return 'stop'; }
            if (!(await this.press(`Off, first press${attempt > 1 ? ', second try' : ''}`, 'on'))) { return 'stop'; }
            const firstAt = this.clock.mono();
            if (!this.keyOffConfirm) {
                if (await this.waitFor(['cooling', 'standby'], OFF_CONFIRM_MS)) {
                    this.finish(`turned off with one press of the power key: the projector is ${describe(this.power)}`);
                    return 'done';
                }
                this.say(`one press of the power key did not turn it off: after ${OFF_CONFIRM_MS / 1000} s the projector is ${describe(this.power)}. If this projector asks "power off?" and wants a second press, set "keyOffConfirm" to true`);
                return this.power === 'on' ? 'failed' : 'stop';
            }
            await sleep(this.clock, KEY_GAP_MS);
            if (!this.stillWanted('off')) {
                this.say('Off was replaced before the confirming press; no second press, so the projector stays on');
                return 'stop';
            }
            const power = await this.read();
            if (power === 'cooling' || power === 'standby') {
                this.finish(`turned off with one press: the projector is ${describe(power)}`);
                return 'done';
            }
            if (power !== 'on') {
                this.say(`after the first press the projector is ${describe(power)}; no second press`);
                return 'stop';
            }
            if (this.clock.mono() - firstAt > CONFIRM_WINDOW_MS) {
                this.say('the check after the first press took too long, so the "power off?" prompt may have closed; no second press');
                continue;
            }
            if (!(await this.press('Off, confirming press', 'on', firstAt + CONFIRM_WINDOW_MS, false))) {
                this.say('the confirming press could not be sent in time; no second press');
                continue;
            }
            if (await this.waitFor(['cooling', 'standby'], OFF_CONFIRM_MS)) {
                this.finish(`turned off with the power key: the projector is ${describe(this.power)}`);
                return 'done';
            }
            this.say(`Off did not take on try ${attempt}: the projector is still ${describe(this.power)}`);
        }
        return 'failed';
    }
}

module.exports = {
    PowerController,
    RequestFailed,
    TIMING: { FRESH_READ_MS, CONFIRM_WINDOW_MS, PROMPT_CLEAR_MS },
};
