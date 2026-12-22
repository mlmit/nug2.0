// Operational logging. pm2 captures stdout/stderr; logrotate handles the files.
// Never pass message text, command arguments, request settings or response bodies to these.
const { AsyncLocalStorage } = require('node:async_hooks');

const MAX_LENGTH = 500;
const context = new AsyncLocalStorage();

// One line, bounded, with URL query strings removed (that's where API keys go)
function clean(text) {
    const line = String(text).replace(/\?[^\s"'|]*=[^\s"'|]*/g, '?[redacted]').replace(/[\r\n]+/g, ' | ');
    return line.length > MAX_LENGTH ? `${line.slice(0, MAX_LENGTH)}…` : line;
}

// Only name, message, code, status and stack frames. Printing a whole error object can include
// request settings (API keys) and request bodies (message text).
function describeError(error) {
    if (!(error instanceof Error)) {
        return clean(typeof error === 'object' && error !== null ? error.message ?? 'non-Error object' : error);
    }
    const status = error.status ?? error.response?.status;
    const details = [
        error.code !== undefined && `code=${error.code}`,
        status !== undefined && `status=${status}`,
        error.cause?.message && `cause=${error.cause.message}`,
    ].filter(Boolean);
    const summary = clean([`${error.name}: ${error.message}`, ...details].join(' '));
    const frames = String(error.stack ?? '').split('\n').filter(line => /^\s+at /.test(line)).slice(0, 8);
    return [summary, ...frames.map(clean)].join('\n');
}

function write(stream, level, source, message, error) {
    const running = context.getStore();
    let line = `${new Date().toISOString()} ${level} [${source}] ${clean(message)}`;
    if (running && level !== 'INFO') {
        line += ` (during ${running.label})`;
    }
    if (error !== undefined) {
        line += `: ${describeError(error)}`;
    }
    stream(line);
}

const info = (source, message) => write(console.log, 'INFO', source, message);
const warn = (source, message, error) => write(console.error, 'WARN', source, message, error);
function error(source, message, err) {
    const running = context.getStore();
    if (running) {
        running.failed = true;
    }
    write(console.error, 'ERROR', source, message, err);
}

// Runs a slash command and logs one line for it: who ran it, whether it worked and how long it took.
// Anything logged with error() while it runs counts as a failure, since most commands catch their own errors.
async function runCommand(name, user, execute) {
    const state = { label: `/${name} by ${user.username} (${user.id})`, failed: false };
    const started = Date.now();
    try {
        await context.run(state, execute);
    } catch (err) {
        context.run(state, () => error('command', 'Command threw', err));
        throw err;
    } finally {
        info('command', `${state.label} ${state.failed ? 'FAILED' : 'ok'} ${Date.now() - started}ms`);
    }
}

module.exports = { info, warn, error, runCommand, describeError };
