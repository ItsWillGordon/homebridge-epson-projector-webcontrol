// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// Homebridge platform plugin for an Epson projector with web control.
//
// Shows the projector in Apple Home as a Television accessory with a power button and its true state, read from the
// projector's own web control over the LAN with HTTP Digest sign-in. On and Off use the explicit PWR ON / PWR OFF
// command first and the power key as a state-gated fallback (see lib/controller.js); On can be limited by "allowOn"
// and by the Hue guard (lib/hue-guard.js). "dryRun" reads the state but never sends anything. Passwords live in
// files outside the Homebridge folder and are never logged.
const path = require('node:path');
const { ProjectorClient } = require('./lib/projector');
const { PowerController, RequestFailed } = require('./lib/controller');
const { HueGuard } = require('./lib/hue-guard');
const { SecretFile, expandHome } = require('./lib/secrets');
const { Store } = require('./lib/store');
const { realClock } = require('./lib/clock');
const { plain } = require('./lib/text');
const { version } = require('./package.json');

const PLUGIN_NAME = 'homebridge-epson-projector-webcontrol';
const PLATFORM_NAME = 'EpsonProjectorWebControl';
const STATE_FILE = 'epson-projector-webcontrol.json';
const DEFAULT_PASSWORD_FILE = '~/.config/epson-projector/web-control-password';
const REQUEST_TIMEOUT_MS = 5000;

const POWER_METHODS = ['auto', 'command', 'key'];
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;       // an IPv4 address or a host name, nothing else
const ACCOUNT = /^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/;                // printable, no spaces, quotes or backslashes

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const given = (value) => value !== undefined && value !== null && value !== '';

// What kind of value a config entry holds, for the error line. Never the value itself: a config value pasted into
// the wrong place can be an address with a password in it, and error lines end up in logs.
function kind(value) {
    if (Array.isArray(value)) { return 'a list'; }
    if (value === null) { return 'null'; }
    return { string: 'text', number: 'a number', boolean: 'true or false', object: 'a group of settings' }[typeof value] || typeof value;
}

// Typed options of one config object. A value of the wrong type is an error (pushed to errors, logged at start-up)
// and gives the fallback; for the two switches that is the safe side.
function reader(source, prefix, errors) {
    const name = (key) => `"${prefix}${key}"`;
    return {
        text(key, fallback, fallbackWords = fallback) {
            const value = source[key];
            if (!given(value)) { return fallback; }
            if (typeof value === 'string') { return value; }
            errors.push(`${name(key)} must be text (found ${kind(value)}); using ${fallbackWords}`);
            return fallback;
        },
        number(key, fallback, min, max) {
            const value = source[key];
            if (!given(value)) { return fallback; }
            if (typeof value === 'number' && Number.isFinite(value)) { return clamp(value, min, max); }
            errors.push(`${name(key)} must be a number (found ${kind(value)}); using ${fallback}`);
            return fallback;
        },
        whole(key, fallback, min, max) {
            const value = source[key];
            if (!given(value)) { return fallback; }
            if (Number.isInteger(value)) { return clamp(value, min, max); }
            errors.push(`${name(key)} must be a whole number (found ${kind(value)}); using ${fallback}`);
            return fallback;
        },
        // A sign-in name goes into a quoted header value, so it may not hold spaces, quotes or backslashes.
        account(key, fallback) {
            const value = source[key];
            if (!given(value)) { return fallback; }
            if (typeof value === 'string' && ACCOUNT.test(value)) { return value; }
            errors.push(`${name(key)} must be a sign-in name with no spaces or quotes (found ${kind(value)}); using ${fallback}`);
            return fallback;
        },
        flag(key, fallback, safe, safeWords) {
            const value = source[key];
            if (value === undefined || value === null) { return fallback; }
            if (typeof value === 'boolean') { return value; }
            errors.push(`${name(key)} must be true or false (found ${kind(value)}); treated as ${safe} (${safeWords}) until the config is fixed`);
            return safe;
        },
    };
}

// The config, with defaults, limits and "~" expanded. Pure, so the tests can check it without starting anything.
// settings.errors lists every problem in plain words (logged as errors at start-up). A wrong value never makes the
// plugin less safe: a wrong "dryRun" means a dry run, a wrong "allowOn" means On is ignored, a wrong "onGuard"
// blocks On, and without a usable "host" nothing is published.
function readSettings(config, home) {
    const c = config || {};
    const errors = [];
    const read = reader(c, '', errors);
    const expand = (file) => expandHome(file, home);
    const user = read.account('user', 'EPSONWEB');
    const passwordFile = expand(read.text('passwordFile', DEFAULT_PASSWORD_FILE));
    const keyPasswordFile = read.text('keyPasswordFile', undefined, 'the web control password file');
    return {
        accessoryName: read.text('accessoryName', 'Projector'),
        accessoryId: read.text('accessoryId', undefined, 'the host'),
        host: readHost(c.host, errors),
        port: read.whole('port', 80, 1, 65535),
        user,
        passwordFile,
        keyUser: read.account('keyUser', user),
        keyPasswordFile: keyPasswordFile === undefined ? passwordFile : expand(keyPasswordFile),
        dryRun: read.flag('dryRun', false, true, 'a dry run: nothing is ever sent'),
        allowOn: read.flag('allowOn', true, false, 'On from Home is ignored'),
        keyOffConfirm: read.flag('keyOffConfirm', false, false, 'no confirming second press'),
        offKeyFallback: read.flag('offKeyFallback', false, false, 'no power key for Off once the command has worked'),
        guard: readGuard(c.onGuard, expand, errors),
        poll: {
            onMs: read.whole('pollOnSeconds', 15, 5, 300) * 1000,
            standbyMs: read.whole('pollStandbySeconds', 60, 15, 600) * 1000,
            backoffMaxMs: read.whole('pollUnreachableMaxSeconds', 300, 60, 3600) * 1000,
        },
        commandWaitMs: read.whole('commandWaitSeconds', 120, 30, 600) * 1000,
        powerMethod: readPowerMethod(c.powerMethod, errors),
        errors,
    };
}

// The projector's address only: an IPv4 address or a host name. Anything else publishes nothing.
function readHost(host, errors) {
    if (!given(host)) {
        errors.push('Needs "host" (the projector\'s address) in the config; nothing published.');
        return undefined;
    }
    if (typeof host === 'string' && host.length <= 253 && HOST.test(host)) { return host; }
    errors.push(`"host" must be the projector's address only, an IPv4 address or a host name, with no "http://", sign-in, port, path or spaces; nothing published.`);
    return undefined;
}

function readPowerMethod(method, errors) {
    if (!given(method)) { return 'auto'; }
    if (POWER_METHODS.includes(method)) { return method; }
    errors.push(`"powerMethod" must be "auto", "command" or "key"; using "auto"`);
    return 'auto';
}

// The On guard. Without "onGuard" there is none. An "onGuard" that cannot work (no lights, a missing setting, a value
// of the wrong type) blocks On (the safe side) and says why at start-up; it is never silently switched off.
function readGuard(guard, expand, errors) {
    if (guard === undefined || guard === null) { return null; }
    const isGroup = typeof guard === 'object' && !Array.isArray(guard);
    const g = isGroup ? guard : {};
    const problems = isGroup ? [] : [`"onGuard" must be a group of settings (found ${kind(guard)})`];
    const list = given(g.lights) ? [].concat(g.lights) : [];
    const lights = list.filter((l) => (typeof l === 'string' && l !== '') || (typeof l === 'number' && Number.isFinite(l))).map(String);
    if (lights.length < list.length) {
        problems.push('"onGuard.lights" must list Hue light ids or names');
    } else if (isGroup && lights.length === 0) {
        problems.push('"onGuard" lists no lights (to run without the guard, remove "onGuard")');
    }
    const missing = ['hueHost', 'hueKeyFile'].filter((k) => !given(g[k]));
    if (isGroup && missing.length) { problems.push(`"onGuard" needs ${missing.join(' and ')}`); }
    for (const k of ['hueHost', 'hueKeyFile']) {
        if (given(g[k]) && typeof g[k] !== 'string') { problems.push(`"onGuard.${k}" must be text (found ${kind(g[k])})`); }
    }
    if (typeof g.hueHost === 'string' && g.hueHost !== '' && !(g.hueHost.length <= 253 && HOST.test(g.hueHost))) {
        problems.push(`"onGuard.hueHost" must be the bridge's address only, an IPv4 address or a host name, with no "https://", port, path or spaces`);
    }
    const text = (k) => (typeof g[k] === 'string' && g[k] !== '' ? g[k] : undefined);
    const problem = problems.length ? `${problems.join('; ')}, so On is blocked until the config is fixed` : undefined;
    if (problem) { errors.push(problem); }
    return {
        host: text('hueHost'),
        keyFile: text('hueKeyFile') && expand(text('hueKeyFile')),
        lights,
        delayMs: reader(g, 'onGuard.', errors).number('delaySeconds', 4, 1, 30) * 1000,
        problem,
    };
}

class EpsonProjectorPlatform {
    // deps is for the tests only: { clock, hueRequest }. Homebridge passes three arguments.
    constructor(log, config, api, deps = {}) {
        this.log = log;
        this.api = api;
        this.clock = deps.clock || realClock;
        this.hueRequest = deps.hueRequest;
        this.settings = readSettings(config, deps.home);
        for (const error of this.settings.errors) { this.log.error(error); }
        api.on('didFinishLaunching', () => {
            this.start().catch((error) => this.log.error(`Could not start: ${error.message}`));
        });
    }

    configureAccessory() { /* the Television is an external accessory: Homebridge never caches it */ }

    async start() {
        const s = this.settings;
        const label = s.accessoryName;
        if (!s.host) { return; }   // missing or malformed: the error was logged at start-up
        const storage = this.api.user.storagePath();
        const secret = (file, what) => new SecretFile({ file, what, log: this.log, label, homebridgeDir: storage });
        const statusSecret = secret(s.passwordFile, 'web control password file');
        const keySecret = s.keyPasswordFile === s.passwordFile ? statusSecret : secret(s.keyPasswordFile, 'power key password file');
        this.client = new ProjectorClient({
            host: s.host, port: s.port, clock: this.clock, log: this.log, label, timeoutMs: REQUEST_TIMEOUT_MS, dryRun: s.dryRun,
            status: { user: s.user, secret: statusSecret },
            key: { user: s.keyUser, secret: keySecret },
        });
        const store = new Store(path.join(storage, STATE_FILE), this.log, label);
        const guard = s.guard && new HueGuard({
            ...s.guard,
            keySecret: s.guard.keyFile && secret(s.guard.keyFile, 'Hue key file'),
            pins: { get: () => store.load().huePin, set: (huePin) => store.save({ huePin }) },
            note: (text) => this.log.info(`${label}: ${text}`),
        }, this.hueRequest);
        this.tv = this.publishAccessory();
        this.controller = new PowerController({
            client: this.client, clock: this.clock, log: this.log, label, dryRun: s.dryRun, allowOn: s.allowOn, guard,
            store, poll: s.poll, commandWaitMs: s.commandWaitMs, powerMethod: s.powerMethod,
            keyOffConfirm: s.keyOffConfirm, offKeyFallback: s.offKeyFallback, onShow: (value) => this.show(value),
        });
        this.api.on('shutdown', () => this.controller.stop());
        this.log.info(`${label}: published at ${s.host}${s.dryRun ? ', DRY RUN: no command is ever sent and the power key is never pressed' : ''}; power method ${s.powerMethod}; On is ${this.describeOn(guard)}`);
        await this.controller.start();
    }

    describeOn(guard) {
        if (!this.settings.allowOn) { return 'off ("allowOn": false)'; }
        if (guard && guard.problem) { return 'blocked until "onGuard" is fixed (see the error above)'; }
        return guard ? `allowed only when ${guard.describe()} ${guard.lights.length > 1 ? 'are' : 'is'} off` : 'allowed';
    }

    hapError() {
        return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    show(value) {
        this.tv.updateCharacteristic(this.api.hap.Characteristic.Active, value === null ? this.hapError() : value);
    }

    async setActive(value) {
        try {
            await this.controller.request(value ? 'on' : 'off');
        } catch (error) {
            if (!(error instanceof RequestFailed)) { this.log.warn(`${this.settings.accessoryName}: ${error.message}`); }
            throw this.hapError();
        }
    }

    getActive() {
        const value = this.controller.homeValue();
        if (value === null) { throw this.hapError(); }
        return value;
    }

    // The accessory's identity in Home: made from the host, unless "accessoryId" is set (put the
    // old host there to keep the same accessory, its room, scenes and automations, when the host changes).
    accessorySeed() {
        return `epson-projector:${this.settings.accessoryId || this.settings.host}`;
    }

    // One Television service with one inert input (see docs/how-it-works.md, "Why a Television").
    publishAccessory() {
        const { Service, Characteristic, Categories, uuid } = this.api.hap;
        const name = this.settings.accessoryName;
        const id = uuid.generate(this.accessorySeed());
        const accessory = new this.api.platformAccessory(name, id, Categories.TELEVISION);
        accessory.getService(Service.AccessoryInformation)
            .setCharacteristic(Characteristic.Manufacturer, 'Epson')
            .setCharacteristic(Characteristic.Model, 'Epson projector')
            .setCharacteristic(Characteristic.SerialNumber, id.slice(0, 13))
            .setCharacteristic(Characteristic.FirmwareRevision, version);
        const tv = accessory.addService(Service.Television, name);
        tv.setCharacteristic(Characteristic.ConfiguredName, name);
        tv.setCharacteristic(Characteristic.SleepDiscoveryMode, Characteristic.SleepDiscoveryMode.ALWAYS_DISCOVERABLE);
        tv.getCharacteristic(Characteristic.Active)
            .onGet(() => this.getActive())
            .onSet((value) => this.setActive(value));
        tv.getCharacteristic(Characteristic.ActiveIdentifier)
            .onGet(() => 1)
            .onSet(() => { /* one input: nothing to switch */ });
        tv.getCharacteristic(Characteristic.ConfiguredName)
            .onSet((value) => this.log.info(`${name}: renamed in Home to "${plain(value)}"; the name comes from "accessoryName" in the config and returns after a restart`));
        tv.getCharacteristic(Characteristic.RemoteKey)
            .onSet(() => this.log.debug(`${name}: remote keys are not used (the plugin only controls power)`));
        const input = accessory.addService(Service.InputSource, 'HDMI', 'hdmi');
        input.setCharacteristic(Characteristic.Identifier, 1)
            .setCharacteristic(Characteristic.ConfiguredName, 'HDMI')
            .setCharacteristic(Characteristic.IsConfigured, Characteristic.IsConfigured.CONFIGURED)
            .setCharacteristic(Characteristic.InputSourceType, Characteristic.InputSourceType.HDMI)
            .setCharacteristic(Characteristic.CurrentVisibilityState, Characteristic.CurrentVisibilityState.SHOWN);
        tv.addLinkedService(input);
        this.api.publishExternalAccessories(PLUGIN_NAME, [accessory]);
        return tv;
    }
}

module.exports = (api) => { api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, EpsonProjectorPlatform); };
module.exports.EpsonProjectorPlatform = EpsonProjectorPlatform;
module.exports.readSettings = readSettings;
module.exports.PLUGIN_NAME = PLUGIN_NAME;
module.exports.PLATFORM_NAME = PLATFORM_NAME;
