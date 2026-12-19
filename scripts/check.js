// Smoke test: loads every command, event and helper without logging in to Discord,
// and checks that the native modules (canvas, sqlite3) work. Exits non-zero on any failure.
// Usage: node scripts/check.js   (needs a config.json; a dummy one with placeholder values is fine)
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const failures = [];
const fail = (what, err) => failures.push(`${what}: ${err?.message ?? err}`);

async function main() {
	// Commands: every file must export data + execute, data must serialise, names must be unique
	const names = new Set();
	let commandCount = 0;
	const commandsDir = path.join(root, 'commands');
	for (const folder of fs.readdirSync(commandsDir)) {
		const dir = path.join(commandsDir, folder);
		if (!fs.statSync(dir).isDirectory()) continue;
		for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.js'))) {
			const rel = `commands/${folder}/${file}`;
			try {
				const command = require(path.join(dir, file));
				if (!command.data || typeof command.execute !== 'function') {
					throw new Error('missing data or execute');
				}
				const json = command.data.toJSON();
				if (names.has(json.name)) throw new Error(`duplicate command name ${json.name}`);
				names.add(json.name);
				commandCount++;
			} catch (err) {
				fail(rel, err);
			}
		}
	}

	// Events: every file must export name + execute
	let eventCount = 0;
	for (const file of fs.readdirSync(path.join(root, 'events')).filter(f => f.endsWith('.js'))) {
		try {
			const event = require(path.join(root, 'events', file));
			if (!event.name || typeof event.execute !== 'function') throw new Error('missing name or execute');
			eventCount++;
		} catch (err) {
			fail(`events/${file}`, err);
		}
	}

	// Helpers
	for (const file of fs.readdirSync(path.join(root, 'functions')).filter(f => f.endsWith('.js'))) {
		try {
			require(path.join(root, 'functions', file));
		} catch (err) {
			fail(`functions/${file}`, err);
		}
	}

	// Native modules
	try {
		const { createCanvas } = require('canvas');
		const png = createCanvas(10, 10).toBuffer('image/png');
		if (png.length === 0) throw new Error('empty PNG');
	} catch (err) {
		fail('canvas', err);
	}
	try {
		const sqlite3 = require('sqlite3');
		await new Promise((resolve, reject) => {
			const mem = new sqlite3.Database(':memory:');
			mem.get('SELECT sqlite_version() AS v', (err, row) => {
				mem.close();
				return err ? reject(err) : row?.v ? resolve() : reject(new Error('no version row'));
			});
		});
	} catch (err) {
		fail('sqlite3', err);
	}

	const { version } = require('discord.js');
	if (failures.length > 0) {
		console.error(`CHECK FAILED (${failures.length}):\n  ${failures.join('\n  ')}`);
		process.exit(1);
	}
	console.log(`CHECK OK: ${commandCount} commands, ${eventCount} events, discord.js ${version}, node ${process.version}`);
	// Open DB handles from loaded modules would keep the process alive
	process.exit(0);
}

main().catch(err => {
	console.error('CHECK FAILED:', err);
	process.exit(1);
});
