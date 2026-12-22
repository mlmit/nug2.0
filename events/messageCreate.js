const { Events, AttachmentBuilder, ChannelType } = require('discord.js');
const heicConvert = require('heic-convert');
const axios = require('axios');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const { getFactoidReply } = require('../functions/factoids.js');
const { learnFactoid } = require('../functions/learnFactoid.js');
const { isAllowedChannel } = require('../functions/allowedChannels.js');

// Create or open the SQLite database
const db = new sqlite3.Database(path.resolve(__dirname, '../db/seen.sqlite'), (err) => {
    if (err) {
        console.error('Error opening database:', err.message);
    } else {
        console.log('Connected to the SQLite database.');
        // Create the table if it doesn't exist
        db.run(`CREATE TABLE IF NOT EXISTS seen (
            user_id TEXT PRIMARY KEY,
            username TEXT,
            last_message TEXT,
            date TEXT,
            time TEXT
        )`);
    }
});
// Wait briefly on a locked database (e.g. during a backup) instead of failing with SQLITE_BUSY
db.configure('busyTimeout', 5000);

module.exports = {
    name: Events.MessageCreate,
    once: false,
    async execute(message) {
        if (message.author.bot) {
            return;
        };
        if (message.author.id === '1192487272457719858') {
            return;
        }
        // Log message details
        // member is null in DMs
        console.log(`Message from ${message.member?.displayName ?? message.author.username}: ${message.content}`);

        const inAllowedChannel = isAllowedChannel(message.channelId, message.channel);

        // /seen repeats this text, so only record what was said where the bot responds.
        // Private threads are left out even under an allowed channel.
        if (inAllowedChannel && message.channel.type !== ChannelType.PrivateThread) {
            // Record the user's last seen data in the SQLite database
            const userId = message.author.id;
            const username = message.author.tag;
            const content = message.content;
            const date = new Date();
            const dateString = date.toLocaleDateString();
            const timeString = date.toLocaleTimeString();

            // Insert or update the user's last seen data in the database
            db.run(`INSERT INTO seen (user_id, username, last_message, date, time) 
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(user_id) DO UPDATE SET 
                    username = excluded.username,
                    last_message = excluded.last_message,
                    date = excluded.date,
                    time = excluded.time`, [userId, username, content, dateString, timeString], (err) => {
                if (err) {
                    console.error('Error updating seen data:', err.message);
                }
            });
        }

        // Everything below except HEIC conversion only runs in the allowed channels

        // Check for specific commands and actions

        // Randomly react to about 1 in 20 of Dromio's messages
        if (inAllowedChannel && message.author.id === '152091588162617345' && Math.random() < 1 / 20) {
            message.react('555924565310570497').catch(err => console.error('Error adding random reaction:', err.message));
        }

        // Reply with a factoid when the message (optionally ending in '?') matches a factoid_key,
        // otherwise learn from "x is y", "no, x is y" and "x is also y"

        if (inAllowedChannel) {
            try {
                const who = message.member?.displayName ?? message.author.username;
                const factoid = await getFactoidReply(message.content, who);
                if (factoid?.reactions) {
                    // React in order; skip anything Discord rejects (e.g. text or an emoji from another server)
                    for (const emoji of factoid.reactions) {
                        await message.react(emoji).catch(err => console.error(`Error reacting with ${emoji}:`, err.message));
                    }
                } else if (!factoid?.skipped) {
                    // A '{NN}' factoid that lost its roll stays quiet instead of learning from the message
                    const reply = factoid?.content ?? await learnFactoid(message.content, message.author.id);
                    if (reply) {
                        await message.channel.send({ content: reply, allowedMentions: { parse: [] } });
                    }
                }
            } catch (error) {
                console.error('Error handling factoid:', error);
            }
        }

        // Handle HEIC file attachments

        if (message.attachments.size > 0) {
            const attachmentsArray = Array.from(message.attachments.values());

            for (const attachment of attachmentsArray) {
                if (attachment.name.endsWith('HEIC') || attachment.name.endsWith('heic')) {
                    try {
                        // Download the HEIC
                        const response = await axios.get(attachment.url, {
                            responseType: 'arraybuffer',
                        });

                        const buffer = Buffer.from(response.data);

                        // Convert the HEIC to JPEG
                        const outputBuffer = await heicConvert({
                            buffer: buffer,
                            format: 'JPEG',
                            quality: 1,
                        });

                        // Send the JPEG back to the channel
                        const filename = `${attachment.name.split('.')[0]}.jpg`;
                        const attachmentFile = new AttachmentBuilder(outputBuffer, { name: filename });
                        await message.channel.send({ content: 'Converted HEIC to JPEG:', files: [attachmentFile] });
                    } catch (error) {
                        console.error(`Error occurred: ${error}`);
                        await message.channel.send('An error occurred while converting the image.');
                    }
                }
            }    
            return;
        }    
    },
};