// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// Power states. The projector reports a two-digit code to "PWR?" (ESC/VP21 meanings); the plugin adds the states
// it can see when no code arrives. Anything not listed is "unknown" and is never treated as off.

const CODES = {
    '00': 'standby',   // standby, network off (seen only if the projector still answers)
    '01': 'on',
    '02': 'warming',
    '03': 'cooling',
    '04': 'standby',   // standby, network on
    '05': 'error-standby',  // error standby: the projector stopped itself after a fault
    '09': 'standby',   // A/V standby: standby with "A/V Output: Always On" (Epson ESC/VP21 list, "09: A/V standby")
};
// Epson's published PWR? list stops at 05 and 09; anything else (06, 07, 08, ...) stays "unknown": nothing is sent.

const WORDS = {
    standby: 'in standby',
    on: 'on',
    warming: 'warming up',
    cooling: 'cooling down',
    'error-standby': 'in error standby (check the projector for a warning light)',
    unknown: 'in an unknown state',
    unreachable: 'not answering',
    refused: 'refusing the sign-in',
    'no-password': 'waiting for its password file',
};

function powerFromCode(code) {
    return CODES[code] || 'unknown';
}

function describe(power) {
    return WORDS[power] || power;
}

// What the Home tile shows: 1 (On), 0 (Off) or null ("No Response": the true state is not known).
function activeFor(power) {
    if (power === 'on' || power === 'warming') { return 1; }
    if (power === 'standby' || power === 'cooling' || power === 'error-standby') { return 0; }
    return null;
}

// What to do with a request, given the state the projector is in right now.
//   act:  press now        wait: hold the request until the projector settles
//   done: nothing to send  fail: nothing sent, and the request cannot be carried out
function decide(want, power) {
    if (want === 'off') {
        if (power === 'on') { return 'act'; }
        if (power === 'warming') { return 'wait'; }
        if (power === 'standby' || power === 'cooling' || power === 'error-standby') { return 'done'; }
        return 'fail';
    }
    if (power === 'standby') { return 'act'; }
    if (power === 'cooling') { return 'wait'; }
    if (power === 'on' || power === 'warming') { return 'done'; }
    return 'fail';
}

module.exports = { powerFromCode, describe, activeFor, decide };
