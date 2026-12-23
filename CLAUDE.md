# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

nug2.0 is a Discord bot built on discord.js v14 (CommonJS, plain JavaScript). It serves one guild with slash commands and also reacts passively to messages. `package.json` defines no scripts, tests or linter.

## Commands

```bash
npm ci                       # canvas and sqlite3 are native modules; requires Node >= 20.17
node deploy-commands.js      # register slash commands with the guild in config.json
node index.js                # run the bot directly
pm2 restart nug              # production: runs under a globally installed pm2 (not a project dependency)
```

You must rerun `deploy-commands.js` whenever you add a command, remove one, or change a command's `data` (name, description or options). Changes inside `execute` only need a bot restart.

## Configuration

- `config.json` is gitignored. Use `config.example` as the template, but it lists only some of the keys the code reads. The full set is: `token`, `clientId`, `guildId`, `wolframID`, `wolframAPI`, `imgFlipUser`, `imgFlipPass`, `alphaVantageKey`, `theCatAPI` and `theDogAPI`. Modules load keys directly with `require('../config.json')`.
- `discordusers.json` (gitignored, optional) maps nicknames to Discord user IDs (for example `doomID`). No code currently reads it.
- Some IDs are hardcoded: the emoji announcement channel in `events/emojiCreate.js`, and an ignored user ID in `messageCreate.js`.
- Uptime Kuma: `functions/kumaCheckin.js` pushes to `kumaPushUrl` in `config.json` (optional; it holds the token, so keep it out of git) every 59s, only while every gateway shard is Ready with a recent heartbeat. Don't rely on `client.isReady()`: it stays true after a disconnect. When unhealthy nothing is sent, so the monitor goes down by its own timeout.

## Architecture

- **Dynamic loading:** `index.js` and `deploy-commands.js` both scan `commands/<category>/*.js`, one directory level deep. Each command module exports `{ data: SlashCommandBuilder, execute(interaction) }`, and a file missing either export is skipped with a warning. To add a command, drop a file into a category folder (`fun/` or `utility/`). No registration list needs editing. `help.js` builds its output from `client.commands`.
- **Events:** each `events/*.js` file exports `{ name, once?, execute }` and is wired up automatically. `interactionCreate.js` dispatches slash commands and owns the generic error reply. `messageCreate.js` handles non-command behavior on every message: it upserts the `seen` table, adds keyword reactions, and converts HEIC attachments to JPEG.
- **Channel allowlist:** `functions/allowedChannels.js` lists the channels the bot responds in (#general-gamers and #test, plus threads inside them). `interactionCreate.js` rejects slash commands elsewhere with a private message, and `messageCreate.js` only runs factoids and reactions there. `/seen` only records messages from allowed channels (not private threads), so it can't repeat private conversations; rows recorded before 2026-12-22 were kept. HEIC conversion runs in every channel. The client sets `allowedMentions: { parse: [] }`, so nothing the bot sends pings anyone.
- **Shared helpers:** reusable code lives in `functions/`, including RedGifs search (`redgifsSearch.js`: no API key; its temporary token is bound to the server IP and User-Agent, and it keeps an in-memory list of recent picks to avoid repeats), URL validation and `convertMS`.
- **SQLite (two DBs in `db/`, both gitignored):**
  - `seen.sqlite`: `messageCreate.js` and `commands/utility/seen.js` each open their own connection via a path relative to `__dirname`.
  - `doomsux.sqlite` (table `doomsuxes`): accessed through `db/dbConnector.js`, which also exports a `seendb` connection.
  - **Backups:** `functions/dbBackup.js`, started from `index.js`, snapshots both DBs into `db/backups/` (gitignored) with `VACUUM INTO`. It checks hourly, backs up when the newest copy is 24h old, verifies each copy with `quick_check`, and keeps 5 per database. Connections set a `busyTimeout` so writes wait out a backup instead of failing.
  - **Factoid history:** `factoid_history` in `doomsux.sqlite` records who changed what (learn, replace, append, forget) with the old and new values, and is kept indefinitely. All factoid writes must go through `changeFactoids` in `functions/factoidHistory.js` (only `requested_count` is exempt). `/forget` does not erase the history copy; purging one means deleting its rows, and it remains in older database backups until they expire.
  - **Ignore list:** `factoid_ignore` in `doomsux.sqlite` (`functions/factoidIgnore.js`, toggled by `/ignore`) holds keys the bot neither learns nor says, including in `/random`. It matches the whole key, case-insensitively, and leaves existing factoids in place; `/forget` still works on them. Any new code that stores or says factoids must check it.
  - `dbConnector.js` resolves the entries in `paths.json` relative to the repo root, so keep them relative (e.g. `db/doomsux.sqlite`) and don't use absolute paths.
- Import builders and constants from `discord.js`, not `@discordjs/builders` (it's only a transitive dependency). Use `flags: MessageFlags.Ephemeral` for private replies; `ephemeral: true` is deprecated.
- `package.json` `overrides` fix security advisories in transitive dependencies:
  - `mathjs` ^15 (used by the dice roller). Retest `/roll` if you change it.
  - `node-gyp` ^13 and `tar` ^8, because sqlite3 6.0.1 pins node-gyp 12.x and tar ^7. These are only used when sqlite3 builds from source. That build was verified with the overrides in place. Drop them once sqlite3 ships newer pins.
- `allowScripts` in `package.json` is npm 11's per-version install-script allowlist. Only canvas and sqlite3 are approved. After bumping either one, run `npm install-scripts approve canvas sqlite3`; otherwise its native build is skipped.

## Logging

- Use `functions/log.js` (`info`, `warn`, `error(source, message, err)`), not `console`, in bot code. pm2 captures the output.
- Never log message text, command arguments, request settings or response bodies; chat history already lives on Discord. Pass errors as the third argument, so only name, message, code, status and stack are written.
- `interactionCreate.js` logs one line per slash command (who, ok/FAILED, duration) through `log.runCommand`; `log.error` during a command marks it failed. Errors in database callbacks that finish after `execute` returns are logged but don't change that line.
- `scripts/update-deps.sh` waits for the `Ready! Logged in as` line, so keep that text.

## Maintenance

- `node scripts/check.js` is the smoke test. It loads every command, event and helper without logging in, checks command names are unique, and exercises canvas and sqlite3. It needs a `config.json`, but placeholder values work.
- `scripts/update-deps.sh` runs weekly (as user hermes). The Hermes VM pipes its own copy over SSH (`~/.hermes/profiles/nug-manager/scripts/update-deps.sh`), so after editing the script here, copy it there; manual runs use `bash -s -- --report-only < update-deps.sh`. It applies patch/minor and non-breaking audit updates in `~/nug-staging`, skipping releases younger than 7 days (security fixes included) and never downgrading, without running any package code (`--ignore-scripts`). Install scripts and the smoke test then run as `nugtest` (no keys, no sudo, can't read `/opt/nug`), from a copy that is never read back. `/opt/nug` is `hermes:nug` mode 3770 (sticky) and `.git` is owned by hermes and read-only to `nug`, so the bot can't change git settings hermes would act on. Because it is sticky, hermes can't open top-level files owned by `nug` with `>`; write a temp file and `cp` it over. It installs beside the live tree, swaps `node_modules`, restarts and waits for the Ready line; on failure it swaps the previous `node_modules` back. A lock stops overlapping runs, and an interrupted deploy is undone by the next run. On success it commits and pushes. Majors are reported only. An audit that can't run is reported as NOT CHECKED. It refuses to run if `/opt/nug` has uncommitted changes or isn't at `deploy/master`.
- Node comes from the nodesource apt repo and is updated with OS patching. pm2 is installed globally as root, so the VM admin has to run `sudo npm i -g pm2` and then `sudo -u nug -H pm2 update`.
