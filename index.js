const { Client, Collection, GatewayIntentBits } = require('discord.js');
const fs = require('node:fs');
const path = require('node:path');
const { token } = require('./config.json');
const { startBackupSchedule } = require('./functions/dbBackup.js');

// Nothing the bot sends may ping anyone, since it often repeats what users typed
const client = new Client({ allowedMentions: { parse: [] }, intents: [ GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildIntegrations, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildEmojisAndStickers, GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.GuildMessageTyping, GatewayIntentBits.GuildWebhooks, GatewayIntentBits.GuildPresences, GatewayIntentBits.DirectMessages ] });

client.commands = new Collection();
const foldersPath = path.join(__dirname, 'commands');
const commandFolders = fs.readdirSync(foldersPath);

for (const folder of commandFolders) {
	const commandsPath = path.join(foldersPath, folder);
	const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith('.js'));
	for (const file of commandFiles) {
		const filePath = path.join(commandsPath, file);
		const command = require(filePath);
		if ('data' in command && 'execute' in command) {
			client.commands.set(command.data.name, command);
		} else {
			console.log(`[WARNING] The command at ${filePath} is missing a required "data" or "execute" property.`);
		}
	}
}

const eventsPath = path.join(__dirname, 'events');
const eventFiles = fs.readdirSync(eventsPath).filter(file => file.endsWith('.js'));

for (const file of eventFiles) {
	const filePath = path.join(eventsPath, file);
	const event = require(filePath);
	if (event.once) {
		client.once(event.name, (...args) => event.execute(...args));
	} else {
		client.on(event.name, (...args) => event.execute(...args));
	}
}
// Log errors instead of letting them crash the process (Node exits on an unhandled rejection)
process.on('unhandledRejection', error => console.error('Unhandled promise rejection:', error));
client.on('error', error => console.error('Discord client error:', error));

function kumaCheckin() {
	// If Uptime Kuma is down, a failed push must not take the bot down with it
	fetch('http://10.10.0.22:3001/api/push/M9qRCu4fyj?status=up&msg=OK&ping=')
		.catch(error => console.error('Uptime Kuma check-in failed:', error.message));
};

setInterval(kumaCheckin, 59000);

// Back up the SQLite databases every 24 hours, keeping 5 copies of each
startBackupSchedule();

client.login(token);
