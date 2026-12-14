#!/bin/sh
# Read-only Files share across two distinct Sol identities on real daemons (loopback, clearnet).
# Disposable: temp HOMEs and data dirs, SOL_NO_BROWSER=1, both daemons stopped at the end.
set -u
# SOL: a sol binary built with this sol-files (e.g. from ~/Sol with a go.work using this checkout).
SOL=${SOL:?set SOL to a sol binary built with this sol-files}
T=$(mktemp -d)
export SOL_NO_BROWSER=1 SOL_NOTIFY=off
A="$T/alice" B="$T/bob"
mkdir -p "$A/home" "$B/home"
a() { c=$1; shift; HOME="$A/home" "$SOL" "$c" --dir "$A/sol" "$@"; }
b() { c=$1; shift; HOME="$B/home" "$SOL" "$c" --dir "$B/sol" "$@"; }
cleanup() { a stop >/dev/null 2>&1; b stop >/dev/null 2>&1; rm -rf "$T"; }
trap cleanup EXIT
fail() { echo "FAIL: $*"; exit 1; }
pass() { echo "PASS: $*"; }
wait_for() { # wait_for <desc> <cmd...>
  d=$1; shift; i=0
  while ! "$@" >/dev/null 2>&1; do i=$((i+1)); [ $i -gt 60 ] && fail "timeout: $d"; sleep 1; done
}

a init --name Alice --device alice-laptop --listen 127.0.0.1:0 --transport clearnet --ui 127.0.0.1:0 --files "$A/files" >/dev/null || fail "init alice"
b init --name Bob --device bob-desktop --listen 127.0.0.1:0 --transport clearnet --ui 127.0.0.1:0 --files "$B/files" >/dev/null || fail "init bob"
a start >/dev/null || fail "start alice"
b start >/dev/null || fail "start bob"
link=$(a invite | grep -Eo 'sol://[^ ]+|https?://[^ ]+' | head -1)
[ -n "$link" ] || fail "no invite link"
b pair "$link" >/dev/null || fail "pair"
ALICE=$(a status --json | python3 -c 'import json,sys;print(json.load(sys.stdin)["me"]["person"]["id"])')
BOB=$(b status --json | python3 -c 'import json,sys;print(json.load(sys.stdin)["me"]["person"]["id"])')
[ "$ALICE" != "$BOB" ] || fail "same identity"
pass "two identities paired ($(echo $ALICE | cut -c1-8) / $(echo $BOB | cut -c1-8))"

a do files.mkdir --path Project --json >/dev/null || fail mkdir
v1=$(a do files.write --args '{"path":"Project/plan.md","text":"version one\n"}' --json | python3 -c 'import json,sys;print(json.load(sys.stdin)["blob"])') || fail "write v1"
a do files.share --args "{\"path\":\"Project\",\"people\":[\"$BOB\"],\"mode\":\"read\"}" --json >/dev/null || fail share
pass "Alice shared Project read-only"

bobsees() { b do files.shared --json | grep -q Project; }
wait_for "Bob sees the share" bobsees
pass "Bob lists the share"
path=$(b do files.shared --json | python3 -c '
import json,sys
d=json.load(sys.stdin)
def walk(x):
  if isinstance(x,dict):
    for k,v in x.items():
      if k=="path" and isinstance(v,str) and v.endswith("Project"): print(v); sys.exit()
      walk(v)
  elif isinstance(x,list):
    for v in x: walk(v)
walk(d)')
[ -n "$path" ] || { b do files.shared --json; fail "no path for the share at Bob"; }
blob_at_bob() { b do files.read --args "{\"path\":\"$path/plan.md\"}" --json | python3 -c 'import json,sys;print(json.load(sys.stdin).get("blob",""))'; }
is_v() { [ "$(blob_at_bob)" = "$1" ]; }
wait_for "Bob reads version one" is_v "$v1"
pass "Bob reads version one ($path/plan.md)"

v2=$(a do files.write --args "{\"path\":\"Project/plan.md\",\"text\":\"version two\\n\",\"base\":\"$v1\"}" --json | python3 -c 'import json,sys;print(json.load(sys.stdin)["blob"])') || fail "write v2"
wait_for "Bob reads version two without a new send" is_v "$v2"
received=$(b do files.received --json)
echo "$received" | grep -q plan.md && fail "the update arrived as a Send"
pass "Bob reopens and gets version two; nothing in Received"

if b do files.write --args "{\"path\":\"$path/plan.md\",\"text\":\"bob was here\\n\"}" --json >/dev/null 2>&1; then
  fail "Bob could write into a read-only share"
fi
is_v "$v2" || fail "Alice's file changed after Bob's refused write"
[ "$(a do files.read --args '{"path":"Project/plan.md"}' --json | python3 -c 'import json,sys;print(json.load(sys.stdin)["blob"])')" = "$v2" ] || fail "Alice's copy changed"
pass "Bob's write is refused and nothing changed"

a do files.unshare --args "{\"path\":\"Project\",\"people\":[\"$BOB\"]}" --json >/dev/null || fail unshare
v3=$(a do files.write --args "{\"path\":\"Project/plan.md\",\"text\":\"version three\\n\",\"base\":\"$v2\"}" --json | python3 -c 'import json,sys;print(json.load(sys.stdin)["blob"])') || fail "write v3"
sleep 5
[ "$(blob_at_bob 2>/dev/null)" = "$v3" ] && fail "Bob got a version after revoke"
pass "after revoke Bob does not get version three"
echo "ALL PASS"
