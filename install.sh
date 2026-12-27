#!/bin/sh
# Install or update the LicheeRV Nano local web console on a Buildroot image.
# Run as root:  sh install.sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SRC="$ROOT/webconsole"
APP=/opt/rvnano-webconsole
INIT=/etc/init.d/S90webconsole

if [ "$(id -u)" -ne 0 ]; then
	echo "Please run this installer as root." >&2
	exit 1
fi

for file in server.py v2api.py setup_config.py; do
	if [ ! -f "$SRC/$file" ]; then
		echo "Missing file: $SRC/$file" >&2
		exit 1
	fi
done
if [ ! -d "$SRC/static" ]; then
	echo "Missing directory: $SRC/static" >&2
	exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
	echo "python3 is required but was not found." >&2
	exit 1
fi

mkdir -p "$APP/static"
cp -f "$SRC/server.py" "$SRC/v2api.py" "$SRC/setup_config.py" "$APP/"
cp -f "$SRC/static/"* "$APP/static/"
chmod 755 "$APP" "$APP/static"
chmod 644 "$APP/server.py" "$APP/v2api.py" "$APP/setup_config.py"
chmod 644 "$APP/static/"*

if [ ! -f "$APP/config.json" ]; then
	echo "First install: set a password for the console."
	python3 "$APP/setup_config.py" --output "$APP/config.json"
else
	echo "Keeping existing $APP/config.json"
fi
chmod 600 "$APP/config.json" 2>/dev/null || true

cp -f "$SRC/deploy/S90webconsole" "$INIT"
chmod 755 "$INIT"
"$INIT" restart

echo
echo "Web console installed: http://10.203.210.1:8000/"
echo "Login with the username and password you just set (default username: admin)."
echo "Service: $INIT {start|stop|restart|status}    Log: /var/log/rvnano-webconsole.log"
