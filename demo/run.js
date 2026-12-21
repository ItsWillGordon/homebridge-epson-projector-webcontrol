// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// Try the plugin without a projector or Homebridge. This starts the pretend projector from test/ on 127.0.0.1,
// starts the plugin against it, and plays three requests from Apple Home. The plugin's own log lines are printed
// as they happen. Time is a pretend clock, so a 30 s warm-up takes milliseconds. Nothing leaves this computer.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EpsonProjectorPlatform } = require('../index.js');
const { createFakeClock } = require('../test/fake-clock');
const { createMockProjector } = require('../test/mock-projector');
const { fakeApi } = require('../test/fake-homebridge');

const STATES = { '00': 'standby', '01': 'on', '02': 'warming up', '03': 'cooling down', '04': 'standby' };
const DEMO_PASSWORD = 'demo-only';   // made up for the pretend projector, used nowhere else

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epson-demo-'));
    process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
    const passwordFile = path.join(tmp, 'web-control-password');
    fs.writeFileSync(passwordFile, DEMO_PASSWORD, { mode: 0o600 });
    const storage = path.join(tmp, 'homebridge');
    fs.mkdirSync(storage);

    const clock = createFakeClock();
    const start = clock.mono();
    // This pretend projector takes PWR OFF but answers ERR to PWR ON, so both ways of switching show up.
    const projector = await createMockProjector(clock, { code: '04', commands: 'off-only', accounts: { 'Web Control': { EPSONWEB: DEMO_PASSWORD } } }).listen();

    const print = (line) => console.log(`   ${((clock.mono() - start) / 1000).toFixed(1).padStart(5)} s  ${line}`);
    const log = { info: print, warn: print, error: print, debug() {} };
    const api = fakeApi(storage);
    const platform = new EpsonProjectorPlatform(log, { platform: 'EpsonProjectorWebControl', host: '127.0.0.1', port: projector.port, passwordFile }, api, { clock });
    clock.isIdle = () => !platform.client || platform.client.inFlight === projector.held;

    const home = (value) => platform.tv.chars.get(api.hap.Characteristic.Active).set(value);
    const count = (type) => projector.events.filter((e) => e.type === type).length;
    const step = (title) => console.log(`\n${title}`);
    const summary = () => {
        let tile;
        try { tile = platform.getActive() ? 'On' : 'Off'; } catch { tile = 'No Response'; }
        console.log(`   => projector ${STATES[projector.code]}, Home tile ${tile}, key presses ${count('key')}, commands ${count('command')}`);
    };

    console.log('Pretend Epson projector on 127.0.0.1, in standby. Times are on a pretend clock.');

    step('Start-up: sign in and read the power state');
    api.events.didFinishLaunching();
    await clock.advance(0);
    summary();

    step('1. Home asks for Off while the projector is already in standby');
    await home(0);
    await clock.advance(5000);
    summary();

    step('2. Home asks for On');
    await home(1);
    await clock.advance(10000);
    summary();

    step('3. Home asks for Off 10 s later, during warm-up');
    await home(0);
    await clock.advance(40000);
    summary();

    step('4. The cool-down finishes');
    await clock.advance(20000);
    summary();

    api.events.shutdown();
    await projector.close();
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
