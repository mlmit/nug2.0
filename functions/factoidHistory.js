// Every change to a factoid goes through changeFactoids, which saves what was there before in
// factoid_history. The change and its history row are committed together or not at all.
const path = require('node:path');
const sqlite3 = require('sqlite3');
const { dbPathSux } = require('../paths.json');
const log = require('./log.js');

// A connection of its own, so other queries can't end up inside one of these transactions
const connection = new sqlite3.Database(path.resolve(__dirname, '..', dbPathSux));
connection.configure('busyTimeout', 5000);

const call = (method, sql, params = []) => new Promise((resolve, reject) => {
    connection[method](sql, params, function done(err, result) {
        if (err) return reject(err);
        resolve(method === 'run' ? this.changes : result);
    });
});
const tx = {
    run: (sql, params) => call('run', sql, params),
    get: (sql, params) => call('get', sql, params),
    all: (sql, params) => call('all', sql, params),
    // action is learn, replace, append or forget; key and values are stored exactly as in factoids
    record: ({ userId, action, key, oldValue = null, newValue = null }) => call(
        'run',
        `INSERT INTO factoid_history (changed_at, user_id, action, factoid_key, old_value, new_value)
         VALUES (datetime('now'), ?, ?, ?, ?, ?)`,
        [userId, action, key, oldValue, newValue],
    ),
};

// One transaction at a time
let queue = tx.run(`CREATE TABLE IF NOT EXISTS factoid_history (
    id INTEGER PRIMARY KEY,
    changed_at TEXT NOT NULL,
    user_id TEXT,
    action TEXT NOT NULL,
    factoid_key TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT
)`).catch(err => log.error('factoid', 'Error creating factoid_history', err));

function changeFactoids(work) {
    const result = queue.then(async () => {
        await tx.run('BEGIN IMMEDIATE');
        try {
            const value = await work(tx);
            await tx.run('COMMIT');
            return value;
        } catch (error) {
            await tx.run('ROLLBACK').catch(err => log.error('factoid', 'Rollback failed', err));
            throw error;
        }
    });
    queue = result.catch(() => {}); // the caller handles the failure
    return result;
}

module.exports = { changeFactoids };
