// William Gordon, 2026. All rights reserved. See LICENSE.
'use strict';
// Secret files (projector passwords, the Hue key). Each holds one value and nothing else. The value is read at the
// moment it is needed, so a file created or changed later is picked up without a restart. The value itself is
// never logged; problems with the file are logged once each. Only a small regular file is ever read, so a path
// that points at a folder, a device or a large file by mistake is reported and never opened.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_BYTES = 4096;

// The file cannot give a value yet (missing, empty, not a plain file, unreadable). The message never holds the value.
class SecretMissingError extends Error {}

function expandHome(file, home = os.homedir()) {
    if (file === '~') { return home; }
    return file.startsWith('~/') ? path.join(home, file.slice(2)) : file;
}

function isInside(file, dir) {
    const relative = path.relative(path.resolve(dir), path.resolve(file));
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

// Plain-word problems with the file's place and permissions. None of them stops the file being used.
function problemsWith(file, stat, homebridgeDir) {
    const problems = [];
    if (stat.mode & 0o077) {
        problems.push(`can be read by other users (mode ${(stat.mode & 0o777).toString(8)}). Fix: chmod 600 ${file}`);
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
        problems.push('belongs to a different user from the one running Homebridge');
    }
    if (homebridgeDir && isInside(file, homebridgeDir)) {
        problems.push(`is inside ${homebridgeDir}, which is copied into every Homebridge backup. Move it to ~/.config/epson-projector/`);
    }
    return problems;
}

class SecretFile {
    constructor({ file, what, log, label, homebridgeDir }) {
        this.file = file;
        this.what = what;              // e.g. "web control password file"
        this.log = log;
        this.label = label;
        this.homebridgeDir = homebridgeDir;
        this.warned = new Set();
    }

    read() {
        let stat;
        try { stat = fs.statSync(this.file); }
        catch (error) {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') { throw new SecretMissingError(`the ${this.what} ${this.file} does not exist yet`); }
            throw new SecretMissingError(`the ${this.what} ${this.file} cannot be read (${error.code || 'error'})`);
        }
        if (!stat.isFile()) { throw new SecretMissingError(`the ${this.what} ${this.file} is not a plain file`); }
        if (stat.size > MAX_BYTES) { throw new SecretMissingError(`the ${this.what} ${this.file} is too large to be a password or key file (over ${MAX_BYTES} bytes)`); }
        for (const problem of problemsWith(this.file, stat, this.homebridgeDir)) {
            if (!this.warned.has(problem)) {
                this.warned.add(problem);
                this.log.warn(`${this.label}: the ${this.what} ${this.file} ${problem}`);
            }
        }
        let value;
        try { value = fs.readFileSync(this.file, 'utf8').replace(/[\r\n]+$/, ''); }
        catch (error) { throw new SecretMissingError(`the ${this.what} ${this.file} cannot be read (${error.code || 'error'})`); }
        if (!value) { throw new SecretMissingError(`the ${this.what} ${this.file} is empty`); }
        return value;
    }
}

module.exports = { SecretFile, SecretMissingError, expandHome };
