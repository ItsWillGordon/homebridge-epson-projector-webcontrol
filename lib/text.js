// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// Text that arrives from outside (a sign-in realm from the projector, a light name from the Hue bridge, a name typed
// in Home) is made safe before it goes into a log line: control characters become spaces, so it cannot start a new
// line or colour the terminal, and it is cut to a sensible length.

const MAX = 80;

function plain(value, max = MAX) {
    const text = String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, max)}...` : text;
}

module.exports = { plain };
