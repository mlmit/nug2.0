const { changeFactoids } = require('./factoidHistory.js');
const { isIgnored } = require('./factoidIgnore.js');
const { findFactoid, normalizeKey, stripAddress, MAX_KEY_LENGTH } = require('./factoids.js');

// Statements starting with these are questions, not facts ("what is love")
const QUESTION_WORDS = /^(what|who|where|when|why|how|which)\b/i;

// Parses "<key> is/are <value>", "no, <key> is <value>" and "<key> is also <value>",
// optionally addressed as "Nug, ...". The value may start with '{NN}', a percentage chance of responding.
function parseStatement(content) {
    const text = stripAddress(content);
    if (!text || text.endsWith('?') || text.includes('\n')) {
        return null;
    }

    const correction = /^no,\s*(.+)$/i.exec(text);
    const body = correction ? correction[1] : text;
    const parts = /^(.+?)\s+(is|are)\s+(also\s+)?(.+)$/i.exec(body);
    if (!parts) {
        return null;
    }

    const key = normalizeKey(parts[1]);
    const verb = parts[2].toLowerCase();
    const value = parts[4].trim();
    if (!key || key.length > MAX_KEY_LENGTH || QUESTION_WORDS.test(key) || !value) {
        return null;
    }

    let mode = 'add';
    if (correction) {
        mode = 'replace';
    } else if (parts[3]) {
        mode = 'append';
    }
    // formatFactoid always says "key is value", so keep "are" by storing the whole sentence as a <reply>,
    // after any '{NN}' chance prefix
    let stored = value;
    if (verb === 'are') {
        const [, chance = '', rest] = /^(\{\d{1,2}\}\s*)?(.*)$/.exec(value);
        stored = `${chance}<reply> ${key} are ${rest}`;
    }
    return { key, value: stored, mode };
}

// Infobot-style alternatives are joined with '|'; plain text reads better joined with ' or '
function appendValue(existing, addition) {
    const usesMarkup = /<reply>|<action>|<react>|\||^\s*\{\d{1,2}\}/i.test(existing) || /^(<reply>|<action>|<react>|\{\d{1,2}\})/i.test(addition);
    return `${existing.trim()}${usesMarkup ? '|' : ' or '}${addition}`;
}

// Learns from a chat message; returns an acknowledgement for corrections and additions, otherwise null.
// Plain "x is y" learning is silent and never overwrites an existing factoid, like infobot.
async function learnFactoid(content, authorId) {
    const statement = parseStatement(content);
    if (!statement) {
        return null;
    }

    const { key, value, mode } = statement;
    // Most "x is y" chatter about a known key changes nothing, so don't open a transaction for it
    if (await isIgnored(key) || (mode === 'add' && await findFactoid(key))) {
        return null;
    }

    return changeFactoids(async (tx) => {
        // Checked again here in case /ignore landed while this was queued
        if (await isIgnored(key, tx)) {
            return null;
        }

        const existing = await findFactoid(key, tx);

        if (!existing) {
            // Keys and values are stored with the padding the original infobot import used
            const added = await tx.run(
                `INSERT OR IGNORE INTO factoids (factoid_key, factoid_value, created_by, created_time, requested_count)
                 VALUES (?, ?, ?, datetime('now'), 0)`,
                [`${key} `, ` ${value}`, authorId],
            );
            if (added) {
                await tx.record({ userId: authorId, action: 'learn', key: `${key} `, newValue: ` ${value}` });
            }
            return mode === 'add' ? null : `OK, I'll remember "${key}".`;
        }

        if (mode === 'add') {
            return null;
        }

        const newValue = mode === 'replace' ? value : appendValue(existing.factoid_value, value);
        await tx.run(
            `UPDATE factoids SET factoid_value = ?, created_by = ?, created_time = datetime('now') WHERE factoid_key = ?`,
            [` ${newValue}`, authorId, existing.factoid_key],
        );
        await tx.record({
            userId: authorId,
            action: mode,
            key: existing.factoid_key,
            oldValue: existing.factoid_value,
            newValue: ` ${newValue}`,
        });
        const storedKey = existing.factoid_key.trim();
        return mode === 'replace' ? `OK, "${storedKey}" has been updated.` : `OK, added that to "${storedKey}".`;
    });
}

module.exports = { learnFactoid, parseStatement, appendValue };
