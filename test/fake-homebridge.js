// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// The small part of the Homebridge API the plugin uses, enough to start it without Homebridge: services and
// characteristics that record what was set, an accessory class, the event hooks and the "No Response" error.

const COMM_FAILURE = -70402;

function fakeApi(storageDir) {
    const published = [];
    const events = {};
    const cls = (name, props = {}) => Object.assign(class {}, { displayName: name }, props);
    const Characteristic = {};
    for (const n of ['Active', 'ActiveIdentifier', 'ConfiguredName', 'RemoteKey', 'Manufacturer', 'Model', 'SerialNumber', 'FirmwareRevision', 'Identifier']) { Characteristic[n] = cls(n); }
    Characteristic.SleepDiscoveryMode = cls('SleepDiscoveryMode', { ALWAYS_DISCOVERABLE: 1 });
    Characteristic.IsConfigured = cls('IsConfigured', { CONFIGURED: 1 });
    Characteristic.InputSourceType = cls('InputSourceType', { HDMI: 3 });
    Characteristic.CurrentVisibilityState = cls('CurrentVisibilityState', { SHOWN: 0 });
    const Service = { AccessoryInformation: cls('Info'), Television: cls('Television'), InputSource: cls('InputSource') };
    class Svc {
        constructor(type, name) { this.type = type; this.displayName = name; this.chars = new Map(); this.updates = []; this.linked = []; }
        ch(k) { if (!this.chars.has(k)) { this.chars.set(k, {}); } return this.chars.get(k); }
        setCharacteristic(k, v) { this.ch(k).value = v; return this; }
        getCharacteristic(k) { const c = this.ch(k); c.onGet = (f) => { c.get = f; return c; }; c.onSet = (f) => { c.set = f; return c; }; return c; }
        updateCharacteristic(k, v) { this.updates.push([k, v]); return this; }
        addLinkedService(s) { this.linked.push(s); return this; }
    }
    class PlatformAccessory {
        constructor(name, UUID, category) { this.displayName = name; this.UUID = UUID; this.category = category; this.services = [new Svc(Service.AccessoryInformation, name)]; }
        getService(t) { return this.services.find((s) => s.type === t); }
        addService(t, name) { const s = new Svc(t, name); this.services.push(s); return s; }
    }
    class HapStatusError extends Error { constructor(status) { super(`HAP status ${status}`); this.hapStatus = status; } }
    return {
        published, events,
        hap: { Service, Characteristic, Categories: { TELEVISION: 31 }, uuid: { generate: (s) => `uuid-${s}` }, HapStatusError, HAPStatus: { SERVICE_COMMUNICATION_FAILURE: COMM_FAILURE } },
        user: { storagePath: () => storageDir },
        platformAccessory: PlatformAccessory,
        on(ev, f) { events[ev] = f; },
        publishExternalAccessories: (plugin, accs) => published.push([plugin, accs]),
    };
}

module.exports = { fakeApi, COMM_FAILURE };
