#!/usr/bin/env python3
"""Mock OIDC IdP for refresh-token.py tests.

Serves:
  GET  /.well-known/openid-configuration -> points token_endpoint at self
  POST /oauth2/token                     -> scripted by a scenario JSON file

Scenario file (path passed as argv[2]):
{
  "steps": [
    {"status": 500, "body": {"error": "server_error"}},
    {"status": 200, "body": {"access_token": "AT_NEW", "refresh_token": "RT_NEW",
                              "expires_in": 21600, "token_type": "Bearer"}}
  ]
  // or a single object for a constant response:
  {"status": 400, "body": {"error": "invalid_grant"}}
}

Every POST body (form-decoded) is appended as JSON to the log file (argv[3]).
Usage: mock_oidc_idp.py <port-file> <scenario-file> <request-log>
Prints the bound port to <port-file> then serves until killed.
"""

import json
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT_FILE, SCENARIO_FILE, LOG_FILE = sys.argv[1], sys.argv[2], sys.argv[3]


def load_scenario():
    with open(SCENARIO_FILE, "r", encoding="utf-8") as f:
        doc = json.load(f)
    if "steps" in doc:
        return doc["steps"]
    return [doc]


STEPS = load_scenario()
CALL_COUNT = {"token": 0}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/.well-known/openid-configuration":
            port = self.server.server_address[1]
            self._send(200, {
                "issuer": f"http://127.0.0.1:{port}",
                "authorization_endpoint": f"http://127.0.0.1:{port}/oauth2/authorize",
                "token_endpoint": f"http://127.0.0.1:{port}/oauth2/token",
            })
        else:
            self._send(404, {"error": "not_found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode("utf-8", "replace")
        form = dict(urllib.parse.parse_qsl(raw))
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(json.dumps(form) + "\n")
        if self.path != "/oauth2/token":
            self._send(404, {"error": "not_found"})
            return
        idx = min(CALL_COUNT["token"], len(STEPS) - 1)
        CALL_COUNT["token"] += 1
        step = STEPS[idx]
        self._send(step.get("status", 200), step.get("body", {}))


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    with open(PORT_FILE, "w", encoding="utf-8") as f:
        f.write(str(server.server_address[1]))
    server.serve_forever()


if __name__ == "__main__":
    main()
