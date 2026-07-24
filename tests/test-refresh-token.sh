#!/usr/bin/env bash
# Tests for refresh-token.py against a mock OIDC IdP.
# Covers: full refresh + RT rotation, RT kept when not rotated, expires_in absent,
# not_needed, sibling adoption under lock, invalid_grant permanent, transient
# retry storm then success, lock timeout, principal forwarding, dry-run safety,
# 0600 perms, holder info, atomic tmp cleanup.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/contents/scripts/refresh-token.py"
IDP="$ROOT/tests/helpers/mock_oidc_idp.py"
TMP="$(mktemp -d)"
trap 'rm -rf -- "$TMP"; [[ -n "${IDP_PID:-}" ]] && kill "$IDP_PID" 2>/dev/null || true' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# --- helpers -----------------------------------------------------------------

start_idp() { # scenario-file -> sets IDP_PORT, IDP_LOG
    local scenario="$1"
    IDP_LOG="$TMP/idp-requests-$(date +%s%N).log"
    local port_file="$TMP/idp-port-$(date +%s%N)"
    python3 "$IDP" "$port_file" "$scenario" "$IDP_LOG" &
    IDP_PID=$!
    for _ in $(seq 1 50); do
        [[ -s "$port_file" ]] && break
        sleep 0.1
    done
    IDP_PORT="$(cat "$port_file")"
    [[ -n "$IDP_PORT" ]] || fail "mock IdP did not start"
}

stop_idp() { kill "${IDP_PID:-0}" 2>/dev/null || true; wait "${IDP_PID:-0}" 2>/dev/null || true; IDP_PID=""; }

write_auth() { # path expires_at rt  — writes a one-entry grok-shaped auth.json
    local path="$1" expires="$2" rt="$3" issuer="${4:-}"
    [[ -n "$issuer" ]] || issuer="http://127.0.0.1:${IDP_PORT}"
    cat > "$path" <<EOF
{
  "${issuer}::client-abc": {
    "key": "AT_OLD",
    "auth_mode": "oidc",
    "create_time": "2026-07-22T13:42:51.441301023Z",
    "user_id": "u-123",
    "email": "m@example.com",
    "first_name": "m",
    "last_name": "a",
    "principal_type": "User",
    "principal_id": "u-123",
    "team_id": "t-1",
    "coding_data_retention_opt_out": true,
    "refresh_token": "$rt",
    "expires_at": "$expires",
    "oidc_issuer": "$issuer",
    "oidc_client_id": "client-abc"
  }
}
EOF
    chmod 600 "$path"
}

PAST="2026-07-22T19:42:51.441301023Z"
FUTURE="2999-01-01T00:00:00.000000000Z"

# --- 1. full refresh with RT rotation -----------------------------------------

cat > "$TMP/scenario-ok.json" <<'EOF'
{"status": 200, "body": {"access_token": "AT_NEW_TOKEN", "refresh_token": "RT_NEW_TOKEN", "expires_in": 21600, "token_type": "Bearer"}}
EOF
start_idp "$TMP/scenario-ok.json"
AUTH="$TMP/case1/auth.json"; mkdir -p "$TMP/case1"
write_auth "$AUTH" "$PAST" "RT_OLD_TOKEN"

OUT="$(python3 "$SCRIPT" "$AUTH")"
echo "$OUT" | grep -q '"status": "refreshed"' || fail "case1 status: $OUT"

python3 - "$AUTH" <<'EOF' || fail "case1 file contents"
import json, sys
d = json.load(open(sys.argv[1]))
assert len(d) == 1, d.keys()
e = next(iter(d.values()))
assert e["key"] == "AT_NEW_TOKEN", e["key"]
assert e["refresh_token"] == "RT_NEW_TOKEN", e["refresh_token"]
assert e["expires_at"] and e["expires_at"] > e["create_time"], e["expires_at"]
assert e["create_time"] > "2026-07-24", e["create_time"]
# identity preserved
assert e["user_id"] == "u-123" and e["email"] == "m@example.com"
assert e["team_id"] == "t-1" and e["coding_data_retention_opt_out"] is True
assert e["oidc_issuer"].startswith("http://127.0.0.1:")
assert e["principal_type"] == "User" and e["principal_id"] == "u-123"
# nanosecond format
assert len(e["expires_at"].split(".")[1]) == len("000000000Z"), e["expires_at"]
EOF

[[ "$(stat -c %a "$AUTH")" == "600" ]] || fail "case1 perms"
ls "$TMP/case1/" | grep -q '\.tmp$' && fail "case1 tmp leftover"
# form contents: grant/client/principal + old RT
grep -q '"grant_type": "refresh_token"' "$IDP_LOG" || fail "case1 grant_type"
grep -q '"refresh_token": "RT_OLD_TOKEN"' "$IDP_LOG" || fail "case1 RT sent"
grep -q '"client_id": "client-abc"' "$IDP_LOG" || fail "case1 client_id"
grep -q '"principal_type": "User"' "$IDP_LOG" || fail "case1 principal_type"
grep -q '"principal_id": "u-123"' "$IDP_LOG" || fail "case1 principal_id"
# holder info was written (lock file may be re-truncated by later holders; just exists)
[[ -f "$TMP/case1/auth.json.lock" ]] || fail "case1 lock file"
stop_idp
echo "ok: full refresh with RT rotation"

# --- 2. RT kept when IdP does not rotate ---------------------------------------

cat > "$TMP/scenario-nort.json" <<'EOF'
{"status": 200, "body": {"access_token": "AT_NEW2", "expires_in": 3600}}
EOF
start_idp "$TMP/scenario-nort.json"
AUTH="$TMP/case2/auth.json"; mkdir -p "$TMP/case2"
write_auth "$AUTH" "$PAST" "RT_KEEP_ME"
python3 "$SCRIPT" "$AUTH" | grep -q '"status": "refreshed"' || fail "case2 status"
python3 - "$AUTH" <<'EOF' || fail "case2 contents"
import json, sys
e = next(iter(json.load(open(sys.argv[1])).values()))
assert e["key"] == "AT_NEW2"
assert e["refresh_token"] == "RT_KEEP_ME", e["refresh_token"]
EOF
stop_idp
echo "ok: RT kept when not rotated"

# --- 3. expires_in absent -> expires_at null -----------------------------------

cat > "$TMP/scenario-noexp.json" <<'EOF'
{"status": 200, "body": {"access_token": "AT_NEW3"}}
EOF
start_idp "$TMP/scenario-noexp.json"
AUTH="$TMP/case3/auth.json"; mkdir -p "$TMP/case3"
write_auth "$AUTH" "$PAST" "RT_X"
python3 "$SCRIPT" "$AUTH" >/dev/null
python3 - "$AUTH" <<'EOF' || fail "case3 contents"
import json, sys
e = next(iter(json.load(open(sys.argv[1])).values()))
assert e["key"] == "AT_NEW3"
assert "expires_at" not in e, e.get("expires_at")  # client omits when None
EOF
stop_idp
echo "ok: expires_in absent"

# --- 4. not_needed for valid entry ----------------------------------------------

start_idp "$TMP/scenario-ok.json"
AUTH="$TMP/case4/auth.json"; mkdir -p "$TMP/case4"
write_auth "$AUTH" "$FUTURE" "RT_VALID"
BEFORE="$(md5sum "$AUTH" | cut -d' ' -f1)"
OUT="$(python3 "$SCRIPT" "$AUTH")"
echo "$OUT" | grep -q '"status": "not_needed"' || fail "case4 status: $OUT"
[[ "$(md5sum "$AUTH" | cut -d' ' -f1)" == "$BEFORE" ]] || fail "case4 file changed"
[[ ! -s "$IDP_LOG" ]] || fail "case4 IdP got a token call"
stop_idp
echo "ok: not_needed"

# --- 5. sibling adoption: valid token lands on disk before we spend the RT ------

start_idp "$TMP/scenario-ok.json"
AUTH="$TMP/case5/auth.json"; mkdir -p "$TMP/case5"
write_auth "$AUTH" "$PAST" "RT_OLD_TOKEN"
# Hold the lock; while held, a "sibling" writes a valid token; then release.
(
    exec 9>"$TMP/case5/auth.json.lock"
    flock -x 9
    sleep 0.6
    write_auth "$AUTH" "$FUTURE" "RT_SIBLING"
    sleep 0.4
    flock -u 9
) &
ADOPTER=$!
OUT="$(python3 "$SCRIPT" "$AUTH")"
wait "$ADOPTER"
echo "$OUT" | grep -q '"status": "adopted"' || fail "case5 status: $OUT"
[[ ! -s "$IDP_LOG" ]] || fail "case5 IdP got a token call (should have adopted)"
stop_idp
echo "ok: sibling adoption"

# --- 6. invalid_grant -> permanent, file untouched ------------------------------

cat > "$TMP/scenario-grant.json" <<'EOF'
{"status": 400, "body": {"error": "invalid_grant", "error_description": "refresh token expired"}}
EOF
start_idp "$TMP/scenario-grant.json"
AUTH="$TMP/case6/auth.json"; mkdir -p "$TMP/case6"
write_auth "$AUTH" "$PAST" "RT_DEAD"
BEFORE="$(md5sum "$AUTH" | cut -d' ' -f1)"
set +e
OUT="$(python3 "$SCRIPT" "$AUTH")"
RC=$?
set -e
[[ "$RC" == "2" ]] || fail "case6 exit=$RC out=$OUT"
echo "$OUT" | grep -q '"kind": "permanent"' || fail "case6 kind: $OUT"
echo "$OUT" | grep -q 'refresh_token_rejected' || fail "case6 reason: $OUT"
[[ "$(md5sum "$AUTH" | cut -d' ' -f1)" == "$BEFORE" ]] || fail "case6 file changed"
[[ "$(wc -l < "$IDP_LOG")" == "1" ]] || fail "case6 retried a terminal error"
stop_idp
echo "ok: invalid_grant permanent"

# --- 7. transient 500 storm then success (retry) --------------------------------

cat > "$TMP/scenario-flaky.json" <<'EOF'
{"steps": [
  {"status": 500, "body": {"error": "server_error"}},
  {"status": 500, "body": {"error": "server_error"}},
  {"status": 200, "body": {"access_token": "AT_AFTER_STORM", "refresh_token": "RT_AFTER", "expires_in": 100}}
]}
EOF
start_idp "$TMP/scenario-flaky.json"
AUTH="$TMP/case7/auth.json"; mkdir -p "$TMP/case7"
write_auth "$AUTH" "$PAST" "RT_STORM"
OUT="$(python3 "$SCRIPT" "$AUTH")"
echo "$OUT" | grep -q '"status": "refreshed"' || fail "case7 status: $OUT"
[[ "$(wc -l < "$IDP_LOG")" == "3" ]] || fail "case7 attempts=$(wc -l < "$IDP_LOG")"
grep -q 'AT_AFTER_STORM' "$AUTH" || fail "case7 final token"
stop_idp
echo "ok: transient retries then success"

# --- 8. lock timeout -> transient ------------------------------------------------

start_idp "$TMP/scenario-ok.json"
AUTH="$TMP/case8/auth.json"; mkdir -p "$TMP/case8"
write_auth "$AUTH" "$PAST" "RT_LOCKED"
(
    exec 9>"$TMP/case8/auth.json.lock"
    flock -x 9
    sleep 3
) &
HOLDER=$!
set +e
OUT="$(python3 "$SCRIPT" --lock-timeout 1 "$AUTH")"
RC=$?
set -e
kill "$HOLDER" 2>/dev/null || true; wait "$HOLDER" 2>/dev/null || true
[[ "$RC" == "1" ]] || fail "case8 exit=$RC out=$OUT"
echo "$OUT" | grep -q '"kind": "transient"' || fail "case8 kind: $OUT"
[[ ! -s "$IDP_LOG" ]] || fail "case8 IdP got a token call"
stop_idp
echo "ok: lock timeout transient"

# --- 9. dry-run never consumes RT nor writes ------------------------------------

start_idp "$TMP/scenario-ok.json"
AUTH="$TMP/case9/auth.json"; mkdir -p "$TMP/case9"
write_auth "$AUTH" "$PAST" "RT_DRY"
BEFORE="$(md5sum "$AUTH" | cut -d' ' -f1)"
OUT="$(python3 "$SCRIPT" --dry-run "$AUTH")"
echo "$OUT" | grep -q '"status": "dry_run"' || fail "case9 status: $OUT"
echo "$OUT" | grep -q '"token_endpoint"' || fail "case9 discovery ran: $OUT"
[[ "$(md5sum "$AUTH" | cut -d' ' -f1)" == "$BEFORE" ]] || fail "case9 file changed"
[[ ! -s "$IDP_LOG" ]] || fail "case9 dry-run consumed the RT"
stop_idp
echo "ok: dry-run safety"

# --- 10. non-oidc entries are skipped --------------------------------------------

start_idp "$TMP/scenario-ok.json"
AUTH="$TMP/case10/auth.json"; mkdir -p "$TMP/case10"
cat > "$AUTH" <<'EOF'
{
  "https://accounts.x.ai/sign-in": {"key": "LEGACY", "auth_mode": "web_login"},
  "api-key::x": {"key": "KEY", "auth_mode": "api_key"}
}
EOF
OUT="$(python3 "$SCRIPT" "$AUTH")"
echo "$OUT" | grep -q '"status": "not_needed"' || fail "case10 status: $OUT"
[[ ! -s "$IDP_LOG" ]] || fail "case10 IdP got a token call"
stop_idp
echo "ok: non-oidc entries skipped"

# --- 11. multi-entry store: other entries preserved byte-for-byte -------------

start_idp "$TMP/scenario-ok.json"
AUTH="$TMP/case11/auth.json"; mkdir -p "$TMP/case11"
write_auth "$AUTH" "$PAST" "RT_OLD_TOKEN"
# Append a valid OIDC entry and an api-key entry alongside the expired one.
python3 - "$AUTH" "$IDP_PORT" <<'EOF'
import json, sys
d = json.load(open(sys.argv[1]))
d["http://127.0.0.1:%s::client-valid" % sys.argv[2]] = {
    "key": "AT_STILL_VALID", "auth_mode": "oidc",
    "create_time": "2026-07-20T00:00:00.000000000Z",
    "expires_at": "2999-01-01T00:00:00.000000000Z",
    "refresh_token": "RT_VALID", "user_id": "u-9",
    "oidc_issuer": "http://127.0.0.1:%s" % sys.argv[2],
    "oidc_client_id": "client-valid"
}
d["api-key::x"] = {"key": "RAWKEY", "auth_mode": "api_key"}
json.dump(d, open(sys.argv[1], "w"), indent=2)
EOF
python3 "$SCRIPT" "$AUTH" | grep -q '"status": "refreshed"' || fail "case11 status"
python3 - "$AUTH" <<'EOF' || fail "case11 preservation"
import json, sys
d = json.load(open(sys.argv[1]))
assert len(d) == 3, d.keys()
valid = d["http://127.0.0.1:%s::client-valid" % 0] if False else None
for k, e in d.items():
    if k.startswith("api-key"):
        assert e == {"key": "RAWKEY", "auth_mode": "api_key"}, e
    elif "client-valid" in k:
        assert e["key"] == "AT_STILL_VALID" and e["refresh_token"] == "RT_VALID", e
    else:
        assert e["key"] == "AT_NEW_TOKEN" and e["refresh_token"] == "RT_NEW_TOKEN", e["key"]
EOF
stop_idp
echo "ok: multi-entry preservation"

# --- 12. lock file carries parseable PID:EPOCH holder info ---------------------

start_idp "$TMP/scenario-ok.json"
AUTH="$TMP/case12/auth.json"; mkdir -p "$TMP/case12"
write_auth "$AUTH" "$PAST" "RT_HOLDER"
python3 "$SCRIPT" "$AUTH" >/dev/null
grep -qE '^[0-9]+:[0-9]+$' "$TMP/case12/auth.json.lock" || fail "case12 holder info: $(cat "$TMP/case12/auth.json.lock")"
stop_idp
echo "ok: lock holder info format"

echo "All refresh-token tests passed."
