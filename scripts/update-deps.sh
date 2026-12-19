#!/usr/bin/env bash
# Weekly dependency maintenance for the production bot on nug2026.
# Run as the hermes user from anywhere:  bash /opt/nug/scripts/update-deps.sh [--report-only]
#
# 1. Reports versions: Node, pm2, npm outdated, npm audit.
# 2. Applies in-range (patch/minor) updates and non-breaking audit fixes in a staging copy,
#    then runs scripts/check.js there.
# 3. If anything changed and staging passed: deploys package.json + package-lock.json to /opt/nug,
#    runs `npm ci` and the check as nug, restarts pm2, and waits for "Ready! Logged in as".
#    On any failure it restores the previous lockfile and node_modules and restarts again.
# 4. Commits and pushes to the deploy remote.
# Major version bumps are never applied; they're only listed. Final line is RESULT: <status>.
set -uo pipefail

APP=/opt/nug
STAGE="$HOME/nug-staging"
REPORT_ONLY=0
[[ "${1:-}" == "--report-only" ]] && REPORT_ONLY=1
NUG() { sudo -u nug -H "$@"; }
say() { printf '%s\n' "$*"; }
# Remaining production advisories, e.g. "0 vulnerabilities" or "2 high, 1 moderate"
audit_summary() { (cd "$APP" && NUG npm audit --omit=dev --json 2>/dev/null) | node -e '
let v={};try{v=JSON.parse(require("fs").readFileSync(0)).metadata.vulnerabilities}catch{}
const s=Object.entries(v).filter(([k,n])=>k!=="total"&&n>0).map(([k,n])=>n+" "+k);
console.log(s.length?s.join(", ")+" (needs manual fix, e.g. an override or major bump)":"0 vulnerabilities")'; }
result() { say "RESULT: $1; audit: $(audit_summary)"; exit "${2:-0}"; }

cd "$APP" || result "FAILED cannot cd $APP" 1

# Version report
say "== Runtime"
say "node $(node -v) (apt candidate: $(apt-cache policy nodejs 2>/dev/null | awk '/Candidate/{print $2}'))"
say "npm $(npm -v)"
say "pm2 installed $(NUG pm2 -v 2>/dev/null | tail -1), latest $(npm view pm2 version 2>/dev/null)"
say "== npm outdated (before)"
NUG npm outdated 2>/dev/null || true
say "== npm audit (before)"
NUG npm audit --omit=dev 2>/dev/null | tail -3 || true

if (( REPORT_ONLY )); then result "REPORT-ONLY"; fi

# The tree must be clean and level with the remote, or someone is mid-change
if [[ -n "$(git status --porcelain)" ]]; then
	git status --short
	result "SKIPPED working tree in $APP has uncommitted changes" 2
fi
git fetch -q deploy master || result "FAILED git fetch deploy" 1
if [[ "$(git rev-parse HEAD)" != "$(git rev-parse deploy/master)" ]]; then
	result "SKIPPED $APP is not at deploy/master ($(git rev-list --left-right --count HEAD...deploy/master) ahead/behind)" 2
fi

# Staging copy of the committed tree with a dummy config
say "== Staging"
rm -rf "$STAGE" && mkdir -p "$STAGE"
git archive HEAD | tar -x -C "$STAGE"
cd "$STAGE" || result "FAILED staging" 1
node -e '
const keys = ["token","clientId","guildId","wolframID","wolframAPI","imgFlipUser","imgFlipPass","alphaVantageKey","braveApiKey"];
require("fs").writeFileSync("config.json", JSON.stringify(Object.fromEntries(keys.map(k => [k, "dummy"]))));'
npm ci --no-fund --no-audit >/dev/null 2>&1 || result "FAILED npm ci in staging (current lockfile)" 1
npm update --no-fund --no-audit >/dev/null 2>&1 || result "FAILED npm update in staging" 1
npm audit fix --no-fund >/dev/null 2>&1 || true

# Re-approve install scripts only for packages that were already approved (new versions of canvas/sqlite3)
approved=$(node -e 'const a=require(process.argv[1]).allowScripts||{};console.log([...new Set(Object.keys(a).map(k=>k.replace(/@[^@]*$/,"")))].join(" "))' "$APP/package.json")
[[ -n "$approved" ]] && npm install-scripts approve $approved >/dev/null 2>&1
if ! npm install-scripts ls 2>&1 | grep -q 'No packages with unreviewed install scripts'; then
	npm install-scripts ls 2>&1
	result "FAILED a new package wants install scripts; needs manual review" 1
fi
# Rebuild from scratch so native modules are built exactly as production will build them
rm -rf node_modules && npm ci --no-fund --no-audit >/dev/null 2>&1 || result "FAILED clean npm ci of updated lockfile in staging" 1
node scripts/check.js || result "FAILED smoke test in staging; production untouched" 1

# Compare what would actually be installed (name@version+integrity), ignoring lockfile cosmetics
# such as the root name (which follows the directory) and npm re-hoisting an unchanged package
pkgset() { node -e '
const l=require(process.argv[1]);
const s=Object.entries(l.packages||{}).filter(([k])=>k).map(([k,v])=>k.slice(k.lastIndexOf("node_modules/")+13)+"@"+v.version+" "+(v.integrity||""));
console.log([...new Set(s)].sort().join("\n"))' "$1"; }
same_pkg_json=$(node -e 'const [a,b]=process.argv.slice(1).map(f=>JSON.stringify(require(f)));process.exit(a===b?0:1)' "$STAGE/package.json" "$APP/package.json" && echo y)
if [[ "$same_pkg_json" == y && "$(pkgset "$STAGE/package-lock.json")" == "$(pkgset "$APP/package-lock.json")" ]]; then
	say "== npm outdated (majors not applied)"; npm outdated 2>/dev/null || true
	result "UP-TO-DATE nothing to apply"
fi
# Keep production's root name so the lockfile diff stays clean
node -e '
const fs=require("fs"),[f,ref]=process.argv.slice(1),l=JSON.parse(fs.readFileSync(f)),r=require(ref);
l.name=r.name; if (l.packages?.[""]) { if (r.packages?.[""]?.name) l.packages[""].name=r.packages[""].name; else delete l.packages[""].name; }
fs.writeFileSync(f, JSON.stringify(l,null,2)+"\n");' "$STAGE/package-lock.json" "$APP/package-lock.json"
changes=$(npm ls --depth=0 2>/dev/null | tail -n +2)
before=$(cd "$APP" && NUG npm ls --depth=0 2>/dev/null | tail -n +2)

# Deploy
say "== Deploying"
cd "$APP" || exit 1
cp "$STAGE/package.json" "$STAGE/package-lock.json" "$APP/"

pm2_log_size() { NUG node -e '
const {execSync}=require("child_process");
const p=JSON.parse(execSync("pm2 jlist")).find(x=>x.name==="nug");
const f=p.pm2_env.pm_out_log_path; console.log(f+" "+require("fs").statSync(f).size);'; }
wait_ready() { # $1 = log path, $2 = byte offset; waits up to 60s for the Ready line after the offset
	NUG node -e '
const fs=require("fs"),[f,off]=[process.argv[1],+process.argv[2]];
let n=0; const t=setInterval(()=>{ const s=fs.statSync(f).size; const fd=fs.openSync(f,"r");
const b=Buffer.alloc(Math.max(0,s-off)); fs.readSync(fd,b,0,b.length,off); fs.closeSync(fd);
const m=/Ready! Logged in as (\S+)/.exec(b.toString()); if(m){console.log("ready as "+m[1]);process.exit(0);}
if(++n>=30){console.log("no Ready line in 60s");process.exit(1);} },2000);' "$1" "$2"; }
restart_and_verify() {
	read -r log off < <(pm2_log_size)
	NUG pm2 restart nug >/dev/null || return 1
	wait_ready "$log" "$off" || return 1
	sleep 5
	NUG pm2 jlist | node -e 'const p=JSON.parse(require("fs").readFileSync(0)).find(x=>x.name==="nug");process.exit(p.pm2_env.status==="online"?0:1)'
}
rollback() {
	say "== ROLLING BACK: $1"
	git checkout -- package.json package-lock.json
	NUG npm ci --no-fund --no-audit >/dev/null 2>&1
	if restart_and_verify; then result "ROLLED-BACK $1; bot restored and online" 1
	else result "ROLLBACK-FAILED $1; bot may be down, check pm2 now" 1; fi
}

NUG npm ci --no-fund --no-audit >/dev/null 2>&1 || rollback "npm ci failed in production"
NUG node scripts/check.js || rollback "smoke test failed in production"
restart_and_verify || rollback "bot did not come back online after restart"

git add package.json package-lock.json
git -c user.name="Nug manager (Hermes)" -c user.email="hermes@nug2026" commit -q -m "Update dependencies (patch/minor and security fixes)

$(diff <(echo "$before") <(echo "$changes") | grep '^[<>]' | sed 's/^</-/;s/^>/+/')" || result "FAILED git commit (deployed and running)" 1
git push -q deploy master || result "DEPLOYED but git push failed; commit $(git rev-parse --short HEAD) is local only" 1

say "== Changes"
diff <(echo "$before") <(echo "$changes") | grep '^[<>]'
say "== npm outdated (majors not applied)"; NUG npm outdated 2>/dev/null || true
result "UPDATED commit $(git rev-parse --short HEAD)"
