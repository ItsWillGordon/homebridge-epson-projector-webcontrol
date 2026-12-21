// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// Makes a throwaway self-signed TLS certificate in memory, so the tests can run a stand-in Hue bridge over TLS on
// 127.0.0.1. A new key pair is generated on every call and nothing is written to disk.
const crypto = require('node:crypto');

function der(tag, ...parts) {
    const body = Buffer.concat(parts);
    const length = body.length < 128 ? Buffer.from([body.length])
        : body.length < 256 ? Buffer.from([0x81, body.length])
            : Buffer.from([0x82, body.length >> 8, body.length & 0xff]);
    return Buffer.concat([Buffer.from([tag]), length, body]);
}

const seq = (...parts) => der(0x30, ...parts);
const utcTime = (date) => der(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));
const ECDSA_SHA256 = seq(der(0x06, Buffer.from([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])));

// { key, cert } as PEM text, for tls.createServer.
function selfSigned(commonName = 'test bridge') {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const name = seq(der(0x31, seq(der(0x06, Buffer.from([0x55, 0x04, 0x03])), der(0x0c, Buffer.from(commonName)))));
    const day = 24 * 60 * 60 * 1000;
    const tbs = seq(
        der(0xa0, der(0x02, Buffer.from([2]))),                                   // version 3
        der(0x02, Buffer.concat([Buffer.from([1]), crypto.randomBytes(8)])),      // serial number
        ECDSA_SHA256,
        name,
        seq(utcTime(new Date(Date.now() - day)), utcTime(new Date(Date.now() + day))),
        name,
        publicKey.export({ type: 'spki', format: 'der' }),
    );
    const signature = crypto.sign('sha256', tbs, privateKey);
    const certificate = seq(tbs, ECDSA_SHA256, der(0x03, Buffer.from([0]), signature));
    const lines = certificate.toString('base64').match(/.{1,64}/g).join('\n');
    return {
        key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        cert: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`,
        sha256: crypto.createHash('sha256').update(certificate).digest('hex'),
    };
}

module.exports = { selfSigned };
