#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""LicheeRV Nano Web Console - a small dependency-free control panel."""

import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from logging.handlers import RotatingFileHandler
from pathlib import Path
from urllib.parse import urlsplit


# v2api imports this module as "server".  When this file is launched as a
# script it is loaded as "__main__", so expose the same module instance under
# the "server" name as well; otherwise v2api would see a second copy of the
# globals (sessions, configuration, service list, ...).
sys.modules.setdefault("server", sys.modules[__name__])


BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
CONFIG_PATH = BASE_DIR / "config.json"
LOG_PATH = Path("/var/log/rvnano-webconsole.log")
COOKIE_NAME = "rvn_sess"
APP_VERSION = "2.1.0"

LOG = logging.getLogger("rvnano-webconsole")
LOG.setLevel(logging.INFO)
LOG.propagate = False
_format = logging.Formatter("%(asctime)s %(levelname)s %(message)s")
try:
    _file_handler = RotatingFileHandler(
        str(LOG_PATH), maxBytes=300000, backupCount=1, encoding="utf-8"
    )
    _file_handler.setFormatter(_format)
    LOG.addHandler(_file_handler)
except OSError:
    pass
_stream_handler = logging.StreamHandler(sys.stderr)
_stream_handler.setFormatter(_format)
LOG.addHandler(_stream_handler)


try:
    CONFIG = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    USERNAME = str(CONFIG["username"])
    PASSWORD_SALT = bytes.fromhex(CONFIG["salt"])
    PASSWORD_HASH = bytes.fromhex(CONFIG["password_hash"])
    PASSWORD_ITERATIONS = int(CONFIG.get("iterations", 120000))
    PORT = int(CONFIG.get("port", 8000))
    SESSION_TTL = int(float(CONFIG.get("session_hours", 12)) * 3600)
except Exception as exc:  # configuration errors must be visible in the log
    LOG.error("cannot load %s: %s", CONFIG_PATH, exc)
    raise


SERVICES = [
    {
        "id": "sshd",
        "name": "SSH 远程登录",
        "description": "OpenSSH 服务，用于命令行管理开发板",
        "script": "/etc/init.d/S50sshd",
        "procs": ["sshd"],
    },
    {
        "id": "vsftpd",
        "name": "FTP 文件服务",
        "description": "vsftpd 文件传输服务",
        "script": "/etc/init.d/S70vsftpd",
        "procs": ["vsftpd"],
    },
    {
        "id": "avahi",
        "name": "Avahi mDNS",
        "description": "局域网主机名发现（.local）",
        "script": "/etc/init.d/S50avahi-daemon",
        "procs": ["avahi-daemon"],
    },
    {
        "id": "bluetooth",
        "name": "Bluetooth",
        "description": "BlueZ 蓝牙守护进程",
        "script": "/etc/init.d/S40bluetoothd",
        "procs": ["bluetoothd"],
    },
    {
        "id": "ssdpd",
        "name": "SSDP 发现",
        "description": "局域网 SSDP 设备广播发现",
        "script": "/etc/init.d/S50ssdpd",
        "procs": ["ssdpd"],
    },
    {
        "id": "ntpd",
        "name": "NTP 时间同步",
        "description": "网络时间协议客户端 ntpd",
        "script": "/etc/init.d/S49ntp",
        "procs": ["ntpd"],
    },
    {
        "id": "wifi",
        "name": "Wi‑Fi 连接",
        "description": "wpa_supplicant 无线连接（由 S30wifi 管理）",
        "script": "/etc/init.d/S30wifi",
        "procs": ["wpa_supplicant"],
    },
]
SERVICE_BY_ID = {item["id"]: item for item in SERVICES}

SESSIONS = {}
SESSIONS_LOCK = threading.Lock()
SESSIONS_META = {}
FAILED_LOGINS = {}
FAILED_LOCK = threading.Lock()
ACTION_LOCK = threading.Lock()
CPU_LOCK = threading.Lock()


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def read_text(path, default=""):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            return handle.read()
    except OSError:
        return default


def read_int(path, default=0):
    try:
        with open(path, "r", encoding="ascii", errors="ignore") as handle:
            return int(handle.read().strip())
    except (OSError, ValueError):
        return default


def run_command(argv, timeout=5):
    return subprocess.run(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        cwd="/",
    )


def text_of(result):
    return result.stdout.decode("utf-8", "replace") + result.stderr.decode(
        "utf-8", "replace"
    )


def cpu_times():
    try:
        line = read_text("/proc/stat").splitlines()[0]
        values = [int(x) for x in line.split()[1:9]]
        idle = values[3] + (values[4] if len(values) > 4 else 0)
        return (sum(values), idle)
    except (IndexError, ValueError):
        return (0, 0)


CPU_PREVIOUS = None


def cpu_percent():
    global CPU_PREVIOUS
    current = cpu_times()
    with CPU_LOCK:
        previous = CPU_PREVIOUS
        CPU_PREVIOUS = current
    if previous is None:
        return None
    total_delta = current[0] - previous[0]
    idle_delta = current[1] - previous[1]
    if total_delta <= 0:
        return None
    value = 100.0 * (total_delta - idle_delta) / total_delta
    return round(max(0.0, min(100.0, value)), 1)


def os_pretty_name():
    values = {}
    for line in read_text("/etc/os-release").splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            values[key.strip()] = value.strip().strip('"')
    return values.get("PRETTY_NAME") or values.get("NAME") or "Buildroot"


def board_model():
    for candidate in (
        "/proc/device-tree/model",
        "/sys/firmware/devicetree/base/model",
    ):
        try:
            data = Path(candidate).read_bytes().split(b"\x00")[0]
            name = data.decode("utf-8", "replace").strip()
            if name:
                return name
        except OSError:
            continue
    return "LicheeRV Nano"


def hardware_memory_total():
    """DRAM described by the device-tree memory nodes (may exclude firmware reservations)."""
    total = 0
    for reg in Path("/proc/device-tree").glob("memory*/reg"):
        try:
            raw = reg.read_bytes()
        except OSError:
            continue
        # SG200x uses two cells for the address and two for the size.
        if len(raw) % 16:
            continue
        for offset in range(0, len(raw), 16):
            total += int.from_bytes(raw[offset + 8:offset + 16], "big")
    return total


def memory_info():
    info = {}
    for line in read_text("/proc/meminfo").splitlines():
        if ":" not in line:
            continue
        key, rest = line.split(":", 1)
        fields = rest.strip().split()
        if fields and fields[0].isdigit():
            info[key] = int(fields[0]) * 1024
    total = info.get("MemTotal", 0)
    available = info.get("MemAvailable")
    if available is None:
        available = (
            info.get("MemFree", 0)
            + info.get("Buffers", 0)
            + info.get("Cached", 0)
        )
    used = max(0, total - available)
    percent = round(used * 100.0 / total, 1) if total else 0
    hardware_total = hardware_memory_total() or total
    return {
        "total": total,
        "hardware_total": hardware_total,
        "used": used,
        "available": available,
        "percent": percent,
    }


def disk_info():
    disks = []
    for label, mount in (("系统根目录", "/"), ("启动分区", "/boot")):
        try:
            usage = shutil.disk_usage(mount)
            used = usage.used
            total = usage.total
            free = usage.free
            denominator = used + free
            percent = round(used * 100.0 / denominator, 1) if denominator else 0
            disks.append(
                {
                    "label": label,
                    "mount": mount,
                    "total": total,
                    "used": used,
                    "free": free,
                    "percent": percent,
                }
            )
        except OSError:
            continue
    return disks


def temperature_c():
    for candidate in (
        "/sys/class/thermal/thermal_zone0/temp",
        "/sys/class/thermal/thermal_zone1/temp",
    ):
        try:
            value = int(read_text(candidate).strip())
        except ValueError:
            continue
        if value == 0:
            continue
        if value > 1000:
            value = value / 1000.0
        return round(float(value), 1)
    return None


_IFACE_RE = re.compile(r"^\d+:\s+(\S+)\s+inet\s+([0-9.]+)/(\d+)")


def interfaces_info():
    addresses = {}
    try:
        result = run_command(["/usr/sbin/ip", "-4", "-o", "addr", "show"], 4)
        for line in result.stdout.decode("utf-8", "replace").splitlines():
            match = _IFACE_RE.match(line)
            if match:
                name = match.group(1).split("@")[0]
                addresses.setdefault(name, []).append(
                    "%s/%s" % (match.group(2), match.group(3))
                )
    except (OSError, subprocess.SubprocessError):
        LOG.exception("ip addr query failed")

    def order(name):
        wanted = {"usb0": 0, "usb1": 1, "eth0": 2, "wlan0": 3, "lo": 9}
        return (wanted.get(name, 5), name)

    try:
        names = sorted(os.listdir("/sys/class/net"), key=order)
    except OSError:
        names = []
    items = []
    for name in names:
        base = "/sys/class/net/" + name
        state = read_text(base + "/operstate", "unknown").strip()
        if state == "unknown" and name == "lo":
            state = "up"
        if name.startswith("wlan"):
            kind = "wifi"
        elif name.startswith("usb"):
            kind = "usb"
        elif name.startswith("eth"):
            kind = "ethernet"
        elif name == "lo":
            kind = "loopback"
        else:
            kind = "other"
        items.append(
            {
                "name": name,
                "type": kind,
                "state": state,
                "ipv4": addresses.get(name, []),
                "mac": read_text(base + "/address").strip(),
                "rx_bytes": read_int(base + "/statistics/rx_bytes"),
                "tx_bytes": read_int(base + "/statistics/tx_bytes"),
            }
        )
    return items


def wifi_info(interfaces):
    wifi = {
        "available": os.path.exists("/sys/class/net/wlan0"),
        "device": "wlan0",
        "mode": "station" if os.path.exists("/boot/wifi.sta") else "other",
        "state": "unknown",
        "connected": False,
        "ssid": None,
        "signal": None,
        "freq": None,
        "bitrate": None,
        "ipv4": [],
        "configured_ssid": read_text("/boot/wifi.ssid").strip(),
    }
    if not wifi["available"]:
        return wifi

    try:
        result = run_command(["/usr/sbin/wpa_cli", "-i", "wlan0", "status"], 3)
        for line in result.stdout.decode("utf-8", "replace").splitlines():
            if line.startswith("wpa_state="):
                wifi["state"] = line.split("=", 1)[1].strip().lower()
                break
    except (OSError, subprocess.SubprocessError):
        LOG.debug("wpa_cli status failed", exc_info=True)

    try:
        result = run_command(["/usr/sbin/iw", "dev", "wlan0", "link"], 3)
        link = result.stdout.decode("utf-8", "replace")
        if "Connected to " in link:
            wifi["connected"] = True
            for line in link.splitlines():
                stripped = line.strip()
                if stripped.startswith("SSID:"):
                    wifi["ssid"] = iw_unescape(stripped.split(":", 1)[1].lstrip())
                elif stripped.startswith("signal:"):
                    try:
                        wifi["signal"] = int(float(stripped.split()[1]))
                    except (IndexError, ValueError):
                        pass
                elif stripped.startswith("freq:"):
                    try:
                        wifi["freq"] = int(float(stripped.split()[1]))
                    except (IndexError, ValueError):
                        pass
                elif stripped.startswith("tx bitrate:"):
                    wifi["bitrate"] = stripped[len("tx bitrate:"):].strip()
    except (OSError, subprocess.SubprocessError):
        LOG.debug("iw link query failed", exc_info=True)

    for iface in interfaces:
        if iface["name"] == "wlan0":
            wifi["ipv4"] = iface["ipv4"]
            break
    return wifi


def iw_unescape(value):
    """Decode iw's \\xNN escaped SSID output into a Python string."""
    raw = bytearray()
    index = 0
    length = len(value)
    while index < length:
        char = value[index]
        if (
            char == "\\"
            and index + 3 < length
            and value[index + 1] == "x"
            and re.match(r"^[0-9a-fA-F]{2}$", value[index + 2:index + 4])
        ):
            raw.append(int(value[index + 2:index + 4], 16))
            index += 4
        elif char == "\\" and index + 1 < length:
            raw.extend(value[index + 1].encode("utf-8"))
            index += 2
        else:
            raw.extend(char.encode("utf-8"))
            index += 1
    return raw.decode("utf-8", "replace")


def process_map():
    result = {}
    try:
        names = os.listdir("/proc")
    except OSError:
        return result
    for entry in names:
        if not entry.isdigit():
            continue
        try:
            comm = read_text("/proc/" + entry + "/comm").strip()
        except OSError:
            continue
        if comm:
            result.setdefault(comm, []).append(int(entry))
    return result


def services_info():
    procs = process_map()
    rows = []
    for service in SERVICES:
        pids = []
        for proc_name in service["procs"]:
            pids.extend(procs.get(proc_name, []))
        pids = sorted(set(pids))
        rows.append(
            {
                "id": service["id"],
                "name": service["name"],
                "description": service["description"],
                "running": bool(pids),
                "pids": pids[:4],
                "manageable": True,
            }
        )
    rows.append(
        {
            "id": "webconsole",
            "name": "Web 控制台",
            "description": "当前页面所使用的控制台服务",
            "running": True,
            "pids": [os.getpid()],
            "manageable": False,
        }
    )
    return rows


def safe_call(function, default):
    try:
        return function()
    except Exception:  # one probe failing should not break the whole dashboard
        LOG.exception("status probe failed")
        return default


def collect_status():
    interfaces = safe_call(interfaces_info, [])
    try:
        with open("/proc/uptime", "r", encoding="ascii") as handle:
            uptime = float(handle.read().split()[0])
    except (OSError, ValueError, IndexError):
        uptime = 0.0
    try:
        load = [round(value, 2) for value in os.getloadavg()]
    except OSError:
        load = [0.0, 0.0, 0.0]
    uname = os.uname()
    return {
        "ok": True,
        "version": APP_VERSION,
        "time": int(time.time()),
        "system": {
            "hostname": socket.gethostname(),
            "kernel": uname.release,
            "arch": uname.machine,
            "os": os_pretty_name(),
            "board": safe_call(board_model, "LicheeRV Nano"),
        },
        "uptime": uptime,
        "load": load,
        "cpu": {
            "percent": safe_call(cpu_percent, None),
            "cores": os.cpu_count() or 1,
        },
        "memory": safe_call(memory_info, {"total": 0, "used": 0, "available": 0, "percent": 0}),
        "temperature_c": safe_call(temperature_c, None),
        "disks": safe_call(disk_info, []),
        "interfaces": interfaces,
        "wifi": safe_call(lambda: wifi_info(interfaces), {"available": False}),
        "services": safe_call(services_info, []),
    }


def scan_wifi():
    networks = {}
    error_text = ""
    try:
        result = run_command(["/usr/sbin/iw", "dev", "wlan0", "scan"], 12)
        stdout = result.stdout.decode("utf-8", "replace")
        if result.returncode == 0 and stdout.strip():
            current = None

            def commit(block):
                if block and block.get("ssid"):
                    ssid = block["ssid"]
                    existing = networks.get(ssid)
                    if existing is None or block["signal"] > existing["signal"]:
                        networks[ssid] = {
                            "ssid": ssid,
                            "signal": block["signal"],
                            "freq": block["freq"],
                            "secure": block["secure"],
                        }

            for raw_line in stdout.splitlines():
                stripped = raw_line.strip()
                if raw_line.startswith("BSS "):
                    commit(current)
                    current = {"ssid": "", "signal": -100, "freq": 0, "secure": False}
                    continue
                if current is None:
                    continue
                if stripped.startswith("SSID:"):
                    current["ssid"] = iw_unescape(stripped.split(":", 1)[1].lstrip())
                elif stripped.startswith("signal:"):
                    try:
                        current["signal"] = int(float(stripped.split()[1]))
                    except (IndexError, ValueError):
                        pass
                elif stripped.startswith("freq:"):
                    try:
                        current["freq"] = int(float(stripped.split()[1]))
                    except (IndexError, ValueError):
                        pass
                elif stripped.startswith("capability:") and "Privacy" in stripped:
                    current["secure"] = True
                elif stripped.startswith("RSN:") or stripped.startswith("WPA:"):
                    current["secure"] = True
            commit(current)
        else:
            error_text = result.stderr.decode("utf-8", "replace").strip()
    except subprocess.TimeoutExpired:
        raise ApiError(504, "扫描超时，请稍后重试")
    except OSError as exc:
        error_text = str(exc)

    if not networks:
        # Fallback: use the scan results wpa_supplicant already has.
        try:
            result = run_command(["/usr/sbin/wpa_cli", "-i", "wlan0", "scan_results"], 5)
            for line in result.stdout.decode("utf-8", "replace").splitlines():
                if line.startswith("bssid / frequency"):
                    continue
                fields = line.split("\t")
                if len(fields) < 5 or not fields[4].strip():
                    continue
                try:
                    freq = int(fields[1])
                    signal = int(float(fields[2]))
                except (ValueError, IndexError):
                    continue
                flags = fields[3]
                ssid = iw_unescape(fields[4])
                existing = networks.get(ssid)
                net = {
                    "ssid": ssid,
                    "signal": signal,
                    "freq": freq,
                    "secure": ("WPA" in flags) or ("RSN" in flags) or ("SAE" in flags),
                }
                if existing is None or signal > existing["signal"]:
                    networks[ssid] = net
        except (OSError, subprocess.SubprocessError):
            pass

    if not networks and error_text:
        raise ApiError(502, "Wi‑Fi 扫描失败：" + error_text[:200])
    return sorted(networks.values(), key=lambda item: -item["signal"])


def write_boot_text(name, value):
    target = Path("/boot") / name
    temporary = target.with_name("." + name + ".tmp")
    temporary.write_text(value, encoding="utf-8", newline="")
    os.replace(str(temporary), str(target))


def apply_wifi(ssid, password):
    if not isinstance(ssid, str) or not ssid:
        raise ApiError(400, "请输入 Wi‑Fi 名称（SSID）")
    if any(char in ssid for char in ("\r", "\n", "\x00")):
        raise ApiError(400, "SSID 不能包含换行或控制字符")
    if len(ssid.encode("utf-8")) > 32:
        raise ApiError(400, "SSID 不能超过 32 个字节")
    if not isinstance(password, str) or not (8 <= len(password) <= 63):
        raise ApiError(400, "密码长度需为 8–63 个字符")
    if not all(32 <= ord(char) <= 126 for char in password):
        raise ApiError(400, "密码只能包含可见的 ASCII 字符")
    if not os.path.exists("/boot/wifi.sta"):
        raise ApiError(409, "开发板当前不是 Station 模式（/boot/wifi.sta 不存在）")
    if os.path.exists("/boot/wpa_supplicant.conf"):
        raise ApiError(
            409,
            "检测到 /boot/wpa_supplicant.conf 手动配置，请先通过 SSH 移除该文件再使用本面板配置。",
        )
    with ACTION_LOCK:
        try:
            write_boot_text("wifi.ssid", ssid)
            write_boot_text("wifi.pass", password)
        except OSError as exc:
            LOG.exception("writing wifi configuration failed")
            raise ApiError(500, "写入 Wi‑Fi 配置失败：" + str(exc))
        LOG.info("wifi configuration updated; restarting S30wifi")
        try:
            result = subprocess.run(
                ["/bin/sh", "/etc/init.d/S30wifi", "restart"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=25,
                cwd="/",
            )
        except subprocess.TimeoutExpired:
            raise ApiError(504, "Wi‑Fi 配置已保存，但重启网络超时，请稍后刷新状态")
        except OSError as exc:
            raise ApiError(500, "Wi‑Fi 配置已保存，但无法重启网络：" + str(exc))
        if result.returncode != 0:
            LOG.error("S30wifi restart failed with code %s", result.returncode)
            raise ApiError(500, "Wi‑Fi 配置已保存，但重启 Wi‑Fi 服务失败")
        time.sleep(0.2)
        if "wpa_supplicant" not in process_map():
            raise ApiError(500, "Wi‑Fi 配置已保存，但 wpa_supplicant 没有启动")
    return {
        "ok": True,
        "message": "Wi‑Fi 配置已保存，正在连接。状态会在几秒内更新。",
    }


def service_action(service_id, action):
    service = SERVICE_BY_ID.get(service_id)
    if service is None:
        raise ApiError(404, "未知的服务")
    if action not in ("start", "stop", "restart"):
        raise ApiError(400, "不支持的操作")
    script = service["script"]
    if not os.path.exists(script):
        raise ApiError(404, "找不到服务脚本")
    LOG.info("service action: %s %s", service_id, action)
    with ACTION_LOCK:
        verbs = [action]
        if service_id == "avahi" and action == "restart":
            # S50avahi-daemon only implements start|stop|reload.
            verbs = ["stop", "start"]
        outputs = []
        result = None
        for verb in verbs:
            try:
                result = subprocess.run(
                    ["/bin/sh", script, verb],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    timeout=25,
                    cwd="/",
                )
            except subprocess.TimeoutExpired:
                raise ApiError(504, "操作超时")
            except OSError as exc:
                raise ApiError(500, "无法执行服务脚本：" + str(exc))
            part = result.stdout.decode("utf-8", "replace").strip()
            if part:
                outputs.append(part)
            if result.returncode != 0:
                break
        output = "\n".join(outputs).strip()
        if service_id == "wifi":
            # The stock S30wifi script echoes /boot/wifi.pass to stdout.
            # Never send that output to the browser or write it to the log.
            output = ""
        if result.returncode != 0:
            message = service["name"] + " " + action + " 失败"
            if output:
                message += "：" + output[-300:]
            raise ApiError(500, message)
        time.sleep(0.25)
    message = service["name"] + " 已" + {
        "start": "启动",
        "stop": "停止",
        "restart": "重启",
    }[action]
    return {"ok": True, "message": message, "detail": output[-500:]}


def schedule_power(action):
    executable = "/usr/sbin/" + action
    if action not in ("reboot", "poweroff") or not os.path.exists(executable):
        raise ApiError(400, "不支持的电源操作")
    LOG.warning("system action requested: %s", action)

    def run_later():
        time.sleep(1.2)
        try:
            os.sync()
            subprocess.run([executable], timeout=15)
        except Exception:
            LOG.exception("power action failed")

    thread = threading.Thread(target=run_later, daemon=True)
    thread.start()
    return {"ok": True, "message": "正在执行…"}


class ConsoleHandler(BaseHTTPRequestHandler):
    server_version = "RVNanoConsole/" + APP_VERSION
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, fmt, *args):
        LOG.info("%s %s", self.address_string(), fmt % args)

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")

    def _handle(self, method):
        try:
            path = urlsplit(self.path).path
            if method == "GET":
                self._route_get(path)
            else:
                self._route_post(path)
        except ApiError as exc:
            # Some errors are raised before a POST body is consumed. Do not let
            # that unread body poison the next request on a keep-alive socket.
            self.close_connection = True
            self._send_json({"ok": False, "error": exc.message}, exc.status)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            self.close_connection = True
            LOG.error("unhandled error:\n%s", traceback.format_exc())
            try:
                self._send_json({"ok": False, "error": "服务器内部错误"}, 500)
            except OSError:
                pass

    # ---- auth ---------------------------------------------------------
    def _cookie_token(self):
        header = self.headers.get("Cookie")
        if not header:
            return None
        try:
            jar = cookies.SimpleCookie()
            jar.load(header)
            morsel = jar.get(COOKIE_NAME)
            return morsel.value if morsel else None
        except cookies.CookieError:
            return None

    def _session_token(self):
        token = self._cookie_token()
        if not token:
            return None
        with SESSIONS_LOCK:
            expiry = SESSIONS.get(token)
            if expiry is None:
                return None
            if expiry < time.time():
                SESSIONS.pop(token, None)
                SESSIONS_META.pop(token, None)
                return None
            meta = SESSIONS_META.setdefault(token, {})
            now = time.time()
            if "created" not in meta:
                meta["created"] = now
            if now - float(meta.get("last_seen", 0)) > 15:
                meta["last_seen"] = now
        return token

    def _require_auth(self):
        if self._session_token() is None:
            raise ApiError(401, "未登录或会话已过期")

    def _create_session(self):
        token = secrets.token_urlsafe(32)
        with SESSIONS_LOCK:
            now = time.time()
            for key in [key for key, expiry in SESSIONS.items() if expiry < now]:
                SESSIONS.pop(key, None)
                SESSIONS_META.pop(key, None)
            SESSIONS[token] = now + SESSION_TTL
            SESSIONS_META[token] = {
                "created": now,
                "last_seen": now,
                "ip": self.client_address[0] if self.client_address else "",
                "agent": str(self.headers.get("User-Agent", ""))[:180],
            }
        return token

    def _check_origin(self):
        origin = self.headers.get("Origin")
        if origin:
            host = self.headers.get("Host", "")
            if origin not in ("http://" + host, "https://" + host):
                raise ApiError(403, "跨站请求被拒绝")

    def _check_login_rate(self):
        address = self.client_address[0]
        now = time.time()
        with FAILED_LOCK:
            recent = [stamp for stamp in FAILED_LOGINS.get(address, []) if now - stamp < 120]
            FAILED_LOGINS[address] = recent
            blocked = len(recent) >= 8
        if blocked:
            raise ApiError(429, "尝试次数过多，请两分钟后再试")

    def _note_login_failure(self):
        address = self.client_address[0]
        with FAILED_LOCK:
            FAILED_LOGINS.setdefault(address, []).append(time.time())

    def _clear_login_failures(self):
        with FAILED_LOCK:
            FAILED_LOGINS.pop(self.client_address[0], None)

    @staticmethod
    def _verify_password(password):
        if not isinstance(password, str):
            return False
        digest = hashlib.pbkdf2_hmac(
            "sha256",
            password.encode("utf-8"),
            PASSWORD_SALT,
            PASSWORD_ITERATIONS,
            dklen=32,
        )
        return hmac.compare_digest(digest, PASSWORD_HASH)

    # ---- response helpers ---------------------------------------------
    def _security_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")

    def _send_json(self, payload, status=200, extra_headers=None):
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._security_headers()
        if self.close_connection:
            self.send_header("Connection", "close")
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def _send_html(self, filename, status=200):
        file_path = STATIC_DIR / filename
        try:
            body = file_path.read_bytes()
        except OSError:
            LOG.error("missing static file: %s", file_path)
            self._send_json({"ok": False, "error": "页面文件缺失"}, 500)
            return
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
            "script-src 'self' 'unsafe-inline'; connect-src 'self'; "
            "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        )
        self._security_headers()
        self.end_headers()
        self.wfile.write(body)

    def _send_static(self, filename, content_type):
        file_path = STATIC_DIR / filename
        try:
            body = file_path.read_bytes()
        except OSError:
            raise ApiError(404, "文件不存在")
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._security_headers()
        self.end_headers()
        self.wfile.write(body)

    def _json_body(self):
        raw_length = self.headers.get("Content-Length", "0")
        try:
            length = int(raw_length)
        except ValueError:
            raise ApiError(400, "无效的 Content-Length")
        if length < 0 or length > 65536:
            raise ApiError(413, "请求体过大")
        if length == 0:
            return {}
        data = self.rfile.read(length)
        try:
            payload = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise ApiError(400, "请求数据格式错误")
        if not isinstance(payload, dict):
            raise ApiError(400, "请求数据格式错误")
        return payload

    # ---- routing ------------------------------------------------------
    def _route_get(self, path):
        if path.startswith("/api/v2/"):
            import v2api

            v2api.dispatch(self, "GET", path)
            return
        if path in ("/", "/pro", "/pro.html"):
            if self._session_token():
                self._send_html("pro.html")
            else:
                self._send_html("login.html")
            return
        if path in ("/index.html", "/classic"):
            if self._session_token():
                self._send_html("index.html")
            else:
                self._send_html("login.html")
            return
        if path == "/login":
            if self._session_token():
                self._send_html("pro.html")
            else:
                self._send_html("login.html")
            return
        if path == "/static/app.css":
            self._send_static("app.css", "text/css; charset=utf-8")
            return
        if path == "/static/app.js":
            self._send_static("app.js", "application/javascript; charset=utf-8")
            return
        if path == "/static/pro.css":
            self._send_static("pro.css", "text/css; charset=utf-8")
            return
        if path == "/static/pro.js":
            self._send_static("pro.js", "application/javascript; charset=utf-8")
            return
        if path == "/api/health":
            self._send_json({"ok": True, "uptime": time.time(), "version": APP_VERSION})
            return
        if path.startswith("/api/"):
            self._require_auth()
            if path == "/api/status":
                payload = collect_status()
                payload["username"] = USERNAME
                self._send_json(payload)
                return
            if path == "/api/wifi/scan":
                with ACTION_LOCK:
                    networks = scan_wifi()
                self._send_json({"ok": True, "networks": networks})
                return
            if path == "/api/me":
                self._send_json({"ok": True, "username": USERNAME})
                return
            raise ApiError(404, "接口不存在")
        if path == "/favicon.ico":
            self.send_response(204)
            self._security_headers()
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        raise ApiError(404, "页面不存在")

    def _route_post(self, path):
        if path == "/api/login":
            self._check_origin()
            self._check_login_rate()
            payload = self._json_body()
            username = payload.get("username")
            password = payload.get("password")
            if not isinstance(username, str) or not isinstance(password, str):
                raise ApiError(400, "请输入用户名和密码")
            if not (
                hmac.compare_digest(username.encode("utf-8"), USERNAME.encode("utf-8"))
                and self._verify_password(password)
            ):
                self._note_login_failure()
                time.sleep(0.5)
                raise ApiError(401, "用户名或密码错误")
            self._clear_login_failures()
            token = self._create_session()
            cookie = (
                "%s=%s; Path=/; Max-Age=%d; HttpOnly; SameSite=Strict"
                % (COOKIE_NAME, token, SESSION_TTL)
            )
            LOG.info("login succeeded from %s", self.client_address[0])
            self._send_json(
                {"ok": True, "username": USERNAME},
                extra_headers={"Set-Cookie": cookie},
            )
            return

        if path == "/api/logout":
            token = self._cookie_token()
            if token:
                with SESSIONS_LOCK:
                    SESSIONS.pop(token, None)
                    SESSIONS_META.pop(token, None)
            cookie = "%s=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict" % COOKIE_NAME
            self._send_json({"ok": True}, extra_headers={"Set-Cookie": cookie})
            return

        if path.startswith("/api/v2/"):
            import v2api

            v2api.dispatch(self, "POST", path)
            return

        self._require_auth()
        self._check_origin()

        if path == "/api/wifi/connect":
            payload = self._json_body()
            import v2api

            result = v2api.apply_single_wifi(payload.get("ssid"), payload.get("password"))
            self._send_json(result)
            return
        if path == "/api/service":
            payload = self._json_body()
            service_id = payload.get("id")
            action = payload.get("action")
            if not isinstance(service_id, str) or not isinstance(action, str):
                raise ApiError(400, "参数错误")
            result = service_action(service_id, action)
            self._send_json(result)
            return
        if path in ("/api/system/reboot", "/api/system/shutdown"):
            payload = self._json_body()
            if payload.get("confirm") is not True:
                raise ApiError(400, "缺少确认")
            action = "reboot" if path.endswith("reboot") else "poweroff"
            self._send_json(schedule_power(action))
            return
        raise ApiError(404, "接口不存在")


class ConsoleServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    global CPU_PREVIOUS
    CPU_PREVIOUS = cpu_times()
    import v2api

    try:
        server = ConsoleServer(("0.0.0.0", PORT), ConsoleHandler)
    except OSError as exc:
        LOG.error("cannot listen on port %s: %s", PORT, exc)
        raise
    v2api.start()
    LOG.info("LicheeRV Nano Web Console %s listening on 0.0.0.0:%s", APP_VERSION, PORT)
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
