// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// A hand-driven clock. The plugin and the mock projector both use it, so a 40 s warm-up takes milliseconds.
// Real network I/O on 127.0.0.1 still happens; advance() lets it finish ("settles") between timers. The test rig
// tells the clock how to see that I/O is idle (isIdle).
// mono() is the monotonic timeline every timer runs on; now() is the wall clock, the same until stepWall() moves it
// (the system clock being set back or forward), which never moves mono() or any timer.

const realPause = () => new Promise((resolve) => setTimeout(resolve, 1));

function createFakeClock(start = Date.UTC(2026, 10, 12, 20, 0, 0)) {
    let now = start;
    let wallOffset = 0;
    let nextId = 0;
    const timers = new Map();
    const clock = {
        isIdle: () => true,
        now: () => now + wallOffset,
        mono: () => now,
        stepWall(ms) { wallOffset += ms; },
        setTimeout(fn, ms) {
            nextId += 1;
            timers.set(nextId, { at: now + Math.max(0, Number(ms) || 0), fn });
            return nextId;
        },
        clearTimeout(id) { timers.delete(id); },
        pendingTimers: () => timers.size,
        async settle() {
            let quiet = 0;
            for (let i = 0; i < 3000 && quiet < 3; i += 1) {
                await realPause();
                quiet = clock.isIdle() ? quiet + 1 : 0;
            }
        },
        // Runs every timer due within ms, in order, letting I/O settle between them.
        async advance(ms) {
            const end = now + ms;
            for (;;) {
                await clock.settle();
                let next;
                for (const [id, timer] of timers) {
                    if (timer.at <= end && (!next || timer.at < next.timer.at)) { next = { id, timer }; }
                }
                if (!next) { break; }
                timers.delete(next.id);
                now = Math.max(now, next.timer.at);
                next.timer.fn();
            }
            now = end;
            await clock.settle();
        },
    };
    return clock;
}

module.exports = { createFakeClock };
