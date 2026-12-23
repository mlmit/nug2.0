const log = require('./log.js');
const db = require('../db/dbConnector.js');
const { changeFactoids } = require('./factoidHistory.js');
const { isIgnored, ready: ignoreListReady } = require('./factoidIgnore.js');

const MAX_KEY_LENGTH = 128;
const DISCORD_MAX_LENGTH = 2000;

// Keys keep the case they were taught with but match case-insensitively; this index keeps that lookup fast
db.suxdb.run(`CREATE INDEX IF NOT EXISTS factoids_key_nocase ON factoids (factoid_key COLLATE NOCASE)`, (err) => {
    if (err) {
        log.error('factoid', 'Error creating factoids_key_nocase index', err);
    }
});

// Removes a leading "Nug, " / "nug: " used to address the bot
function stripAddress(content) {
    return content.trim().replace(/^nug[,:]\s*/i, '');
}

// Turns a chat message into a lookup key: trimmed, "Nug," prefix and one trailing '?' removed
function normalizeKey(content) {
    return stripAddress(content).replace(/\?$/, '').trim();
}

// Keys were imported from infobot with a trailing space, so match with and without it
function keyVariants(key) {
    return [key, `${key} `, `${key}  `];
}

// Matches case-insensitively, preferring a key with the exact same case
function findFactoid(key, connection) {
    const get = connection
        ? connection.get
        : (sql, params) => new Promise((resolve, reject) => {
            db.suxdb.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
        });
    return get(
            `SELECT factoid_key, factoid_value FROM factoids WHERE factoid_key COLLATE NOCASE IN (?, ?, ?)
         ORDER BY factoid_key IN (?, ?, ?) DESC LIMIT 1`,
        [...keyVariants(key), ...keyVariants(key)],
    );
}

// Deletes every stored variant of the key, in any case; returns { key, value } of the forgotten factoid, or null
async function forgetFactoid(content, userId) {
    const key = normalizeKey(content);
    if (!key || key.length > MAX_KEY_LENGTH) {
        return null;
    }

    return changeFactoids(async (tx) => {
        const row = await findFactoid(key, tx);
        if (!row) {
            return null;
        }

        const where = 'WHERE factoid_key COLLATE NOCASE IN (?, ?, ?)';
        const doomed = await tx.all(`SELECT factoid_key, factoid_value FROM factoids ${where}`, keyVariants(key));
        for (const old of doomed) {
            await tx.record({ userId, action: 'forget', key: old.factoid_key, oldValue: old.factoid_value });
        }
        await tx.run(`DELETE FROM factoids ${where}`, keyVariants(key));
        return { key: row.factoid_key.trim(), value: row.factoid_value.trim() };
    });
}

// storedKey is the factoid_key exactly as stored (with its trailing space)
function incrementRequestedCount(storedKey) {
    db.suxdb.run(
        `UPDATE factoids SET requested_count = requested_count + 1 WHERE factoid_key = ?`,
        [storedKey],
        (err) => {
            if (err) {
                log.error('factoid', 'Error updating requested_count', err);
            }
        },
    );
}

// Discord allows at most 20 distinct reactions per message
const MAX_REACTIONS = 20;
const CUSTOM_EMOJI = /(<a?:\w+:\d+>)/;
const graphemes = new Intl.Segmenter();

// '{5}' at the start of an alternative: a 1-2 digit percentage chance of responding
const CHANCE = /^\{(\d{1,2})\}\s*/;

// Splits a <react> argument into emoji: custom '<:name:id>', bare emoji IDs, and unicode emoji
// with or without spaces between them
function parseReactions(arg) {
    const reactions = [];
    for (const token of arg.split(/\s+/).filter(Boolean)) {
        if (/^\d{17,20}$/.test(token)) {
            reactions.push(token);
            continue;
        }
        for (const part of token.split(CUSTOM_EMOJI).filter(Boolean)) {
            if (CUSTOM_EMOJI.test(part)) {
                reactions.push(part);
            } else {
                reactions.push(...Array.from(graphemes.segment(part), s => s.segment));
            }
        }
    }
    return [...new Set(reactions)].slice(0, MAX_REACTIONS);
}

// Infobot markup: '|' separates random alternatives (but not the ':|' emoticon),
// '<reply> x' sends x, '<action> x' sends *x*, '<react> 🎉 <:name:id>' reacts with those emoji,
// '$who' is the asker, anything else is "key is value". A leading '{NN}' on an alternative
// means it only fires NN% of the time (skipped when alwaysFire is set, e.g. for /random).
// Returns { content } or { reactions }, { skipped: true } if the chance roll failed,
// or null if the chosen alternative is empty
function formatFactoid(key, value, who, { alwaysFire = false } = {}) {
    const alternatives = value.split(/(?<!:)\|/).map(alt => alt.trim()).filter(Boolean);
    if (alternatives.length === 0) {
        return null;
    }

    let choice = alternatives[Math.floor(Math.random() * alternatives.length)].replace(/\$who/g, who);
    const chance = CHANCE.exec(choice);
    if (chance) {
        choice = choice.slice(chance[0].length);
        if (!alwaysFire && Math.random() * 100 >= Number(chance[1])) {
            return { skipped: true };
        }
    }
    if (/^<react>/i.test(choice)) {
        const reactions = parseReactions(choice.replace(/^<react>\s*/i, ''));
        return reactions.length > 0 ? { reactions } : null;
    }

    let text;
    if (/^<reply>/i.test(choice)) {
        text = choice.replace(/^<reply>\s*/i, '');
    } else if (/^<action>/i.test(choice)) {
        text = `*${choice.replace(/^<action>\s*/i, '')}*`;
    } else {
        text = `${key} is ${choice}`;
    }

    text = text.trim();
    if (!text) {
        return null;
    }
    return { content: text.length > DISCORD_MAX_LENGTH ? `${text.slice(0, DISCORD_MAX_LENGTH - 1)}…` : text };
}

// Returns the formatFactoid result ({ content }, { reactions } or { skipped }) for a message, or null if it doesn't match a factoid
async function getFactoidReply(content, who) {
    const key = normalizeKey(content);
    if (!key || key.length > MAX_KEY_LENGTH || await isIgnored(key)) {
        return null;
    }

    const row = await findFactoid(key);
    // '\N' is a NULL left over from the original export
    if (!row || row.factoid_value.trim() === '\\N') {
        return null;
    }
    const reply = formatFactoid(row.factoid_key.trim(), row.factoid_value, who);
    if (reply && !reply.skipped) {
        incrementRequestedCount(row.factoid_key);
    }
    return reply;
}

// Returns { key, value, createdBy, createdTime } of a random factoid, or null if there are none.
// ORDER BY random() scans the table, but that's ~50ms for the ~240k imported rows.
async function getRandomFactoid() {
    await ignoreListReady;
    return new Promise((resolve, reject) => {
        db.suxdb.get(
            `SELECT factoid_key, factoid_value, created_by, created_time FROM factoids
             WHERE trim(factoid_value) != '\\N'
             AND trim(factoid_key) COLLATE NOCASE NOT IN (SELECT factoid_key FROM factoid_ignore)
             ORDER BY random() LIMIT 1`,
            (err, row) => {
                if (err) {
                    return reject(err);
                }
                if (!row) {
                    return resolve(null);
                }
                resolve({
                    key: row.factoid_key.trim(),
                    value: row.factoid_value,
                    createdBy: parseCreatedBy(row.created_by),
                    createdTime: parseCreatedTime(row.created_time),
                });
            },
        );
    });
}

// created_by is a Discord user ID, or '\N'/empty for most infobot imports
function parseCreatedBy(createdBy) {
    return /^\d+$/.test(createdBy ?? '') ? createdBy : null;
}

// created_time is unix seconds (imports), 'YYYY-MM-DD HH:MM:SS' UTC (learned via datetime('now')), or '\N';
// returns unix seconds or null
function parseCreatedTime(createdTime) {
    if (typeof createdTime === 'number') {
        return createdTime;
    }
    const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(createdTime ?? '');
    if (!match) {
        return null;
    }
    const [, y, mo, d, h, mi, s] = match.map(Number);
    return Math.floor(Date.UTC(y, mo - 1, d, h, mi, s) / 1000);
}

module.exports = { getFactoidReply, getRandomFactoid, forgetFactoid, findFactoid, normalizeKey, stripAddress, formatFactoid, MAX_KEY_LENGTH };
