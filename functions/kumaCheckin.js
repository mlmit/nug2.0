const log = require('./log.js');
const { Status } = require('discord.js');

const INTERVAL_MS = 59000;
// Discord heartbeats are about 41s apart, so this allows for two missed ones
const MAX_HEARTBEAT_AGE_MS = 130000;

// Returns null when the gateway connection is working, otherwise why it isn't.
// client.isReady() is not enough: the manager stays "Ready" after a shard disconnects.
function discordProblem(client, now = Date.now()) {
	if (!client.isReady()) return 'client not ready';
	const shards = [...client.ws.shards.values()];
	if (!shards.length) return 'no shards';
	for (const shard of shards) {
		if (shard.status !== Status.Ready) return `shard ${shard.id} is ${Status[shard.status]}`;
		// -1 until the first heartbeat is acknowledged
		if (shard.lastPingTimestamp !== -1 && now - shard.lastPingTimestamp > MAX_HEARTBEAT_AGE_MS) {
			return `shard ${shard.id} heartbeat is stale`;
		}
	}
	return null;
}

// Push "up" to an Uptime Kuma push monitor, only while Discord is connected.
// When it isn't, nothing is sent and the monitor goes down on its own.
function startKumaCheckin(client, pushUrl) {
	if (!pushUrl) {
		log.info('kuma', 'Uptime Kuma check-in disabled: no kumaPushUrl in config.json');
		return null;
	}
	let lastProblem = null;
	const report = problem => { // log changes only, not every minute
		if (problem === lastProblem) return;
		lastProblem = problem;
		if (problem) log.error('kuma', `Uptime Kuma check-in not sent or failed: ${problem}`);
		else log.info('kuma', 'Uptime Kuma check-in recovered');
	};

	async function checkin() {
		const problem = discordProblem(client);
		if (problem) return report(problem);
		try {
			const url = new URL(pushUrl);
			url.search = new URLSearchParams({ status: 'up', msg: 'OK', ping: Math.max(0, Math.round(client.ws.ping)) });
			const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
			report(response.ok ? null : `Kuma answered HTTP ${response.status}`);
		} catch (error) {
			// Never let a Kuma outage take the bot down. The URL holds the token, so log only the message.
			report(error.message === 'Invalid URL' ? 'kumaPushUrl is not a valid URL' : error.message);
		}
	}

	return setInterval(checkin, INTERVAL_MS);
}

module.exports = { startKumaCheckin, discordProblem };
