const log = require('../functions/log.js');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const { dbPathSux, dbPathSeen } = require('../paths.json');

// paths.json entries are relative to the repo root
const rootDir = path.resolve(__dirname, '..');

let suxdb = new sqlite3.Database(path.resolve(rootDir, dbPathSux), (err) => {
    if (err) {
        log.error('db', 'Error opening doomsux database', err);
    }
    log.info('db', 'Connected to doomsux database');
});

let seendb = new sqlite3.Database(path.resolve(rootDir, dbPathSeen), (err) => {
    if (err) {
        log.error('db', 'Error opening seen database', err);
    }
    log.info('db', 'Connected to seen database');
});

// Wait briefly on a locked database (e.g. during a backup) instead of failing with SQLITE_BUSY
suxdb.configure('busyTimeout', 5000);
seendb.configure('busyTimeout', 5000);

module.exports = { suxdb, seendb };
