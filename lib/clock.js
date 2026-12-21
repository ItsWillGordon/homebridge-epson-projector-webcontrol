// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// Every timer in the plugin goes through a clock object, so the tests can drive time by hand.
//   now():  wall-clock time (ms since 1970), only for times saved to the state file and read back after a restart;
//   mono(): monotonic time (ms), for every interval, limit and pause inside one run, so a change of the system clock
//           can never stretch or shorten them.

const realClock = {
    now: () => Date.now(),
    mono: () => performance.now(),
    setTimeout: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        timer.unref?.();
        return timer;
    },
    clearTimeout: (timer) => clearTimeout(timer),
};

const sleep = (clock, ms) => new Promise((resolve) => clock.setTimeout(resolve, ms));

module.exports = { realClock, sleep };
