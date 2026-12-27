#!/usr/bin/env python3
"""Create the web-console authentication config.

Run this on the board, for example:
    python3 setup_config.py --output /opt/rvnano-webconsole/config.json

The password is read without echo. In a non-interactive session, pass it on
stdin with --password-stdin.
"""

import argparse
import getpass
import hashlib
import json
import os
import secrets
import sys
from pathlib import Path


def _read_password(use_stdin):
    if use_stdin:
        password = sys.stdin.readline().rstrip("\r\n")
        if not password:
            raise SystemExit("No password was provided on stdin.")
        return password
    if not sys.stdin.isatty():
        raise SystemExit("Not a terminal. Use --password-stdin to provide the password.")
    password = getpass.getpass("New console password: ")
    confirm = getpass.getpass("Repeat password: ")
    if password != confirm:
        raise SystemExit("Passwords do not match.")
    return password


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--username", default="admin", help="login name (default: admin)")
    parser.add_argument("--output", default=str(Path(__file__).resolve().with_name("config.json")),
                        help="path of the config file to create")
    parser.add_argument("--port", type=int, default=8000, help="HTTP port (default: 8000)")
    parser.add_argument("--session-hours", type=float, default=12,
                        help="session lifetime in hours (default: 12)")
    parser.add_argument("--iterations", type=int, default=120000,
                        help="PBKDF2-HMAC-SHA256 iterations (default: 120000)")
    parser.add_argument("--password-stdin", action="store_true",
                        help="read the password from one line on stdin")
    args = parser.parse_args()

    if not args.username.strip():
        raise SystemExit("The username must not be empty.")
    if not 1 <= args.port <= 65535:
        raise SystemExit("The port must be between 1 and 65535.")
    if args.session_hours <= 0:
        raise SystemExit("session-hours must be positive.")
    if args.iterations < 10000:
        raise SystemExit("iterations must be at least 10000.")

    password = _read_password(args.password_stdin)
    if not 8 <= len(password) <= 128:
        raise SystemExit("The password must be 8-128 characters long.")

    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt, args.iterations, dklen=32
    )
    config = {
        "username": args.username.strip(),
        "salt": salt.hex(),
        "password_hash": digest.hex(),
        "iterations": args.iterations,
        "port": args.port,
        "session_hours": args.session_hours,
    }

    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    temp = output.with_name(output.name + ".tmp")
    temp.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(temp, 0o600)
    except OSError:
        pass
    os.replace(temp, output)
    print("Wrote {}".format(output))


if __name__ == "__main__":
    main()
