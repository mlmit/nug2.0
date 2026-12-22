const { Events } = require('discord.js');
const { execFileSync } = require('node:child_process');
const log = require('../functions/log.js');
const { version } = require('../package.json');

function commit() {
	try {
		return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
	} catch {
		return 'unknown';
	}
}

module.exports = {
	name: Events.ClientReady,
	once: true,
	execute(client) {
		// scripts/update-deps.sh waits for "Ready! Logged in as"
		log.info('startup', `Ready! Logged in as ${client.user.tag} (version ${version}, commit ${commit()}, node ${process.version})`);
	},
};
