#!/usr/bin/env bash
# Weekly dependency maintenance for the production bot on nug2026, run as the hermes user.
# The weekly job pipes the Hermes VM's own copy of this file over SSH, so nothing on nug2026 can change
# what gets run. After editing this file, copy it to ~/.hermes/profiles/nug-manager/scripts/ there.
# Manual use:  ssh ... 'bash -s -- --report-only' < update-deps.sh
#
# 1. Reports versions: Node, pm2, npm outdated, npm audit.
# 2. Applies patch/minor updates and non-breaking audit fixes in a staging copy, skipping releases newer
#    than MIN_AGE_DAYS (security fixes included), never downgrading. No package code runs here (--ignore-scripts).
#    Install scripts and scripts/check.js then run as nugtest (no keys, no sudo, can't read /opt/nug), which
#    only gets a copy: nothing it writes is read back.
# 3. If anything changed and staging passed: installs into a side directory, swaps it in, checks,
#    restarts pm2 and waits for "Ready! Logged in as". On failure it swaps the old node_modules back
#    (no registry needed). A run that was cut off is undone by the next run.
# 4. Commits and pushes to the deploy remote.
# Major version bumps are never applied; they're only listed. Final line is RESULT: <status>.
set -uo pipefail
main() {

APP=/opt/nug
MIN_AGE_DAYS=7
MARK="$HOME/nug-deploy-in-progress" # holds the pre-deploy commit while production is being changed
LOCK="$HOME/nug-update.lock"
PREV="$APP/node_modules.prev"
NEXT="$APP/.deploy-next"
# .git is writable by the bot's group, so don't run hooks or monitors from it
git() { command git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
STAGE="$HOME/nug-staging"
REPORT_ONLY=0
[[ "${1:-}" == "--report-only" ]] && REPORT_ONLY=1
NUG() { sudo -u nug -H "$@"; }
TEST() { sudo -u nugtest -H bash -c "cd && $1"; } # untrusted package code runs only through this
say() { printf '%s\n' "$*"; }
# Remaining production advisories, e.g. "0 vulnerabilities" or "2 high, 1 moderate"
audit_summary() { (cd "$APP" && NUG npm audit --omit=dev --json 2>/dev/null) | node -e '
let v;try{v=JSON.parse(require("fs").readFileSync(0)).metadata.vulnerabilities}catch{}
if(!v){console.log("NOT CHECKED (npm audit failed)");process.exit()}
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
	[[ -n "${off:-}" ]] || return 1
	NUG pm2 restart nug >/dev/null || return 1
	wait_ready "$log" "$off" || return 1
	sleep 5
	NUG pm2 jlist | node -e 'const p=JSON.parse(require("fs").readFileSync(0)).find(x=>x.name==="nug");process.exit(p.pm2_env.status==="online"?0:1)'
}
# Filesystem changes to files owned by nug. $APP is sticky, so only hermes can remove its own $NEXT.
clean_next() { nug_rm "$NEXT/node_modules"; rm -rf "$NEXT"; }
nug_rm() { NUG node -e 'require("fs").rmSync(process.argv[1],{recursive:true,force:true})' "$1"; }
nug_mv() { NUG node -e 'require("fs").renameSync(process.argv[1],process.argv[2])' "$1" "$2"; }
restore_previous() { # put back the committed package files and the previous node_modules
	git -C "$APP" checkout -q -- package.json package-lock.json || return 1
	if [[ -d "$PREV" ]]; then nug_rm "$APP/node_modules" && nug_mv "$PREV" "$APP/node_modules" || return 1; fi
	clean_next
}
rollback() {
	trap '' INT TERM
	say "== ROLLING BACK: $1"
	if restore_previous && restart_and_verify; then rm -f "$MARK"; result "ROLLED-BACK $1; bot restored and online" 1
	else result "ROLLBACK-FAILED $1; bot may be down, check pm2 now" 1; fi
}

exec 9>"$LOCK"
flock -n 9 || result "SKIPPED another update run holds the lock" 2
trap '' HUP PIPE # a dropped SSH session must not stop a deploy halfway

# A marker means the last run was cut off while changing production
if [[ -f "$MARK" ]]; then
	if [[ "$(cat "$MARK")" == "$(git rev-parse HEAD)" ]]; then
		say "== Undoing an interrupted deploy"
		restore_previous && restart_and_verify || result "ROLLBACK-FAILED interrupted deploy could not be undone; check pm2 now" 1
		rm -f "$MARK"
		result "ROLLED-BACK an earlier run was interrupted; previous versions restored, updates not attempted" 1
	fi
	rm -f "$MARK" # the interrupted run had already committed
fi
[[ -d "$PREV" ]] && nug_rm "$PREV"
[[ -d "$NEXT" ]] && clean_next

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
npm ci --ignore-scripts --no-fund --no-audit >/dev/null 2>&1 || result "FAILED npm ci in staging (current lockfile)" 1
npm_config_min_release_age=$MIN_AGE_DAYS npm update --ignore-scripts --no-fund --no-audit >/dev/null 2>&1 || result "FAILED npm update in staging" 1
npm_config_min_release_age=$MIN_AGE_DAYS npm audit fix --ignore-scripts --no-fund >/dev/null 2>&1 || true
# The age limit makes npm step back from installed versions that are younger than it. Undo those.
node -e '
const fs=require("fs"),[f,ref]=process.argv.slice(1),l=JSON.parse(fs.readFileSync(f)),r=require(ref);
const num=v=>v.split(/[.+-]/).slice(0,3).map(Number);
const older=(a,b)=>{const x=num(a),y=num(b);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]<y[i];return false};
for(const [k,p] of Object.entries(l.packages)){const o=r.packages[k];
 if(k&&o&&older(p.version,o.version)){l.packages[k]=o;console.log("kept "+k.replace(/.*node_modules\//,"")+" "+o.version+" (age limit would have downgraded it to "+p.version+")")}}
fs.writeFileSync(f,JSON.stringify(l,null,2)+"\n");' "$STAGE/package-lock.json" "$APP/package-lock.json" || result "FAILED downgrade guard" 1

# Re-approve install scripts only for packages that were already approved (new versions of canvas/sqlite3)
approved=$(node -e 'const a=require(process.argv[1]).allowScripts||{};console.log([...new Set(Object.keys(a).map(k=>k.replace(/@[^@]*$/,"")))].join(" "))' "$APP/package.json")
[[ -n "$approved" ]] && npm install-scripts approve $approved >/dev/null 2>&1
if ! npm install-scripts ls 2>&1 | grep -q 'No packages with unreviewed install scripts'; then
	npm install-scripts ls 2>&1
	result "FAILED a new package wants install scripts; needs manual review" 1
fi
# The downgrade guard may have edited the lockfile after install
rm -rf node_modules && npm ci --ignore-scripts --no-fund --no-audit >/dev/null 2>&1 || result "FAILED clean npm ci of updated lockfile in staging" 1

# Build and smoke test as nugtest, exactly as production will install it
say "== Test as nugtest"
TEST 'rm -rf staging && mkdir staging' && git -C "$APP" archive HEAD | TEST 'tar -x -C staging' \
	&& tar -c package.json package-lock.json | TEST 'tar -x -C staging' || result "FAILED cannot prepare the nugtest copy" 1
dummy=$(node -e '
const keys = ["token","clientId","guildId","wolframID","wolframAPI","imgFlipUser","imgFlipPass","alphaVantageKey"];
console.log(JSON.stringify(Object.fromEntries(keys.map(k => [k, "dummy"]))));')
printf '%s' "$dummy" | TEST 'cat > staging/config.json' || result "FAILED cannot write the test config" 1
TEST 'cd staging && timeout 600 npm ci --no-fund --no-audit >/dev/null 2>&1 && timeout 120 node scripts/check.js 2>&1'
tested=$?
TEST 'kill -9 -1' 2>/dev/null # leave nothing running as nugtest
(( tested == 0 )) || result "FAILED install or smoke test in staging; production untouched" 1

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
versions() { pkgset "$1" | awk '{print $1}'; }
changes=$(diff <(versions "$APP/package-lock.json") <(versions "$STAGE/package-lock.json") | grep '^[<>]' | sed 's/^</-/;s/^>/+/')

# Deploy
say "== Deploying"
cd "$APP" || exit 1
# Install beside the live tree first, so a failure or power cut here leaves production as it was
mkdir -m 775 "$NEXT" && cp "$STAGE/package.json" "$STAGE/package-lock.json" "$NEXT/" || result "FAILED cannot prepare $NEXT; production untouched" 1
(cd "$NEXT" && NUG npm ci --no-fund --no-audit >/dev/null 2>&1) || result "FAILED npm ci beside production; production untouched" 1
git -C "$APP" rev-parse HEAD > "$MARK" || result "FAILED cannot write $MARK; production untouched" 1
trap 'rollback "interrupted"' INT TERM
nug_mv "$APP/node_modules" "$PREV" && nug_mv "$NEXT/node_modules" "$APP/node_modules" || rollback "could not swap in node_modules"
cp "$STAGE/package.json" "$STAGE/package-lock.json" "$APP/" || rollback "could not copy package files"
NUG node scripts/check.js || rollback "smoke test failed in production"
restart_and_verify || rollback "bot did not come back online after restart"
trap '' INT TERM

git add package.json package-lock.json
git -c user.name="Nug manager (Hermes)" -c user.email="hermes@nug2026" commit -q -m "Update dependencies (patch/minor and security fixes)

$changes" || { rm -f "$MARK"; result "FAILED git commit (deployed and running)" 1; }
rm -f "$MARK"; nug_rm "$PREV"; clean_next
git push -q deploy master || result "DEPLOYED but git push failed; commit $(git rev-parse --short HEAD) is local only" 1

say "== Changes"
say "$changes"
say "== npm outdated (majors not applied)"; NUG npm outdated 2>/dev/null || true
result "UPDATED commit $(git rev-parse --short HEAD)"
}
main "$@" </dev/null; exit
