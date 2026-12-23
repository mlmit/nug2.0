// The /ignore list: factoid keys the bot neither stores nor responds to. It is shared by the whole server,
// matches the whole key in any case, and leaves existing factoids in place so un-ignoring restores them.
const log = require('./log.js');
const db = require('../db/dbConnector.js');
const { changeFactoids } = require('./factoidHistory.js');

const ready = changeFactoids(tx => tx.run(`CREATE TABLE IF NOT EXISTS factoid_ignore (
    factoid_key TEXT PRIMARY KEY COLLATE NOCASE,
    added_by TEXT NOT NULL,
    added_at TEXT NOT NULL
)`)).catch(err => log.error('factoid', 'Error creating factoid_ignore', err));

const SELECT = 'SELECT 1 FROM factoid_ignore WHERE factoid_key = ?';

// key must already be normalized (see normalizeKey). Pass the transaction when inside changeFactoids.
async function isIgnored(key, tx) {
    if (tx) {
        return Boolean(await tx.get(SELECT, [key]));
    }
    await ready;
    return new Promise((resolve, reject) => {
        db.suxdb.get(SELECT, [key], (err, row) => (err ? reject(err) : resolve(Boolean(row))));
    });
}

// Resolves to false if the key was already on the list
async function addIgnore(key, userId) {
    return changeFactoids(async (tx) => Boolean(await tx.run(
        `INSERT OR IGNORE INTO factoid_ignore (factoid_key, added_by, added_at) VALUES (?, ?, datetime('now'))`,
        [key, userId],
    )));
}

// Resolves to false if the key wasn't on the list
async function removeIgnore(key) {
    return changeFactoids(async (tx) => Boolean(await tx.run('DELETE FROM factoid_ignore WHERE factoid_key = ?', [key])));
}

module.exports = { isIgnored, addIgnore, removeIgnore, ready };
