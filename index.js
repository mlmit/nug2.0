const { Client, Collection, GatewayIntentBits } = require('discord.js');
const fs = require('node:fs');
const path = require('node:path');
const { token, kumaPushUrl } = require('./config.json');
const { startKumaCheckin } = require('./functions/kumaCheckin.js');
const { startBackupSchedule } = require('./functions/dbBackup.js');
const log = require('./functions/log.js');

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
			log.warn('startup', `The command at ${filePath} is missing a required "data" or "execute" property`);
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
process.on('unhandledRejection', error => log.error('process', 'Unhandled promise rejection', error));
// Still exits, as Node would by default, so pm2 restarts the bot
process.on('uncaughtException', error => {
	log.error('process', 'Uncaught exception, exiting', error);
	process.exit(1);
});
client.on('error', error => log.error('discord', 'Client error', error));
client.on('warn', message => log.warn('discord', message));
client.on('shardError', (error, id) => log.error('discord', `Shard ${id} error`, error));
client.on('shardDisconnect', (event, id) => log.warn('discord', `Shard ${id} disconnected (code ${event.code})`));
client.on('shardReconnecting', id => log.info('discord', `Shard ${id} reconnecting`));
client.on('shardResume', (id, replayed) => log.info('discord', `Shard ${id} resumed (${replayed} events replayed)`));

startKumaCheckin(client, kumaPushUrl);

// Back up the SQLite databases every 24 hours, keeping 5 copies of each
startBackupSchedule();

client.login(token);
