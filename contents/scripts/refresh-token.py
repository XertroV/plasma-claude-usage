#!/usr/bin/env python3
"""Refresh an expired OIDC OAuth token in a client's auth.json, exactly the
way the owning client would.

Currently supported: grok (x.ai OIDC), faithful to the grok-build client
(~/src/refs/grok-build):
  - auth/oidc/refresh.rs + oidc/protocol.rs  (discovery + token exchange)
  - auth/manager.rs + manager/lock.rs        (auth.json.lock flock protocol)
  - auth/storage.rs                          (atomic 0600 tmp+rename write)

Protocol (mirrors the client, in order):
  1. Read auth.json; find expired OIDC entries (refresh_token + oidc_issuer
     + oidc_client_id present, expires_at within the 300s early-invalidation
     buffer — the client's `early_invalidation()` default).
  2. Take the exclusive flock on <dir>/auth.json.lock, write "PID:EPOCH"
     holder info, verify the held fd's inode still matches the path.
  3. Sibling check under the lock: re-read auth.json; entries already valid
     again (a grok process refreshed meanwhile) are adopted, not refreshed.
     If disk's refresh_token differs from what we first read, use disk's.
  4. Re-verify the lock inode immediately before the irreversible IdP call.
  5. GET {issuer}/.well-known/openid-configuration -> token_endpoint.
  6. POST form: grant_type=refresh_token, refresh_token, client_id, plus
     principal_type / principal_id when present in the entry.
     Transient (network/5xx/429/unknown error code) -> 2 retries, backoff.
     invalid_grant / invalid_client -> terminal (permanent failure).
  7. Build the updated entry by editing in place: key, create_time,
     expires_at (now + expires_in, RFC3339 nanoseconds), refresh_token
     (kept when the IdP did not rotate it). All identity fields untouched —
     the client's build_grok_auth reuses them from the stored entry, so an
     in-place edit is field-for-field identical and robust to future fields.
  8. Re-read auth.json (corrupt -> renamed to auth.json.corrupt.<millis>),
     upsert, write auth.json.<pid>.tmp (pretty JSON), chmod 600, fsync,
     os.replace().
  9. If the lock was lost across the exchange (system suspend lets a
     sibling's stale-lock recovery reclaim it), re-acquire and re-check disk
     before writing; adopt sibling-healed scopes rather than overwrite them.
     Only if the lock cannot be re-taken do we write unguarded — the rotated
     credential is strictly the newest and os.replace is atomic, so this
     heals rather than corrupts. Unlike the long-lived client we cannot hold
     an OS sleep inhibitor, but this script runs ~2s on an explicit user
     action, so the suspend window is small.

Refresh tokens are single-use. --dry-run performs every step EXCEPT the
token POST and the write, so it never consumes a refresh token.

Output: one JSON object on stdout, never containing token material
(only last-12-char suffixes, matching the client's token_suffix()).

Exit codes: 0 ok (refreshed/adopted/not_needed) · 1 transient ·
2 permanent (re-login required) · 3 local usage/IO error.
"""

import argparse
import fcntl
import json
import os
import random
import socket
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

EARLY_INVALIDATION_SECS = 300          # client: DEFAULT_EARLY_INVALIDATION_SECS
LOCK_TIMEOUT_SECS = 45.0               # client: REFRESH_LOCK_TIMEOUT
DISCOVERY_TIMEOUT_SECS = 10.0          # client: discover_once timeout
TOKEN_TIMEOUT_SECS = 15.0              # client: refresh_tokens_once timeout
MAX_TRANSIENT_RETRIES = 2              # client: refresh_retry_policy max_times
TERMINAL_ERROR_CODES = {               # client: classify_terminal
    "invalid_grant": "refresh_token_rejected",
    "invalid_client": "client_rejected",
}


def log_err(msg):
    print(f"refresh-token: {msg}", file=sys.stderr)


def token_suffix(t):
    return t[-12:] if isinstance(t, str) and len(t) > 12 else (t or "")


def rfc3339_nano(epoch_ns):
    """Format epoch nanoseconds like chrono's RFC3339 (9 fractional digits)."""
    secs, nanos = divmod(epoch_ns, 1_000_000_000)
    base = datetime.fromtimestamp(secs, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    return f"{base}.{nanos:09d}Z"


def parse_rfc3339(value):
    """Parse RFC3339 with arbitrary fractional digits -> epoch seconds (float)."""
    if not isinstance(value, str) or not value:
        return None
    try:
        v = value.strip()
        if v.endswith("Z"):
            v = v[:-1] + "+00:00"
        # datetime handles <=6 fractional digits; truncate longer ones.
        if "." in v:
            head, tail = v.split(".", 1)
            frac_and_tz = tail
            for i, ch in enumerate(frac_and_tz):
                if ch in "+-":
                    frac, tz = frac_and_tz[:i], frac_and_tz[i:]
                    break
            else:
                frac, tz = frac_and_tz, ""
            v = f"{head}.{frac[:6]}{tz}"
        return datetime.fromisoformat(v).timestamp()
    except (ValueError, OverflowError):
        return None


def read_auth_store(path):
    """Read auth.json -> dict. Missing/empty -> {}. Corrupt -> ValueError."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = f.read()
    except FileNotFoundError:
        return {}
    if not raw.strip():
        return {}
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("auth.json root is not an object")
    return data


def is_oidc_refreshable(entry):
    return (
        isinstance(entry, dict)
        and isinstance(entry.get("refresh_token"), str)
        and entry.get("refresh_token")
        and isinstance(entry.get("oidc_issuer"), str)
        and entry.get("oidc_issuer")
        and isinstance(entry.get("oidc_client_id"), str)
        and entry.get("oidc_client_id")
    )


def entry_expired(entry, buffer_secs=EARLY_INVALIDATION_SECS):
    exp = parse_rfc3339(entry.get("expires_at"))
    if exp is not None:
        return time.time() >= exp - buffer_secs
    # Client falls back to create_time + 30d TTL when expires_at is absent.
    created = parse_rfc3339(entry.get("create_time"))
    if created is None:
        return True  # unknowable -> treat as expired so we attempt refresh
    return time.time() >= created + 30 * 86400 - buffer_secs


class AuthFileLock:
    """Exclusive advisory flock on auth.json.lock with client-style holder info.

    We deliberately do NOT break stale locks: this script runs for seconds on
    an explicit user action; a stuck lock is reported as transient instead.
    """

    def __init__(self, auth_path, timeout=LOCK_TIMEOUT_SECS):
        self.lock_path = os.path.join(os.path.dirname(os.path.abspath(auth_path)),
                                      "auth.json.lock")
        self.timeout = timeout
        self.fd = None

    def _verify_inode(self):
        fd_stat = os.fstat(self.fd.fileno())
        path_stat = os.stat(self.lock_path)
        return (fd_stat.st_ino == path_stat.st_ino
                and fd_stat.st_dev == path_stat.st_dev)

    def acquire(self):
        deadline = time.monotonic() + self.timeout
        while True:
            self.fd = os.fdopen(
                os.open(self.lock_path, os.O_RDWR | os.O_CREAT, 0o600), "r+")
            try:
                fcntl.flock(self.fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                self.fd.close()
                self.fd = None
                if time.monotonic() >= deadline:
                    return False
                time.sleep(0.1)
                continue
            # Holder info so client waiters can identify us (PID:EPOCH).
            try:
                self.fd.seek(0)
                self.fd.truncate(0)
                self.fd.write(f"{os.getpid()}:{int(time.time())}")
                self.fd.flush()
                os.fsync(self.fd.fileno())
            except OSError:
                pass  # still hold the flock — proceed (client does the same)
            try:
                if self._verify_inode():
                    return True
            except OSError:
                pass
            # Inode changed under us (stale-break by a sibling) — retry.
            self.fd.close()
            self.fd = None
            if time.monotonic() >= deadline:
                return False

    def still_live(self):
        try:
            return self._verify_inode()
        except OSError:
            return False

    def release(self):
        if self.fd is not None:
            try:
                fcntl.flock(self.fd.fileno(), fcntl.LOCK_UN)
                self.fd.close()
            except OSError:
                pass
            self.fd = None

    def __enter__(self):
        if not self.acquire():
            raise TimeoutError("could not acquire auth.json.lock")
        return self

    def __exit__(self, *exc):
        self.release()
        return False


def http_json(method, url, form=None, timeout=10.0):
    """Return (status, parsed_json_or_None, raw_body). Network errors raise."""
    data = None
    headers = {"Accept": "application/json"}
    if form is not None:
        data = urllib.parse.urlencode(form).encode("utf-8")
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read().decode("utf-8", "replace")
        return resp.status, json.loads(body), body


class RefreshHttpError(Exception):
    def __init__(self, status, body):
        super().__init__(f"HTTP {status}")
        self.status = status
        self.body = body


def http_json_error_checked(method, url, form=None, timeout=10.0):
    try:
        return http_json(method, url, form=form, timeout=timeout)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace") if e.fp else ""
        raise RefreshHttpError(e.code, body) from None


def discover_token_endpoint(issuer):
    """Client protocol.rs discover(): discovery_retry_policy = 1 + 2 attempts,
    500ms -> 2s jittered exponential backoff."""
    url = issuer.rstrip("/") + "/.well-known/openid-configuration"
    attempts = 1 + 2
    for attempt in range(attempts):
        try:
            _, doc, _ = http_json_error_checked("GET", url,
                                                timeout=DISCOVERY_TIMEOUT_SECS)
            endpoint = doc.get("token_endpoint") if isinstance(doc, dict) else None
            if not endpoint:
                raise ValueError("discovery doc missing token_endpoint")
            return endpoint
        except Exception:
            if attempt == attempts - 1:
                raise
            time.sleep(min(0.5 * (2 ** attempt), 2.0) + random.uniform(0, 0.2))


def exchange_refresh_token(token_endpoint, entry):
    """One logical exchange (client retries transient failures twice)."""
    form = [
        ("grant_type", "refresh_token"),
        ("refresh_token", entry["refresh_token"]),
        ("client_id", entry["oidc_client_id"]),
    ]
    if entry.get("principal_type"):
        form.append(("principal_type", entry["principal_type"]))
    if entry.get("principal_id"):
        form.append(("principal_id", entry["principal_id"]))

    attempts = 1 + MAX_TRANSIENT_RETRIES
    for attempt in range(attempts):
        try:
            _, tokens, _ = http_json_error_checked(
                "POST", token_endpoint, form=form, timeout=TOKEN_TIMEOUT_SECS)
            if not isinstance(tokens, dict) or not tokens.get("access_token"):
                raise ValueError("token response missing access_token")
            return tokens
        except RefreshHttpError as e:
            code = None
            try:
                parsed = json.loads(e.body)
                if isinstance(parsed, dict):
                    code = parsed.get("error")
            except ValueError:
                pass
            if code in TERMINAL_ERROR_CODES:
                raise TerminalRefreshError(TERMINAL_ERROR_CODES[code],
                                           f"IdP rejected refresh: {code}")
            transient = (e.status >= 500 or e.status == 429
                         or code is None or code not in TERMINAL_ERROR_CODES)
            if not transient or attempt == attempts - 1:
                raise TransientRefreshError(f"token endpoint HTTP {e.status}")
        except (urllib.error.URLError, socket.timeout, TimeoutError, ValueError) as e:
            if attempt == attempts - 1:
                raise TransientRefreshError(f"token exchange failed: {e}")
        time.sleep(min(0.2 * (2 ** attempt), 2.0) + random.uniform(0, 0.2))


class TerminalRefreshError(Exception):
    def __init__(self, reason, message):
        super().__init__(message)
        self.reason = reason


class TransientRefreshError(Exception):
    pass


def build_updated_entry(entry, tokens, now_ns):
    """In-place field update identical to the client's build_grok_auth:
    every identity field is reused from the stored entry; only token
    material and timestamps change."""
    updated = dict(entry)
    updated["key"] = tokens["access_token"]
    updated["create_time"] = rfc3339_nano(now_ns)
    expires_in = tokens.get("expires_in")
    if isinstance(expires_in, (int, float)) and expires_in > 0:
        updated["expires_at"] = rfc3339_nano(now_ns + int(expires_in) * 1_000_000_000)
    else:
        # Client: expires_at is skip_serializing_if=None — omit, don't write null.
        updated.pop("expires_at", None)
    # Keep the old refresh token when the IdP did not rotate it.
    if isinstance(tokens.get("refresh_token"), str) and tokens["refresh_token"]:
        updated["refresh_token"] = tokens["refresh_token"]
    return updated


def write_auth_store_atomic(auth_path, store):
    """Client storage.rs: tmp file, pretty JSON, 0600, fsync, rename."""
    tmp_path = auth_path + f".{os.getpid()}.tmp"
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(store, f, indent=2, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, auth_path)
        os.chmod(auth_path, 0o600)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def backup_corrupt_auth_file(auth_path):
    backup = auth_path + f".corrupt.{int(time.time() * 1000)}"
    try:
        os.replace(auth_path, backup)
        return backup
    except OSError:
        return None


def result(status, **extra):
    out = {"status": status}
    out.update(extra)
    print(json.dumps(out))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("auth_file", help="path to the client's auth.json")
    parser.add_argument("--dry-run", action="store_true",
                        help="exercise lock/discovery/payload but never POST "
                             "the refresh token nor write (never consumes the RT)")
    parser.add_argument("--lock-timeout", type=float, default=LOCK_TIMEOUT_SECS)
    args = parser.parse_args(argv)

    auth_path = os.path.abspath(os.path.expanduser(args.auth_file))

    try:
        store = read_auth_store(auth_path)
    except (ValueError, OSError) as e:
        result("error", kind="local", detail=f"cannot read auth.json: {e}")
        return 3

    targets = []
    for scope, entry in store.items():
        if not isinstance(entry, dict):
            continue
        if entry.get("auth_mode") not in (None, "oidc"):
            continue  # legacy web-login / api-key entries are not OIDC-refreshable
        if is_oidc_refreshable(entry) and entry_expired(entry):
            targets.append(scope)

    if not targets:
        result("not_needed", detail="no expired OIDC entries with refresh_token",
               path=auth_path)
        return 0

    lock = AuthFileLock(auth_path, timeout=args.lock_timeout)
    if not lock.acquire():
        result("error", kind="transient",
               detail="could not acquire auth.json.lock (sibling mid-refresh?)")
        return 1

    try:
        # Sibling check under the lock: re-read disk; adopt valid entries,
        # and prefer disk's (possibly fresher) refresh_token.
        try:
            disk_store = read_auth_store(auth_path)
        except (ValueError, OSError):
            disk_store = store

        refreshed = []
        adopted = []
        errors = []
        updates = {}  # scope -> freshly refreshed entry (not yet persisted)

        for scope in targets:
            disk_entry = disk_store.get(scope)
            if isinstance(disk_entry, dict) and not entry_expired(disk_entry):
                adopted.append({"scope": scope,
                                "key_suffix": token_suffix(disk_entry.get("key"))})
                continue
            entry = disk_entry if is_oidc_refreshable(disk_entry) else store.get(scope)
            issuer = entry["oidc_issuer"].rstrip("/")

            try:
                token_endpoint = discover_token_endpoint(issuer)
            except Exception as e:
                errors.append({"scope": scope, "kind": "transient",
                               "detail": f"discovery failed: {e}"})
                continue

            if args.dry_run:
                refreshed.append({
                    "scope": scope,
                    "dry_run": True,
                    "token_endpoint": token_endpoint,
                    "client_id": entry["oidc_client_id"],
                    "has_principal": bool(entry.get("principal_type")
                                          or entry.get("principal_id")),
                    "rt_suffix": token_suffix(entry["refresh_token"]),
                })
                continue

            # Client: revalidate the live lock before the irreversible IdP call.
            if not lock.still_live():
                errors.append({"scope": scope, "kind": "transient",
                               "detail": "auth.json.lock lost before IdP call"})
                continue

            # Suspend probe (client oidc/refresh.rs): monotonic pauses across
            # sleep, wall clock does not; a large divergence means the exchange
            # straddled a suspend — the precondition for a lost refresh reply.
            mono0 = time.monotonic()
            wall0 = time.time()
            try:
                tokens = exchange_refresh_token(token_endpoint, entry)
            except TerminalRefreshError as e:
                errors.append({"scope": scope, "kind": "permanent",
                               "reason": e.reason, "detail": str(e)})
                continue
            except TransientRefreshError as e:
                errors.append({"scope": scope, "kind": "transient",
                               "detail": str(e)})
                continue
            spanned = (time.time() - wall0) - (time.monotonic() - mono0)
            if spanned > 60:
                log_err(f"refresh exchange spanned a likely system suspend "
                        f"({spanned:.0f}s); result is still valid but lock may "
                        f"have been broken by a sibling's stale recovery")

            updates[scope] = build_updated_entry(entry, tokens, time.time_ns())
            refreshed.append({"scope": scope,
                              "expires_at": updates[scope].get("expires_at"),
                              "key_suffix": token_suffix(updates[scope].get("key"))})

        if args.dry_run:
            result("dry_run", would_refresh=refreshed, adopted=adopted,
                   errors=errors, path=auth_path)
            return 0

        wrote = False
        if updates:
            # Post-exchange lock check: a suspend during the IdP call may have
            # let a sibling's stale-lock recovery reclaim the lock. Re-acquire
            # and re-check disk before overwriting; adopt any sibling-healed
            # scope instead of clobbering it. If the lock cannot be re-taken,
            # write anyway: our tokens are strictly the newest, os.replace is
            # atomic, and a valid rotated credential heals the file.
            if not lock.still_live():
                log_err("auth.json.lock lost during refresh; re-acquiring before write")
                lock.release()
                if lock.acquire():
                    try:
                        latest = read_auth_store(auth_path)
                    except (ValueError, OSError):
                        latest = {}
                    for scope in list(updates.keys()):
                        disk_entry = latest.get(scope)
                        if isinstance(disk_entry, dict) and not entry_expired(disk_entry):
                            adopted.append({"scope": scope,
                                            "key_suffix": token_suffix(disk_entry.get("key")),
                                            "via": "post-exchange re-check"})
                            del updates[scope]
                            refreshed = [r for r in refreshed if r.get("scope") != scope]
                else:
                    log_err("could not re-acquire auth.json.lock; writing anyway "
                            "(atomic rename, newest credential wins)")
            if updates:
                # Persist: re-read (recovering corrupt), upsert, atomic write.
                try:
                    final_store = read_auth_store(auth_path)
                except ValueError:
                    backup = backup_corrupt_auth_file(auth_path)
                    log_err(f"auth.json was corrupt; backed up to {backup}")
                    final_store = {}
                except OSError as e:
                    result("error", kind="local",
                           detail=f"cannot re-read auth.json before write: {e}")
                    return 3
                for scope, entry in updates.items():
                    final_store[scope] = entry
                try:
                    write_auth_store_atomic(auth_path, final_store)
                    wrote = True
                except OSError as e:
                    result("error", kind="local",
                           detail=f"atomic write failed: {e}",
                           refreshed_unpersisted=refreshed)
                    return 3

        if errors and not refreshed and not adopted:
            kind = "permanent" if all(e.get("kind") == "permanent" for e in errors) \
                else "transient"
            result("error", kind=kind, errors=errors, path=auth_path)
            return 2 if kind == "permanent" else 1

        result("refreshed" if wrote else ("adopted" if adopted else "not_needed"),
               refreshed=refreshed, adopted=adopted, errors=errors,
               path=auth_path)
        # Partial failure with a permanent reason still signals re-login need.
        if any(e.get("kind") == "permanent" for e in errors):
            return 2
        return 0
    finally:
        lock.release()


if __name__ == "__main__":
    sys.exit(main())
