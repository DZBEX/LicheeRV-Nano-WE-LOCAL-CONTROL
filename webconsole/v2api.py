#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Extended features for the LicheeRV Nano web console (v2).

Only the Python standard library is used.  The module is imported lazily by
server.py after that module has loaded, and reuses its config/auth helpers.
"""

import base64
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import tarfile
import threading
import time
from collections import deque
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

import server as app
from server import ApiError, LOG


BASE_DIR = app.BASE_DIR
STATIC_DIR = app.STATIC_DIR
CONFIG_PATH = app.CONFIG_PATH
DATA_DIR = BASE_DIR / "data"
SETTINGS_PATH = DATA_DIR / "settings.json"
PROFILES_PATH = DATA_DIR / "wifi_profiles.json"
SCHEDULES_PATH = DATA_DIR / "schedules.json"
TOKENS_PATH = DATA_DIR / "tokens.json"
SCRIPTS_DIR = BASE_DIR / "scripts"
SNAPSHOT_DIR = DATA_DIR / "snapshots"
STAGING_DIR = BASE_DIR / "staging"
LOG_HISTORY = DATA_DIR / "monitor.json"
MAX_JSON = 512 * 1024
MAX_UPLOAD = 40 * 1024 * 1024
MAX_CONFIG_BACKUP = 1024 * 1024

_DATA_LOCK = threading.RLock()
_STOP_EVENT = threading.Event()
_WAKE_EVENT = threading.Event()
_STARTED = False
_HISTORY = deque(maxlen=720)
_ALERTS = deque(maxlen=100)
_ACTIVE_ALERTS = []
_ALERT_FLAGS = {}
_PREV_CPU = None
_PREV_NET = None
_PREV_MONO = None
_MQTT_STATUS = {"connected": False, "last_error": "", "last_connect": None,
                "last_publish": None, "last_publish_error": ""}
_TOKEN_LAST_WRITE = 0
_RUNNING_TASKS = set()


DEFAULT_SETTINGS = {
    "alerts": {
        "enabled": True,
        "temp_c": 70.0,
        "memory_percent": 90.0,
        "load1": 3.5,
        "disk_percent": 90.0,
    },
    "mqtt": {
        "enabled": False,
        "host": "",
        "port": 1883,
        "username": "",
        "password": "",
        "prefix": "rvnano",
        "discovery": True,
        "discovery_prefix": "homeassistant",
        "interval": 15,
    },
    "wifi": {
        "static": {
            "enabled": False,
            "address": "",
            "prefix": 24,
            "gateway": "",
            "dns": "",
        }
    },
}


def _ensure_dirs():
    for directory in (DATA_DIR, SCRIPTS_DIR, SNAPSHOT_DIR, STAGING_DIR):
        directory.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(DATA_DIR, 0o700)
    except OSError:
        pass


def _deep_merge(base, extra):
    result = dict(base)
    for key, value in (extra or {}).items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = _deep_merge(result[key], value)
        else:
            result[key] = value
    return result


def get_settings():
    loaded = _read_json(SETTINGS_PATH, {})
    if not isinstance(loaded, dict):
        loaded = {}
    return _deep_merge(DEFAULT_SETTINGS, loaded)


def _read_json(path, default):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def _atomic_write(path, data, mode=None):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, str):
        data = data.encode("utf-8")
    tmp = path.with_name("." + path.name + "." + secrets.token_hex(4) + ".tmp")
    try:
        with open(tmp, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if mode is not None:
            os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def _write_json(path, value, mode=0o600):
    _atomic_write(path, json.dumps(value, ensure_ascii=False, indent=2), mode)


def _save_settings(settings):
    _write_json(SETTINGS_PATH, settings)


def _as_number(value, low, high, label):
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ApiError(400, label + "必须是数字")
    if number != number or number < low or number > high:
        raise ApiError(400, "%s需在 %s–%s 之间" % (label, low, high))
    return number


def _as_int(value, low, high, label):
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise ApiError(400, label + "必须是整数")
    if number < low or number > high:
        raise ApiError(400, "%s需在 %s–%s 之间" % (label, low, high))
    return number


def _run(argv, timeout=10):
    return subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, timeout=timeout, cwd="/")


def _output(result, limit=20000):
    text = result.stdout.decode("utf-8", "replace") if isinstance(result.stdout, bytes) else str(result.stdout or "")
    return text[-limit:]


def _validate_ipv4(value, label, allow_empty=False):
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise ApiError(400, label + "格式不正确")
    value = value.strip()
    if not value and allow_empty:
        return ""
    parts = value.split(".")
    if len(parts) != 4 or any((not p.isdigit()) or len(p) > 3 or int(p) > 255 for p in parts):
        raise ApiError(400, label + "必须是 IPv4 地址")
    if parts[0] in ("0", "127") or int(parts[0]) >= 224:
        raise ApiError(400, label + "不能使用此地址段")
    return value


def _validate_prefix24(value, label):
    value = str(value).strip()
    match = re.fullmatch(r"10\.(\d{1,3})\.(\d{1,3})", value)
    if not match or int(match.group(1)) > 254 or int(match.group(2)) > 254:
        raise ApiError(400, label + "必须形如 10.x.y（x、y 为 0–254）")
    return value


def _tail_lines(path, count):
    try:
        with open(path, "rb") as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            handle.seek(max(0, size - 160 * 1024))
            raw = handle.read()
        lines = raw.decode("utf-8", "replace").splitlines()
        return "\n".join(lines[-count:])
    except OSError:
        return ""


# ---- sessions and API tokens --------------------------------------------

def _token_hash(token):
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _load_tokens():
    value = _read_json(TOKENS_PATH, [])
    return value if isinstance(value, list) else []


def _save_tokens(rows):
    _write_json(TOKENS_PATH, rows)


def _token_by_string(token):
    if not isinstance(token, str) or not token:
        return None
    digest = _token_hash(token)
    for row in _load_tokens():
        if hmac.compare_digest(str(row.get("hash", "")), digest):
            return row
    return None


def _touch_token(token):
    global _TOKEN_LAST_WRITE
    now = time.time()
    if now - _TOKEN_LAST_WRITE < 30:
        return
    _TOKEN_LAST_WRITE = now
    with _DATA_LOCK:
        rows = _load_tokens()
        digest = _token_hash(token)
        changed = False
        for row in rows:
            if hmac.compare_digest(str(row.get("hash", "")), digest):
                row["last_used"] = int(now)
                changed = True
                break
        if changed:
            _save_tokens(rows)


def _bearer_token(handler):
    auth = handler.headers.get("Authorization", "")
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return None


def _auth(handler, write=False):
    """Return (kind, token, scopes). Cookie sessions have all scopes; a
    bearer token needs read for GETs and control for mutations."""
    token = handler._session_token()
    if token:
        return "session", token, {"read", "control"}
    bearer = _bearer_token(handler)
    if bearer:
        row = _token_by_string(bearer)
        if row is not None:
            scopes = set(row.get("scopes") or [])
            needed = "control" if write else "read"
            if needed not in scopes and not ("control" in scopes and needed == "read"):
                raise ApiError(403, "API Token 权限不足")
            _touch_token(bearer)
            return "token", bearer, scopes
        raise ApiError(401, "API Token 无效")
    raise ApiError(401, "未登录或会话已过期")


def _session_id(token):
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]


def _session_rows(handler, current):
    now = time.time()
    rows = []
    with app.SESSIONS_LOCK:
        expired = [key for key, expiry in app.SESSIONS.items() if expiry < now]
        for key in expired:
            app.SESSIONS.pop(key, None)
            app.SESSIONS_META.pop(key, None)
        for token, expiry in app.SESSIONS.items():
            meta = app.SESSIONS_META.get(token, {})
            rows.append({
                "id": _session_id(token),
                "current": token == current,
                "created": int(meta.get("created", 0)),
                "last_seen": int(meta.get("last_seen", 0)),
                "last_seen_text": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(meta.get("last_seen", 0))) if meta.get("last_seen") else "",
                "ip": meta.get("ip", ""),
                "agent": meta.get("agent", ""),
                "expires": int(expiry),
            })
    rows.sort(key=lambda row: row["last_seen"], reverse=True)
    return rows


def _revoke_sessions(handler, session_id):
    current = handler._cookie_token()
    with app.SESSIONS_LOCK:
        targets = []
        for token in list(app.SESSIONS):
            if session_id == "others":
                if token != current:
                    targets.append(token)
            elif _session_id(token) == session_id and token != current:
                targets.append(token)
        for token in targets:
            app.SESSIONS.pop(token, None)
            app.SESSIONS_META.pop(token, None)
    return len(targets)


# ---- monitor history and alerts -----------------------------------------

def _cpu_snapshot():
    try:
        fields = [int(x) for x in Path("/proc/stat").read_text().splitlines()[0].split()[1:9]]
        idle = fields[3] + (fields[4] if len(fields) > 4 else 0)
        return (sum(fields), idle)
    except (OSError, ValueError, IndexError):
        return None


def _net_totals():
    rx = tx = 0
    try:
        for name in os.listdir("/sys/class/net"):
            if name == "lo":
                continue
            base = Path("/sys/class/net") / name / "statistics"
            try:
                rx += int((base / "rx_bytes").read_text().strip())
                tx += int((base / "tx_bytes").read_text().strip())
            except (OSError, ValueError):
                pass
    except OSError:
        pass
    return rx, tx


def _disk_percent():
    try:
        usage = shutil.disk_usage("/")
        return round(usage.used * 100.0 / (usage.used + usage.free), 1)
    except OSError:
        return 0.0


def _append_alert(metric, label, value, threshold, unit):
    alert = {
        "time": int(time.time()),
        "metric": metric,
        "label": label,
        "value": round(float(value), 1),
        "threshold": round(float(threshold), 1),
        "unit": unit,
        "message": "%s %s%s，超过阈值 %s%s" % (label, round(float(value), 1), unit, round(float(threshold), 1), unit),
    }
    with _DATA_LOCK:
        _ALERTS.append(alert)
    LOG.warning("alert: %s", alert["message"])


def _evaluate_alerts(sample, settings):
    global _ACTIVE_ALERTS
    limits = settings.get("alerts", {})
    active = []
    checks = [
        ("temperature_c", "SoC 温度", sample.get("temp"), limits.get("temp_c"), "°C"),
        ("memory_percent", "内存占用", sample.get("mem"), limits.get("memory_percent"), "%"),
        ("load1", "1 分钟负载", sample.get("load"), limits.get("load1"), ""),
        ("disk_percent", "根目录占用", sample.get("disk"), limits.get("disk_percent"), "%"),
    ]
    for metric, label, value, threshold, unit in checks:
        if value is None or threshold is None:
            continue
        firing = bool(limits.get("enabled", True)) and float(value) >= float(threshold)
        if firing:
            active.append({"metric": metric, "label": label, "value": value,
                           "threshold": threshold, "unit": unit})
        if firing and not _ALERT_FLAGS.get(metric):
            _append_alert(metric, label, value, threshold, unit)
        _ALERT_FLAGS[metric] = firing
    _ACTIVE_ALERTS = active


def _monitor_loop():
    global _PREV_CPU, _PREV_NET, _PREV_MONO
    while not _STOP_EVENT.is_set():
        started = time.monotonic()
        mono = time.monotonic()
        now = time.time()
        cpu = None
        snap = _cpu_snapshot()
        if snap is not None and _PREV_CPU is not None:
            total_delta = snap[0] - _PREV_CPU[0]
            idle_delta = snap[1] - _PREV_CPU[1]
            if total_delta > 0:
                cpu = round(max(0.0, min(100.0, 100.0 * (total_delta - idle_delta) / total_delta)), 1)
        if snap is not None:
            _PREV_CPU = snap
        net = _net_totals()
        rx_rate = tx_rate = 0
        if _PREV_NET is not None and _PREV_MONO is not None and mono > _PREV_MONO:
            elapsed = mono - _PREV_MONO
            rx_rate = round(max(0, net[0] - _PREV_NET[0]) / elapsed, 1)
            tx_rate = round(max(0, net[1] - _PREV_NET[1]) / elapsed, 1)
        _PREV_NET = net
        _PREV_MONO = mono
        try:
            memory = app.memory_info().get("percent", 0)
        except Exception:
            memory = 0
        temp = app.temperature_c()
        try:
            load = round(os.getloadavg()[0], 2)
        except OSError:
            load = 0
        sample = {"t": int(now), "cpu": cpu, "mem": memory, "temp": temp,
                  "load": load, "rx": rx_rate, "tx": tx_rate,
                  "disk": _disk_percent()}
        with _DATA_LOCK:
            _HISTORY.append(sample)
        try:
            _evaluate_alerts(sample, get_settings())
        except Exception:
            LOG.exception("alert evaluation failed")
        delay = max(1.0, 5.0 - (time.monotonic() - started))
        _STOP_EVENT.wait(delay)


def monitor_payload(minutes=60):
    cutoff = time.time() - max(1, min(720, int(minutes))) * 60
    with _DATA_LOCK:
        points = [dict(row) for row in _HISTORY if row["t"] >= cutoff]
        alerts = list(_ALERTS)
    return {"ok": True, "server_time": int(time.time()), "interval": 5,
            "points": points, "active_alerts": list(_ACTIVE_ALERTS),
            "alerts": alerts, "thresholds": get_settings()["alerts"]}


def set_monitor_config(payload):
    current = get_settings()
    patch = {}
    if "enabled" in payload:
        patch["enabled"] = bool(payload["enabled"])
    for key, low, high, label in (("temp_c", 30, 100, "温度阈值"),
                                  ("memory_percent", 30, 99.9, "内存阈值"),
                                  ("load1", 0.1, 50, "负载阈值"),
                                  ("disk_percent", 30, 99, "磁盘阈值")):
        if key in payload:
            patch[key] = _as_number(payload[key], low, high, label)
    current["alerts"] = _deep_merge(current["alerts"], patch)
    _save_settings(current)
    return {"ok": True, "thresholds": current["alerts"], "message": "告警阈值已保存"}


# ---- logs and processes -------------------------------------------------

LOG_SOURCES = {
    "messages": ("系统消息", "/var/log/messages"),
    "webconsole": ("控制台日志", "/var/log/rvnano-webconsole.log"),
    "kern": ("内核日志 (dmesg)", None),
    "boot": ("启动消息", "/var/log/boot.log"),
}


def get_logs(name="messages", lines=200):
    lines = max(10, min(1000, int(lines)))
    source = LOG_SOURCES.get(name)
    if source is None:
        raise ApiError(404, "未知的日志来源")
    if name == "kern":
        try:
            result = _run(["/bin/dmesg"], 8)
            text = _output(result)
        except (OSError, subprocess.SubprocessError) as exc:
            raise ApiError(500, "读取内核日志失败：" + str(exc))
    else:
        text = _tail_lines(source[1], lines)
        if not text:
            text = "（暂无日志或日志为空）"
    return {"ok": True, "name": name, "label": source[0], "text": "\n".join(text.splitlines()[-lines:]),
            "sources": [{"name": key, "label": value[0]} for key, value in LOG_SOURCES.items() if value[1] is None or os.path.exists(value[1])]}


def _read_proc_status(pid):
    fields = {}
    try:
        for line in Path("/proc/%s/status" % pid).read_text(errors="replace").splitlines():
            if ":" in line:
                key, rest = line.split(":", 1)
                fields[key] = rest.strip()
    except OSError:
        pass
    return fields


def list_processes():
    rows = []
    try:
        names = os.listdir("/proc")
    except OSError:
        names = []
    for entry in names:
        if not entry.isdigit():
            continue
        pid = int(entry)
        status = _read_proc_status(entry)
        if not status:
            continue
        try:
            cmd = Path("/proc/%s/cmdline" % entry).read_bytes().replace(b"\x00", b" ").decode("utf-8", "replace").strip()
        except OSError:
            cmd = ""
        name = status.get("Name", "")
        rss = 0
        match = re.search(r"(\d+)", status.get("VmRSS", ""))
        if match:
            rss = int(match.group(1))
        uid = status.get("Uid", "0").split()[0] if status.get("Uid") else "0"
        try:
            user = __import__("pwd").getpwuid(int(uid)).pw_name
        except (KeyError, ValueError, ImportError):
            user = uid
        rows.append({"pid": pid, "name": name, "state": status.get("State", "").split()[0] if status.get("State") else "",
                     "ppid": int(status.get("PPid", "0") or 0), "user": user, "rss_kb": rss,
                     "cmd": (cmd or ("[" + name + "]"))[:600],
                     "protected": pid == 1 or pid == os.getpid() or not cmd})
    rows.sort(key=lambda row: (row["protected"], -row["rss_kb"], row["pid"]))
    return {"ok": True, "processes": rows, "count": len(rows)}


def kill_process(payload):
    pid = _as_int(payload.get("pid"), 1, 10 ** 7, "PID")
    sig_name = payload.get("signal", "TERM")
    if sig_name not in ("TERM", "KILL"):
        raise ApiError(400, "只支持 TERM 或 KILL 信号")
    if pid == 1 or pid == os.getpid():
        raise ApiError(403, "不能结束这个关键进程")
    status = _read_proc_status(str(pid))
    if not status:
        raise ApiError(404, "进程不存在")
    name = status.get("Name", "")
    try:
        cmd = Path("/proc/%d/cmdline" % pid).read_bytes().strip(b"\x00")
    except OSError:
        cmd = b""
    if not cmd:
        raise ApiError(403, "内核线程不能从面板结束")
    for service in app.SERVICES:
        if name in service.get("procs", []):
            raise ApiError(409, "请在“服务”页管理该系统服务")
    try:
        os.kill(pid, getattr(__import__("signal"), sig_name))
    except ProcessLookupError:
        raise ApiError(404, "进程已经退出")
    except PermissionError:
        raise ApiError(403, "没有权限结束该进程")
    time.sleep(0.2)
    return {"ok": True, "message": "已向 PID %d 发送 %s 信号" % (pid, sig_name)}


# ---- files and configuration backups -----------------------------------

FILE_ROOTS = ("/boot", "/root", "/opt")
PROTECTED_PATHS = {
    "/boot/boot.sd",
    "/boot/fip.bin",
    str(BASE_DIR / "server.py"),
    str(BASE_DIR / "v2api.py"),
    str(CONFIG_PATH),
}
_BOOT_PROTECTED = {"boot.sd", "fip.bin", "usb.dev", "usb.rndis", "usb.ncm",
                   "wpa_supplicant.conf", "hostapd.conf", "wifi.sta", "wifi.ap",
                   "wifi.mon", "wifi.nodhcp", "usb.rndis.mac", "usb.ncm.mac",
                   "rndis.ipv4_prefix", "ncm.ipv4_prefix", "rndis.nodhcpd",
                   "ncm.nodhcpd", "eth.nodhcp", "wifi.ssid", "wifi.pass",
                   "wifi.ipv4_prefix"}


def _allowed_root(path):
    return any(path == root or path.startswith(root + "/") for root in FILE_ROOTS)


def _file_path(raw, allow_root=True):
    if not isinstance(raw, str) or not raw.startswith("/") or "\x00" in raw:
        raise ApiError(400, "路径必须是绝对路径")
    real = os.path.realpath(raw)
    if not _allowed_root(real):
        raise ApiError(403, "只能管理 /boot、/root、/opt 下的文件")
    if not allow_root and real in FILE_ROOTS:
        raise ApiError(403, "不能修改这个根目录")
    return real


def _check_writable(path):
    if os.path.realpath(path) in {os.path.realpath(p) for p in PROTECTED_PATHS}:
        raise ApiError(403, "这个文件受保护；请使用备份恢复或固件暂存功能")


def _path_entry(entry):
    path = entry.path
    try:
        stat = entry.stat(follow_symlinks=False)
    except OSError:
        stat = None
    is_link = entry.is_symlink()
    is_dir = entry.is_dir(follow_symlinks=False)
    kind = "link" if is_link else ("dir" if is_dir else "file")
    result = {"name": entry.name, "path": path, "type": kind,
              "size": stat.st_size if stat else 0,
              "mtime": int(stat.st_mtime) if stat else 0,
              "protected": os.path.realpath(path) in {os.path.realpath(p) for p in PROTECTED_PATHS}}
    if is_link:
        try:
            result["target"] = os.readlink(path)
        except OSError:
            result["target"] = ""
    return result


def file_list(path):
    real = _file_path(path or "/boot")
    if not os.path.exists(real):
        raise ApiError(404, "路径不存在")
    if not os.path.isdir(real):
        raise ApiError(400, "这不是目录")
    try:
        entries = [_path_entry(entry) for entry in os.scandir(real)]
    except OSError as exc:
        raise ApiError(500, "无法读取目录：" + str(exc))
    entries.sort(key=lambda row: (0 if row["type"] == "dir" else 1, row["name"].lower()))
    parent = os.path.dirname(real)
    if not _allowed_root(parent) or real in FILE_ROOTS:
        parent = None
    return {"ok": True, "path": real, "parent": parent, "entries": entries,
            "roots": [{"name": "启动分区", "path": "/boot"},
                      {"name": "root 家目录", "path": "/root"},
                      {"name": "控制台程序", "path": "/opt"}],
            "writable": real not in FILE_ROOTS or real not in ("/boot",),
            "note": "注意：USB 和 Wi‑Fi 的关键配置由控制台管理；手动修改后需要相应重启服务。"}


def file_read(path):
    real = _file_path(path)
    if not os.path.isfile(real):
        raise ApiError(400, "这不是普通文件")
    size = os.path.getsize(real)
    if size > 512 * 1024:
        raise ApiError(413, "文件大于 512 KB，请下载查看")
    try:
        raw = Path(real).read_bytes()
    except OSError as exc:
        raise ApiError(500, "读取失败：" + str(exc))
    if b"\x00" in raw:
        raise ApiError(415, "这是二进制文件，请使用下载")
    try:
        content = raw.decode("utf-8")
        encoding = "utf-8"
    except UnicodeDecodeError:
        content = raw.decode("latin-1")
        encoding = "latin-1"
    return {"ok": True, "path": real, "content": content, "size": size,
            "encoding": encoding, "protected": real in PROTECTED_PATHS,
            "mtime": int(os.path.getmtime(real))}


def file_save(payload):
    real = _file_path(payload.get("path"))
    _check_writable(real)
    if not os.path.isfile(real):
        raise ApiError(404, "文件不存在")
    content = payload.get("content")
    if not isinstance(content, str):
        raise ApiError(400, "缺少文件内容")
    data = content.encode(payload.get("encoding", "utf-8") if payload.get("encoding") == "latin-1" else "utf-8")
    if len(data) > 512 * 1024:
        raise ApiError(413, "文本文件不能超过 512 KB")
    mode = os.stat(real).st_mode & 0o777
    _atomic_write(real, data, mode)
    LOG.info("file manager saved %s (%d bytes)", real, len(data))
    return {"ok": True, "path": real, "size": len(data), "mtime": int(time.time()),
            "message": "已保存：" + os.path.basename(real)}


def file_create(payload):
    parent = _file_path(payload.get("path") or "/boot")
    name = payload.get("name", "")
    if not isinstance(name, str) or not name or "/" in name or "\\" in name or name in (".", "..") or "\x00" in name:
        raise ApiError(400, "文件名不合法")
    if not os.path.isdir(parent):
        raise ApiError(400, "目标目录不存在")
    path = os.path.join(parent, name)
    if os.path.exists(path):
        raise ApiError(409, "同名文件已存在")
    if os.path.realpath(path) in PROTECTED_PATHS or (parent == "/boot" and name in _BOOT_PROTECTED):
        raise ApiError(403, "这个文件名受保护")
    content = payload.get("content", "")
    if not isinstance(content, str):
        raise ApiError(400, "文件内容必须是文本")
    data = content.encode("utf-8")
    if len(data) > 512 * 1024:
        raise ApiError(413, "文本文件不能超过 512 KB")
    _atomic_write(path, data, 0o755 if name.endswith(".sh") else 0o644)
    return {"ok": True, "path": path, "message": "已创建：" + name}


def file_mkdir(payload):
    parent = _file_path(payload.get("path") or "/root")
    name = payload.get("name", "")
    if not isinstance(name, str) or not name or "/" in name or "\\" in name or name in (".", "..") or "\x00" in name:
        raise ApiError(400, "目录名不合法")
    if not os.path.isdir(parent):
        raise ApiError(400, "目标目录不存在")
    path = os.path.join(parent, name)
    if os.path.exists(path):
        raise ApiError(409, "同名文件或目录已存在")
    try:
        os.mkdir(path, 0o755)
    except OSError as exc:
        raise ApiError(500, "创建目录失败：" + str(exc))
    return {"ok": True, "path": path, "message": "已创建目录：" + name}


def file_rename(payload):
    path = _file_path(payload.get("path"), allow_root=False)
    _check_writable(path)
    target = payload.get("to")
    if isinstance(target, str):
        target = _file_path(target, allow_root=False)
    else:
        raise ApiError(400, "缺少新路径")
    _check_writable(target)
    if not os.path.exists(path):
        raise ApiError(404, "源文件不存在")
    if os.path.exists(target):
        raise ApiError(409, "目标已存在")
    if not os.path.isdir(os.path.dirname(target)):
        raise ApiError(400, "目标目录不存在")
    try:
        os.rename(path, target)
    except OSError as exc:
        raise ApiError(500, "重命名失败：" + str(exc))
    return {"ok": True, "path": target, "message": "已重命名"}


def file_delete(payload):
    path = _file_path(payload.get("path"), allow_root=False)
    _check_writable(path)
    if not os.path.lexists(path):
        raise ApiError(404, "文件不存在")
    try:
        if os.path.isdir(path) and not os.path.islink(path):
            if payload.get("recursive") is True:
                shutil.rmtree(path)
            else:
                os.rmdir(path)
        else:
            os.unlink(path)
    except OSError as exc:
        raise ApiError(409, "删除失败（目录可能非空）：" + str(exc))
    LOG.info("file manager deleted %s", path)
    return {"ok": True, "message": "已删除：" + os.path.basename(path)}


def file_download(path):
    real = _file_path(path)
    if not os.path.isfile(real):
        raise ApiError(400, "这不是普通文件")
    if os.path.getsize(real) > 50 * 1024 * 1024:
        raise ApiError(413, "文件超过 50 MB，请使用 SCP 下载")
    return real, os.path.basename(real)


def receive_file_upload(handler, directory, name, max_size=MAX_UPLOAD):
    directory = _file_path(directory or "/root")
    if not os.path.isdir(directory):
        raise ApiError(400, "目标目录不存在")
    if not isinstance(name, str) or not name or "/" in name or "\\" in name or name in (".", "..") or "\x00" in name:
        raise ApiError(400, "文件名不合法")
    target = os.path.join(directory, name)
    if os.path.realpath(target) in {os.path.realpath(p) for p in PROTECTED_PATHS} or (directory == "/boot" and name in _BOOT_PROTECTED):
        raise ApiError(403, "这个文件名由控制台管理，不能上传覆盖")
    try:
        length = int(handler.headers.get("Content-Length", "-1"))
    except ValueError:
        length = -1
    if length < 0 or length > max_size:
        raise ApiError(413, "文件大小超过限制（%d MB）" % (max_size // (1024 * 1024)))
    temp = os.path.join(directory, "." + name + ".upload-" + secrets.token_hex(4))
    remaining = length
    try:
        with open(temp, "wb") as out:
            while remaining > 0:
                chunk = handler.rfile.read(min(65536, remaining))
                if not chunk:
                    raise ApiError(400, "上传中断")
                out.write(chunk)
                remaining -= len(chunk)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, target)
    except OSError as exc:
        try:
            if os.path.exists(temp):
                os.unlink(temp)
        except OSError:
            pass
        raise ApiError(500, "保存上传文件失败：" + str(exc))
    return {"ok": True, "path": target, "size": length, "message": "已上传：" + name}


BACKUP_BOOT_FILES = ("wifi.sta", "wifi.ap", "wifi.mon", "wifi.ssid", "wifi.pass",
                     "wifi.nodhcp", "wifi.ipv4_prefix", "wpa_supplicant.conf",
                     "hostapd.conf", "usb.dev", "usb.rndis", "usb.ncm",
                     "usb.rndis.mac", "usb.ncm.mac", "rndis.ipv4_prefix",
                     "ncm.ipv4_prefix", "rndis.nodhcpd", "ncm.nodhcpd",
                     "eth.nodhcp", "hostname")


def _backup_entries():
    rows = [("config.json", CONFIG_PATH), ("data/settings.json", SETTINGS_PATH),
            ("data/wifi_profiles.json", PROFILES_PATH), ("data/schedules.json", SCHEDULES_PATH),
            ("data/tokens.json", TOKENS_PATH), ("system/hostname", Path("/etc/hostname"))]
    rows.extend(("boot/" + name, Path("/boot") / name) for name in BACKUP_BOOT_FILES)
    return rows


def build_backup():
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w:gz") as archive:
        for arcname, path in _backup_entries():
            try:
                if not path.is_file() or path.stat().st_size > MAX_CONFIG_BACKUP:
                    continue
                info = archive.gettarinfo(str(path), arcname=arcname)
                info.uid = info.gid = 0
                info.uname = info.gname = "root"
                with open(path, "rb") as source:
                    archive.addfile(info, source)
            except OSError:
                continue
    return output.getvalue()


def restore_backup(data):
    if not data or len(data) > 4 * MAX_CONFIG_BACKUP:
        raise ApiError(400, "备份文件为空或超过 4 MB")
    allowed = {arc for arc, _ in _backup_entries()}
    files = {}
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
            for member in archive.getmembers():
                if member.isdir():
                    continue
                if not member.isfile() or member.name not in allowed:
                    raise ApiError(400, "备份包含不支持的文件：" + member.name[:120])
                if member.size > MAX_CONFIG_BACKUP:
                    raise ApiError(400, "备份中的文件过大")
                handle = archive.extractfile(member)
                files[member.name] = handle.read(MAX_CONFIG_BACKUP + 1)
                if len(files[member.name]) > MAX_CONFIG_BACKUP:
                    raise ApiError(400, "备份中的文件过大")
    except ApiError:
        raise
    except (tarfile.TarError, OSError, EOFError):
        raise ApiError(400, "不是有效的控制台备份（tar.gz）")
    if not files:
        raise ApiError(400, "备份没有任何可恢复文件")
    if "config.json" in files:
        try:
            parsed = json.loads(files["config.json"].decode("utf-8"))
            for key in ("username", "salt", "password_hash", "port"):
                if key not in parsed:
                    raise ValueError(key)
        except (ValueError, UnicodeDecodeError):
            raise ApiError(400, "备份里的 config.json 无效")
    for name in ("data/settings.json", "data/wifi_profiles.json", "data/schedules.json", "data/tokens.json"):
        if name in files:
            try:
                json.loads(files[name].decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                raise ApiError(400, "备份里的 " + name + " 不是有效 JSON")
    mapping = dict(_backup_entries())
    for arcname, raw in files.items():
        target = mapping[arcname]
        _atomic_write(target, raw, 0o600 if target in (CONFIG_PATH, TOKENS_PATH, PROFILES_PATH) else 0o644)
    LOG.warning("configuration backup restored (%d files)", len(files))
    return {"ok": True, "files": sorted(files), "restart_required": True,
            "message": "备份已恢复，共 %d 个文件；请重启控制台或开发板以完全生效。" % len(files)}


# ---- USB gadget settings and hostname ----------------------------------

def _boot_flag(name):
    return os.path.isfile("/boot/" + name)


def _set_boot_flag(name, enabled, content=None):
    path = "/boot/" + name
    if enabled:
        if content is None:
            _atomic_write(path, b"", 0o644)
        else:
            _atomic_write(path, content, 0o644)
    else:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


def _read_boot(name):
    try:
        return Path("/boot/" + name).read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def usb_state():
    info = []
    try:
        for iface in app.interfaces_info():
            if iface.get("name") in ("usb0", "usb1"):
                info.append({"name": iface["name"], "state": iface.get("state"),
                             "ipv4": iface.get("ipv4"), "mac": iface.get("mac")})
    except Exception:
        pass
    return {"ok": True, "flags": {"usb_dev": _boot_flag("usb.dev"),
                                  "rndis": _boot_flag("usb.rndis"),
                                  "ncm": _boot_flag("usb.ncm")},
            "rndis": {"prefix": _read_boot("rndis.ipv4_prefix"), "mac": _read_boot("usb.rndis.mac"),
                      "nodhcpd": _boot_flag("rndis.nodhcpd")},
            "ncm": {"prefix": _read_boot("ncm.ipv4_prefix"), "mac": _read_boot("usb.ncm.mac"),
                    "nodhcpd": _boot_flag("ncm.nodhcpd")},
            "interfaces": info,
            "effective_prefixes": {"usb0": _wifi_prefix_or_empty("rndis.ipv4_prefix"),
                                   "usb1": _wifi_prefix_or_empty("ncm.ipv4_prefix")},
            "hostname": socket.gethostname(),
            "note": "USB 网络设置保存后在下次重启生效。通过 USB 访问本控制台时，请不要在设置中把当前使用的网卡关闭。"}


def _wifi_prefix_or_empty(name):
    return _read_boot(name)


def save_usb(payload):
    with _DATA_LOCK:
        _set_boot_flag("usb.dev", bool(payload.get("usb_dev")))
        _set_boot_flag("usb.rndis", bool(payload.get("rndis")))
        _set_boot_flag("usb.ncm", bool(payload.get("ncm")))
        _set_boot_flag("rndis.nodhcpd", bool(payload.get("rndis_nodhcpd")))
        _set_boot_flag("ncm.nodhcpd", bool(payload.get("ncm_nodhcpd")))
        for prefix_key, prefix_file in (("rndis_prefix", "rndis.ipv4_prefix"),
                                         ("ncm_prefix", "ncm.ipv4_prefix")):
            if prefix_key in payload:
                value = str(payload[prefix_key] or "").strip()
                if value:
                    _validate_prefix24(value, "USB " + ("RNDIS" if "rndis" in prefix_key else "NCM") + " 前缀")
                    _atomic_write("/boot/" + prefix_file, value, 0o644)
                elif os.path.exists("/boot/" + prefix_file):
                    os.unlink("/boot/" + prefix_file)
        for mac_key, mac_file in (("rndis_mac", "usb.rndis.mac"), ("ncm_mac", "usb.ncm.mac")):
            if mac_key in payload:
                value = str(payload[mac_key] or "").strip().lower()
                if value and not re.fullmatch(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}", value):
                    raise ApiError(400, "MAC 地址格式应为 aa:bb:cc:dd:ee:ff")
                _set_boot_flag(mac_file, bool(value), value + "\n" if value else None)
    return {"ok": True, "message": "USB 设置已保存，下次重启生效" if payload.get("survive_reboot", True) else "USB 设置已保存",
            "restart_required": True, "state": usb_state()}


def save_hostname(payload):
    name = payload.get("hostname", "")
    if not isinstance(name, str):
        raise ApiError(400, "主机名无效")
    name = name.strip().lower()
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", name):
        raise ApiError(400, "主机名只能含小写字母、数字和连字符，长度 1–63，首尾不能是连字符")
    _atomic_write("/etc/hostname", name + "\n", 0o644)
    hosts = Path("/etc/hosts").read_text(errors="replace") if os.path.exists("/etc/hosts") else "127.0.0.1 localhost\n"
    lines = [line for line in hosts.splitlines() if not line.strip().startswith("127.0.1.1")]
    lines.append("127.0.1.1\t" + name)
    _atomic_write("/etc/hosts", "\n".join(lines) + "\n", 0o644)
    try:
        _run(["/bin/hostname", name], 3)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ApiError(500, "主机名已写入，但立即生效失败：" + str(exc))
    return {"ok": True, "hostname": name, "message": "主机名已改为 " + name + "（mDNS 可能需要重启 avahi 服务）"}


# ---- network diagnostics ------------------------------------------------

_HOST_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,251}[A-Za-z0-9])?$")


def _diag_host(value):
    if not isinstance(value, str) or not _HOST_RE.fullmatch(value.strip()) or ".." in value:
        raise ApiError(400, "请输入有效的域名或 IP 地址")
    return value.strip()


def network_diag(payload):
    action = payload.get("action")
    host = _diag_host(payload.get("host", ""))
    started = time.time()
    try:
        if action == "ping":
            result = _run(["/usr/bin/ping", "-c", "4", "-W", "2", host], 15)
        elif action == "dns":
            result = _run(["/usr/bin/nslookup", host], 15)
        elif action == "traceroute":
            hops = str(max(1, min(20, int(payload.get("hops", 12)))))
            result = _run(["/usr/bin/traceroute", "-n", "-q", "1", "-m", hops, "-w", "2", host], 28)
        elif action == "port":
            port = _as_int(payload.get("port"), 1, 65535, "端口")
            t0 = time.monotonic()
            try:
                sock = socket.create_connection((host, port), timeout=4)
                sock.close()
                elapsed = round((time.monotonic() - t0) * 1000, 1)
                return {"ok": True, "action": action, "host": host, "port": port,
                        "reachable": True, "ms": elapsed,
                        "output": "TCP 端口可达：%s:%d（%.1f ms）" % (host, port, elapsed),
                        "elapsed": round(time.time() - started, 2)}
            except OSError as exc:
                return {"ok": True, "action": action, "host": host, "port": port,
                        "reachable": False, "error": str(exc),
                        "output": "TCP 连接失败：%s:%d — %s" % (host, port, exc),
                        "elapsed": round(time.time() - started, 2)}
        elif action == "route":
            try:
                text = Path("/proc/net/route").read_text(errors="replace")
            except OSError as exc:
                text = str(exc)
            return {"ok": True, "action": action, "host": host, "output": text,
                    "rc": 0, "elapsed": round(time.time() - started, 2)}
        elif action == "arp":
            result = _run(["/usr/sbin/ip", "neigh", "show"], 6)
        else:
            raise ApiError(400, "不支持的网络诊断操作")
    except subprocess.TimeoutExpired:
        raise ApiError(504, "诊断命令超时")
    except OSError as exc:
        raise ApiError(500, "无法运行诊断命令：" + str(exc))
    return {"ok": True, "action": action, "host": host, "rc": result.returncode,
            "output": _output(result, 40000), "elapsed": round(time.time() - started, 2)}


def set_system_time(payload):
    epoch = _as_number(payload.get("epoch"), 1577836800, 4102444800, "时间戳")
    try:
        time.clock_settime(time.CLOCK_REALTIME, epoch)
    except (AttributeError, OSError) as exc:
        try:
            result = _run(["/bin/date", "-s", "@%d" % int(epoch)], 3)
            if result.returncode != 0:
                raise OSError(_output(result))
        except Exception:
            raise ApiError(500, "设置时间失败：" + str(exc))
    _WAKE_EVENT.set()
    return {"ok": True, "time": int(time.time()), "text": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(epoch)),
            "message": "板端时间已同步为 " + time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(epoch))}


# ---- Wi-Fi profiles, mode and static addressing ------------------------

def _wifi_mode():
    if os.path.exists("/boot/wifi.ap"):
        return "ap"
    if os.path.exists("/boot/wifi.mon"):
        return "monitor"
    if os.path.exists("/boot/wifi.sta"):
        return "station"
    return "off"


def _validate_ssid(value, empty_ok=False):
    if not isinstance(value, str) or (not value and not empty_ok):
        raise ApiError(400, "请输入 Wi‑Fi 名称（SSID）")
    if any(char in value for char in ("\r", "\n", "\x00")):
        raise ApiError(400, "SSID 不能包含换行或控制字符")
    if len(value.encode("utf-8")) > 32:
        raise ApiError(400, "SSID 不能超过 32 个字节")
    return value


def _validate_wifi_password(value, allow_empty=False):
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise ApiError(400, "密码格式无效")
    if value == "" and allow_empty:
        return value
    if not (8 <= len(value) <= 63):
        raise ApiError(400, "Wi‑Fi 密码长度需为 8–63 个字符")
    if not all(32 <= ord(char) <= 126 for char in value):
        raise ApiError(400, "Wi‑Fi 密码只能包含可见 ASCII 字符")
    return value


def _profiles():
    rows = _read_json(PROFILES_PATH, None)
    if not isinstance(rows, list):
        rows = []
        if not PROFILES_PATH.exists():
            legacy_ssid = _read_boot("wifi.ssid")
            legacy_pass = _read_boot("wifi.pass")
            if legacy_ssid:
                rows = [{"id": secrets.token_hex(4), "ssid": legacy_ssid,
                         "password": legacy_pass, "priority": 10, "enabled": True,
                         "created": int(time.time())}]
                _write_json(PROFILES_PATH, rows)
    result = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        result.append({"id": str(row.get("id") or secrets.token_hex(4)),
                       "ssid": str(row.get("ssid", "")),
                       "password": str(row.get("password", "")),
                       "priority": int(row.get("priority", 10) or 0),
                       "enabled": bool(row.get("enabled", True)),
                       "created": int(row.get("created", 0) or 0)})
    result.sort(key=lambda item: (-item["priority"], item["created"]))
    return result


def _save_profiles(rows):
    rows.sort(key=lambda item: (-item["priority"], item.get("created", 0)))
    _write_json(PROFILES_PATH, rows)


def _wpa_block(profile, priority):
    ssid = profile["ssid"]
    password = profile.get("password", "")
    if password:
        try:
            result = _run(["/usr/sbin/wpa_passphrase", ssid, password], 6)
        except (OSError, subprocess.SubprocessError) as exc:
            raise ApiError(500, "生成 Wi‑Fi 配置失败：" + str(exc))
        if result.returncode != 0:
            raise ApiError(400, "wpa_passphrase 无法生成配置：" + _output(result, 500))
        text = "\n".join(line for line in _output(result).splitlines()
                         if not line.lstrip().startswith("#")).strip()
    else:
        escaped = ssid.replace("\\", "\\\\").replace('"', '\\"')
        text = 'network={\n\tssid="%s"\n\tkey_mgmt=NONE\n}' % escaped
    if text.endswith("}"):
        text = text[:-1].rstrip() + "\n\tpriority=%d\n}" % priority
    return text


def _wpa_config(rows):
    lines = ["ctrl_interface=/var/run/wpa_supplicant", "ap_scan=1",
             "ctrl_interface_group=0", "update_config=1"]
    enabled = [row for row in rows if row.get("enabled", True) and row.get("ssid")]
    if not enabled:
        lines.extend(["", "network={", "\tkey_mgmt=NONE", "}"])
    else:
        for index, row in enumerate(enabled):
            lines.extend(["", _wpa_block(row, max(0, 100 - index))])
    return "\n".join(lines) + "\n"


def _write_station_files(rows):
    with _DATA_LOCK:
        _atomic_write("/boot/wpa_supplicant.conf", _wpa_config(rows), 0o600)
        enabled = [row for row in rows if row.get("enabled", True) and row.get("ssid")]
        if enabled:
            _atomic_write("/boot/wifi.ssid", enabled[0]["ssid"], 0o644)
            _atomic_write("/boot/wifi.pass", enabled[0].get("password", ""), 0o644)


def wifi_state():
    wifi = app.safe_call(lambda: app.wifi_info(app.interfaces_info()), {"available": False})
    rows = _profiles()
    settings = get_settings()
    return {"ok": True, "mode": _wifi_mode(), "wifi": wifi, "profiles": rows,
            "static": settings["wifi"]["static"],
            "ap": {"ssid": _read_boot("wifi.ssid"), "ip_prefix": _read_boot("wifi.ipv4_prefix")},
            "note": "Wi‑Fi 连接状态由板端持续更新；“STA 已配置”不等于已连接成功。修改 Wi‑Fi 模式或连接会短暂断开当前 Wi‑Fi。"}


def scan_wifi_v2():
    with app.ACTION_LOCK:
        networks = app.scan_wifi()
    return {"ok": True, "networks": networks}


def _wifi_restart_service():
    # Reuse the v1 action manager so the output is redacted and serialized.
    return app.service_action("wifi", "restart")


def _apply_static_ip():
    settings = get_settings()["wifi"]["static"]
    if not settings.get("enabled"):
        return
    address = settings.get("address", "")
    prefix = str(settings.get("prefix", 24))
    gateway = settings.get("gateway", "")
    dns = settings.get("dns", "")
    if not address:
        return
    try:
        _run(["/usr/sbin/ip", "addr", "flush", "dev", "wlan0"], 4)
        _run(["/usr/sbin/ip", "addr", "add", "%s/%s" % (address, prefix), "dev", "wlan0"], 4)
        if gateway:
            _run(["/usr/sbin/ip", "route", "replace", "default", "via", gateway, "dev", "wlan0"], 4)
        if dns:
            _atomic_write("/etc/resolv.conf", "".join("nameserver %s\n" % item.strip()
                                                       for item in dns.replace(";", ",").split(",")
                                                       if item.strip()), 0o644)
    except subprocess.SubprocessError as exc:
        LOG.warning("static Wi-Fi address apply failed: %s", exc)


def apply_single_wifi(ssid, password):
    """Keeps the original v1 Wi-Fi form in sync with the v2 profile store."""
    ssid = _validate_ssid(ssid)
    password = _validate_wifi_password(password)
    with _DATA_LOCK:
        rows = _profiles()
        match = next((row for row in rows if row["ssid"] == ssid), None)
        if match:
            match["password"] = password
            match["enabled"] = True
            match["priority"] = max([row.get("priority", 10) for row in rows] or [10]) + 10
        else:
            rows.append({"id": secrets.token_hex(4), "ssid": ssid, "password": password,
                         "priority": max([row.get("priority", 10) for row in rows] or [10]) + 10,
                         "enabled": True, "created": int(time.time())})
        _save_profiles(rows)
        for name in ("wifi.ap", "wifi.mon"):
            try:
                os.unlink("/boot/" + name)
            except OSError:
                pass
        _set_boot_flag("wifi.sta", True)
        _write_station_files(rows)
        if get_settings()["wifi"]["static"].get("enabled"):
            _set_boot_flag("wifi.nodhcp", True)
        else:
            _set_boot_flag("wifi.nodhcp", False)
        result = _wifi_restart_service()
    _apply_static_ip()
    message = "Wi‑Fi 配置已保存并正在连接；状态会在几秒内更新。"
    return {"ok": True, "message": message, "profiles": rows}


def save_wifi_profile(payload):
    with _DATA_LOCK:
        rows = _profiles()
        profile_id = payload.get("id")
        existing = next((row for row in rows if row["id"] == profile_id), None) if profile_id else None
        ssid = _validate_ssid(payload.get("ssid"))
        password = _validate_wifi_password(payload.get("password"), allow_empty=True)
        duplicate = next((row for row in rows if row["ssid"] == ssid and row is not existing), None)
        if duplicate is not None:
            raise ApiError(409, "已存在同名 SSID 的配置")
        priority = _as_int(payload.get("priority", existing["priority"] if existing else 10), 0, 1000, "优先级")
        enabled = bool(payload.get("enabled", existing["enabled"] if existing else True))
        if existing is None:
            existing = {"id": secrets.token_hex(4), "created": int(time.time())}
            rows.append(existing)
        existing.update({"ssid": ssid, "password": password, "priority": priority, "enabled": enabled})
        _save_profiles(rows)
        message = "Wi‑Fi 配置已保存"
        if payload.get("apply"):
            if _wifi_mode() != "station":
                raise ApiError(409, "配置已保存，但当前不是 STA 模式；请先切换到 STA 模式")
            _write_station_files(rows)
            _wifi_restart_service()
            _apply_static_ip()
            message = "Wi‑Fi 配置已保存并应用，正在连接。"
    return {"ok": True, "message": message, "profiles": rows, "state": wifi_state()}


def delete_wifi_profile(payload):
    with _DATA_LOCK:
        rows = _profiles()
        profile_id = payload.get("id")
        kept = [row for row in rows if row["id"] != profile_id]
        if len(kept) == len(rows):
            raise ApiError(404, "配置不存在")
        _save_profiles(kept)
        if _wifi_mode() == "station":
            _write_station_files(kept)
            if payload.get("apply"):
                _wifi_restart_service()
                _apply_static_ip()
            elif payload.get("refresh_single", True) and len(kept) == 1 and kept[0].get("enabled", True):
                pass
    return {"ok": True, "message": "已删除配置；当前连接需切换或重启后变更。", "profiles": kept}


def save_wifi_mode(payload):
    mode = payload.get("mode")
    if mode not in ("station", "ap", "off"):
        raise ApiError(400, "不支持的模式")
    with _DATA_LOCK:
        if mode == "station":
            _set_boot_flag("wifi.sta", True)
            for name in ("wifi.ap", "wifi.mon"):
                _set_boot_flag(name, False)
            rows = _profiles()
            _write_station_files(rows)
            static = get_settings()["wifi"]["static"]
            _set_boot_flag("wifi.nodhcp", bool(static.get("enabled")))
            result = _wifi_restart_service()
            _apply_static_ip()
            message = "已切换到 STA 模式" + ("，使用静态 IP。" if static.get("enabled") else "，等待 DHCP 分配地址。")
            return {"ok": True, "message": message, "result": result, "state": wifi_state()}
        if mode == "ap":
            ssid = _validate_ssid(payload.get("ssid", ""))
            password = _validate_wifi_password(payload.get("password", ""))
            prefix = _validate_prefix24(str(payload.get("ip_prefix", "")).strip(), "AP 网段前缀")
            _atomic_write("/boot/wifi.ssid", ssid, 0o644)
            _atomic_write("/boot/wifi.pass", password, 0o644)
            _atomic_write("/boot/wifi.ipv4_prefix", prefix, 0o644)
            for name in ("wifi.sta", "wifi.mon", "hostapd.conf", "wifi.nodhcp"):
                _set_boot_flag(name, False)
            _set_boot_flag("wifi.ap", True)
            try:
                os.unlink("/etc/udhcpd.wlan0.conf")
            except OSError:
                pass
            result = _wifi_restart_service()
            message = "已切换到 AP 模式：%s（%s.1/24）。连接后地址由板端 DHCP 分配。" % (ssid, prefix)
            return {"ok": True, "message": message, "result": result, "state": wifi_state()}
        for name in ("wifi.sta", "wifi.ap", "wifi.mon"):
            _set_boot_flag(name, False)
        result = app.service_action("wifi", "stop")
        return {"ok": True, "message": "Wi‑Fi 已关闭；配置和已保存的配置仍保留。", "result": result, "state": wifi_state()}


def save_wifi_static(payload):
    settings = get_settings()
    enabled = bool(payload.get("enabled"))
    address = str(payload.get("address", "")).strip()
    gateway = str(payload.get("gateway", "")).strip()
    dns = str(payload.get("dns", "")).strip()
    prefix = _as_int(payload.get("prefix", 24), 1, 32, "子网掩码前缀")
    if enabled:
        address = _validate_ipv4(address, "静态 IP")
        if gateway:
            gateway = _validate_ipv4(gateway, "网关")
        for item in dns.replace(";", ",").split(","):
            if item.strip():
                _validate_ipv4(item.strip(), "DNS")
    else:
        address = gateway = dns = ""
    settings["wifi"]["static"] = {"enabled": enabled, "address": address, "prefix": prefix,
                                  "gateway": gateway, "dns": dns}
    _save_settings(settings)
    with _DATA_LOCK:
        _set_boot_flag("wifi.nodhcp", enabled)
        if _wifi_mode() == "station":
            _wifi_restart_service()
            _apply_static_ip()
    return {"ok": True, "message": "静态 IP 设置已保存。" + ("正在应用并重新连接 Wi‑Fi。" if enabled else "已恢复 DHCP。"),
            "static": settings["wifi"]["static"], "state": wifi_state()}


# ---- Bluetooth, LED, audio and NPU -------------------------------------

RECORDING_PATH = Path("/tmp/rvnano-webconsole-record.wav")


def _led_state():
    base = "/sys/class/leds/led-user/"
    trigger_choices = []
    try:
        raw = Path(base + "trigger").read_text().strip()
        trigger_choices = [part.strip("[]") for part in raw.split()]
        current = re.search(r"\[([^\]]+)\]", raw)
        trigger = current.group(1) if current else ""
    except OSError:
        trigger = ""
    return {"available": os.path.isdir(base), "name": "led-user",
            "brightness": int(_read_text_safe(base + "brightness", "0") or 0),
            "max_brightness": int(_read_text_safe(base + "max_brightness", "0") or 0),
            "trigger": trigger, "triggers": trigger_choices}


def _read_text_safe(path, default=""):
    try:
        return Path(path).read_text(errors="replace").strip()
    except OSError:
        return default


def _bt_status():
    try:
        result = _run(["/usr/bin/hciconfig", "hci0"], 4)
        text = _output(result)
    except (OSError, subprocess.SubprocessError):
        text = ""
    powered = "UP RUNNING" in text or "UP RUNNING PSCAN" in text
    address = ""
    match = re.search(r"([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})", text)
    if match:
        address = match.group(1)
    devices = []
    try:
        result = _run(["/usr/bin/bluetoothctl", "devices"], 5)
        for line in _output(result).splitlines():
            match = re.match(r"Device\s+([0-9A-Fa-f:]{17})\s+(.*)", line.strip())
            if match:
                devices.append({"address": match.group(1), "name": match.group(2).strip()})
    except (OSError, subprocess.SubprocessError):
        pass
    return {"available": bool(text), "powered": powered, "address": address,
            "text": text, "devices": devices}


def hardware_state():
    audio_cards = _read_text_safe("/proc/asound/cards")
    return {"ok": True,
            "bluetooth": _bt_status(),
            "led": _led_state(),
            "audio": {"available": os.path.isdir("/dev/snd"), "cards": audio_cards,
                      "playback": os.path.exists("/usr/bin/aplay") or bool(shutil.which("aplay")),
                      "capture": os.path.exists("/usr/bin/arecord") or bool(shutil.which("arecord")),
                      "recording_ready": RECORDING_PATH.exists(),
                      "ffmpeg": bool(shutil.which("ffmpeg") or os.path.exists("/usr/bin/ffmpeg"))},
            "capabilities": {"camera": any(os.path.exists("/dev/" + name) for name in ("video0", "video1")),
                             "display": os.path.exists("/dev/fb0") or os.path.isdir("/dev/dri"),
                             "npu": os.path.exists("/dev/cvi-tpu0"),
                             "input": os.path.exists("/dev/input/event0")},
            "npu": {"device": os.path.exists("/dev/cvi-tpu0"),
                    "binary": os.path.exists("/usr/bin/nn_yolov5"),
                    "model": "/usr/bin/yolov5s_224_int8.mud",
                    "model_present": os.path.exists("/usr/bin/yolov5s_224_int8.mud"),
                    "camera_note": "当前固件未检测到摄像头或显示设备；可通过 NPU 自检验证加速器。"},
            "note": "LED、蓝牙和音频操作会直接改变开发板硬件状态。"}


def hardware_action(payload):
    action = payload.get("action")
    if action == "led":
        brightness = _as_int(payload.get("brightness", 0), 0, 255, "亮度")
        led = _led_state()
        if not led["available"]:
            raise ApiError(404, "未发现 led-user")
        trigger = payload.get("trigger")
        if trigger is not None:
            if trigger not in led["triggers"] and trigger != "none":
                raise ApiError(400, "这个 LED 不支持该触发器")
            _atomic_write("/sys/class/leds/led-user/trigger", str(trigger).strip(), 0o644) if False else Path("/sys/class/leds/led-user/trigger").write_text(str(trigger).strip() + "\n")
        if trigger is not None or payload.get("brightness") is not None:
            if trigger is None and led["trigger"] != "none":
                Path("/sys/class/leds/led-user/trigger").write_text("none\n")
            Path("/sys/class/leds/led-user/brightness").write_text(str(brightness) + "\n")
        return {"ok": True, "message": "LED 已更新", "led": _led_state()}
    if action in ("bt_up", "bt_down"):
        try:
            result = _run(["/usr/bin/hciconfig", "hci0", "up" if action == "bt_up" else "down"], 5)
        except (OSError, subprocess.SubprocessError) as exc:
            raise ApiError(500, "蓝牙操作失败：" + str(exc))
        if result.returncode != 0:
            raise ApiError(500, "蓝牙操作失败：" + _output(result, 300))
        time.sleep(0.2)
        return {"ok": True, "message": "蓝牙已" + ("开启" if action == "bt_up" else "关闭"), "bluetooth": _bt_status()}
    if action == "bt_scan":
        bt = _bt_status()
        if not bt["available"]:
            raise ApiError(404, "未发现蓝牙控制器")
        if not bt["powered"]:
            raise ApiError(409, "蓝牙尚未开启，请先打开蓝牙")
        try:
            result = _run(["/usr/bin/bluetoothctl", "--timeout", "7", "scan", "on"], 12)
        except (OSError, subprocess.SubprocessError) as exc:
            raise ApiError(500, "蓝牙扫描失败：" + str(exc))
        time.sleep(0.2)
        return {"ok": True, "message": "蓝牙扫描完成", "output": _output(result, 4000), "bluetooth": _bt_status()}
    if action == "bt_connect":
        address = str(payload.get("address", "")).strip()
        if not re.fullmatch(r"[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}", address):
            raise ApiError(400, "蓝牙地址格式无效")
        try:
            result = _run(["/usr/bin/bluetoothctl", "--timeout", "10", "connect", address], 14)
        except (OSError, subprocess.SubprocessError) as exc:
            raise ApiError(500, "蓝牙连接失败：" + str(exc))
        if result.returncode != 0:
            raise ApiError(500, "蓝牙连接失败：" + _output(result, 500))
        return {"ok": True, "message": "已尝试连接 " + address, "output": _output(result, 2000), "bluetooth": _bt_status()}
    if action == "tone":
        import math
        import struct
        import wave
        tone_path = "/tmp/rvnano-webconsole-tone.wav"
        rate = 44100
        with wave.open(tone_path, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(rate)
            frames = bytearray()
            for index in range(int(rate * 0.8)):
                envelope = min(1.0, index / 3000.0, (rate * 0.8 - index) / 3000.0)
                sample = int(11000 * envelope * math.sin(2 * math.pi * 440 * index / rate))
                frames.extend(struct.pack("<h", sample))
            wav.writeframes(bytes(frames))
        aplay = shutil.which("aplay") or "/usr/bin/aplay"
        last = ""
        for device in ("default", "plughw:1,0", "hw:1,0"):
            try:
                result = _run([aplay, "-q", "-D", device, tone_path], 8)
                last = _output(result, 800)
                if result.returncode == 0:
                    return {"ok": True, "message": "已播放 440 Hz 测试音（" + device + "）"}
            except subprocess.TimeoutExpired:
                last = "播放超时"
            except OSError as exc:
                last = str(exc)
        raise ApiError(500, "音频播放失败：" + (last or "没有可用设备"))
    if action == "record":
        seconds = _as_int(payload.get("seconds", 2), 1, 8, "录音时长")
        arecord = shutil.which("arecord") or "/usr/bin/arecord"
        try:
            result = _run([arecord, "-q", "-D", "plughw:0,0", "-f", "S16_LE", "-r", "16000",
                           "-c", "1", "-d", str(seconds), "-t", "wav", str(RECORDING_PATH)], seconds + 8)
        except (OSError, subprocess.SubprocessError) as exc:
            raise ApiError(500, "录音失败：" + str(exc))
        if result.returncode != 0 or not RECORDING_PATH.exists():
            raise ApiError(500, "录音失败：" + _output(result, 500))
        return {"ok": True, "message": "已录音 %d 秒" % seconds, "size": RECORDING_PATH.stat().st_size,
                "url": "/api/v2/hardware/record.wav?ts=%d" % int(time.time())}
    if action == "npu":
        ffmpeg = shutil.which("ffmpeg") or "/usr/bin/ffmpeg"
        binary = "/usr/bin/nn_yolov5"
        model = "/usr/bin/yolov5s_224_int8.mud"
        image = "/tmp/rvnano-webconsole-npu.jpg"
        if not (os.path.exists(binary) and os.path.exists(model)):
            raise ApiError(404, "未找到 NPU 示例程序或模型")
        try:
            generated = _run([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
                              "-i", "testsrc2=size=640x480:rate=1", "-frames:v", "1", "-q:v", "2", image], 20)
        except (OSError, subprocess.SubprocessError) as exc:
            raise ApiError(500, "生成测试图片失败：" + str(exc))
        if generated.returncode != 0 or not os.path.exists(image):
            raise ApiError(500, "生成测试图片失败：" + _output(generated, 500))
        t0 = time.monotonic()
        try:
            result = _run([binary, model, image], 45)
        except subprocess.TimeoutExpired:
            raise ApiError(504, "NPU 推理超时")
        except OSError as exc:
            raise ApiError(500, "无法运行 NPU 示例：" + str(exc))
        return {"ok": True, "message": "NPU 推理完成", "rc": result.returncode,
                "output": _output(result, 8000), "elapsed": round(time.monotonic() - t0, 2),
                "note": "供应商 nn_yolov5 只做推理演示；当前无摄像头输入，使用合成测试图。"}
    raise ApiError(400, "不支持的硬件操作")


# ---- scheduled tasks ----------------------------------------------------

SCHEDULE_ACTIONS = ("service_restart", "sync_time", "reboot", "script")
_SCHED_LOCK = threading.Lock()
_SCHED_RUNNING = set()


def _read_schedules():
    raw = _read_json(SCHEDULES_PATH, [])
    return raw if isinstance(raw, list) else []


def _next_daily(clock, now):
    try:
        hour, minute = [int(part) for part in clock.split(":")]
    except (ValueError, AttributeError):
        hour, minute = 0, 0
    local = time.localtime(now)
    candidate = time.mktime((local.tm_year, local.tm_mon, local.tm_mday, hour, minute, 0, 0, 0, -1))
    if candidate <= now:
        candidate += 86400
    return int(candidate)


def _schedule_next(row, now=None):
    now = int(now if now is not None else time.time())
    if not row.get("enabled", True):
        return None
    if row.get("kind") == "daily":
        return _next_daily(row.get("time", "00:00"), now)
    return now + max(1, int(row.get("interval_minutes", 60))) * 60


def _schedule_scripts():
    try:
        return sorted(name for name in os.listdir(SCRIPTS_DIR) if name.endswith(".sh"))
    except OSError:
        return []


def schedule_list():
    rows = _read_schedules()
    now = int(time.time())
    for row in rows:
        if row.get("enabled") and not row.get("next_run"):
            row["next_run"] = _schedule_next(row, now)
    return {"ok": True, "schedules": rows, "server_time": now, "scripts": _schedule_scripts(),
            "actions": [{"id": "service_restart", "label": "重启指定服务"},
                        {"id": "sync_time", "label": "NTP 校时（ntpd -q）"},
                        {"id": "reboot", "label": "重启开发板"},
                        {"id": "script", "label": "运行本地脚本"}],
            "note": "计划时间使用开发板本地时间；如时间不正确，请先在下方同步浏览器时间。脚本位于 /opt/rvnano-webconsole/scripts。"}


def save_schedule(payload):
    with _SCHED_LOCK:
        rows = _read_schedules()
        existing = next((row for row in rows if row.get("id") == payload.get("id")), None) if payload.get("id") else None
        name = str(payload.get("name") or (existing.get("name") if existing else "") or "未命名任务").strip()[:60]
        kind = payload.get("kind", existing.get("kind") if existing else "interval")
        if kind not in ("interval", "daily"):
            raise ApiError(400, "计划类型只能是 interval 或 daily")
        action = payload.get("action", existing.get("action") if existing else "service_restart")
        if action not in SCHEDULE_ACTIONS:
            raise ApiError(400, "不支持的计划操作")
        target = ""
        if action == "service_restart":
            target = str(payload.get("target", existing.get("target", "") if existing else ""))
            if target not in app.SERVICE_BY_ID:
                raise ApiError(400, "请选择有效服务")
        elif action == "script":
            target = str(payload.get("target", ""))
            if target not in _schedule_scripts():
                raise ApiError(400, "脚本不存在（需放在 scripts 目录并以 .sh 结尾）")
        interval_minutes = _as_int(payload.get("interval_minutes", existing.get("interval_minutes", 60) if existing else 60), 1, 10080, "间隔分钟")
        clock = str(payload.get("time", existing.get("time", "03:00") if existing else "03:00"))
        if not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", clock):
            raise ApiError(400, "时间格式应为 HH:MM")
        enabled = bool(payload.get("enabled", True))
        row = existing or {"id": secrets.token_hex(5), "created": int(time.time()), "last_run": None, "last_status": ""}
        row.update({"name": name, "kind": kind, "action": action, "target": target,
                    "interval_minutes": interval_minutes, "time": clock, "enabled": enabled})
        row["next_run"] = _schedule_next(row, int(time.time()))
        if existing is None:
            rows.append(row)
        _write_json(SCHEDULES_PATH, rows)
    _WAKE_EVENT.set()
    return {"ok": True, "message": "计划任务已保存", "schedule": row, "schedules": rows}


def delete_schedule(payload):
    with _SCHED_LOCK:
        rows = _read_schedules()
        new_rows = [row for row in rows if row.get("id") != payload.get("id")]
        if len(new_rows) == len(rows):
            raise ApiError(404, "计划任务不存在")
        _write_json(SCHEDULES_PATH, new_rows)
    _WAKE_EVENT.set()
    return {"ok": True, "message": "计划任务已删除", "schedules": new_rows}


def _run_schedule_action(row):
    action = row.get("action")
    if action == "service_restart":
        return app.service_action(row.get("target"), "restart").get("message", "已重启服务")
    if action == "sync_time":
        result = _run(["/usr/sbin/ntpd", "-n", "-q", "-p", "pool.ntp.org"], 20)
        if result.returncode != 0:
            raise RuntimeError(_output(result, 300) or "ntpd 返回失败")
        return "NTP 校时完成"
    if action == "reboot":
        app.schedule_power("reboot")
        return "已请求重启开发板"
    if action == "script":
        name = row.get("target", "")
        if name not in _schedule_scripts():
            raise RuntimeError("脚本不存在")
        result = _run(["/bin/sh", str(SCRIPTS_DIR / name)], 40)
        if result.returncode != 0:
            raise RuntimeError("退出码 %d：%s" % (result.returncode, _output(result, 300)))
        return _output(result, 500).strip() or "脚本执行成功"
    raise RuntimeError("不支持的操作")


def run_schedule(payload):
    row = next((item for item in _read_schedules() if item.get("id") == payload.get("id")), None)
    if row is None:
        raise ApiError(404, "计划任务不存在")
    if row["id"] in _SCHED_RUNNING:
        raise ApiError(409, "任务正在运行")
    _SCHED_RUNNING.add(row["id"])
    started = time.time()
    try:
        message = _run_schedule_action(row)
        status = "成功：" + str(message)[:300]
    except Exception as exc:
        status = "失败：" + str(exc)[:300]
    finally:
        _SCHED_RUNNING.discard(row["id"])
    with _SCHED_LOCK:
        rows = _read_schedules()
        for item in rows:
            if item.get("id") == row["id"]:
                item["last_run"] = int(started)
                item["last_status"] = status
                _write_json(SCHEDULES_PATH, rows)
                break
    return {"ok": status.startswith("成功"), "message": status, "last_run": int(started), "last_status": status}


def _scheduler_loop():
    while not _STOP_EVENT.is_set():
        try:
            now = int(time.time())
            for row in _read_schedules():
                if not row.get("enabled") or row.get("id") in _SCHED_RUNNING:
                    continue
                due = row.get("next_run")
                if due is None:
                    with _SCHED_LOCK:
                        rows = _read_schedules()
                        for item in rows:
                            if item.get("id") == row.get("id") and not item.get("next_run"):
                                item["next_run"] = _schedule_next(item, now)
                        _write_json(SCHEDULES_PATH, rows)
                    continue
                if int(due) > now:
                    continue
                _SCHED_RUNNING.add(row["id"])
                started = now
                try:
                    message = _run_schedule_action(row)
                    status = "成功：" + str(message)[:300]
                except Exception as exc:
                    status = "失败：" + str(exc)[:300]
                    LOG.warning("scheduled task %s failed: %s", row.get("name"), exc)
                finally:
                    _SCHED_RUNNING.discard(row["id"])
                with _SCHED_LOCK:
                    rows = _read_schedules()
                    for item in rows:
                        if item.get("id") == row["id"]:
                            item["last_run"] = started
                            item["last_status"] = status
                            item["next_run"] = _schedule_next(item, int(time.time()))
                    _write_json(SCHEDULES_PATH, rows)
                break
        except Exception:
            LOG.exception("scheduler loop failed")
        _WAKE_EVENT.wait(10)
        _WAKE_EVENT.clear()


# ---- accounts, API tokens and browser sessions --------------------------

def change_password(handler, payload):
    current = payload.get("current_password")
    new = payload.get("new_password")
    if not isinstance(current, str) or not isinstance(new, str):
        raise ApiError(400, "请填写当前密码和新密码")
    if not handler._verify_password(current):
        raise ApiError(403, "当前密码不正确")
    if not (8 <= len(new) <= 128):
        raise ApiError(400, "新密码长度需为 8–128 个字符")
    if new == current:
        raise ApiError(400, "新密码不能与当前密码相同")
    salt = os.urandom(16)
    iterations = int(app.PASSWORD_ITERATIONS)
    digest = hashlib.pbkdf2_hmac("sha256", new.encode("utf-8"), salt, iterations, dklen=32)
    config = dict(app.CONFIG)
    config.update({"salt": salt.hex(), "password_hash": digest.hex(), "iterations": iterations})
    with _DATA_LOCK:
        _write_json(app.CONFIG_PATH, config, 0o600)
        app.CONFIG = config
        app.PASSWORD_SALT = salt
        app.PASSWORD_HASH = digest
        keep = handler._cookie_token()
        with app.SESSIONS_LOCK:
            for token in list(app.SESSIONS):
                if token != keep:
                    app.SESSIONS.pop(token, None)
                    app.SESSIONS_META.pop(token, None)
    LOG.info("console password changed by %s", handler.client_address[0])
    return {"ok": True, "message": "密码已修改；其他登录会话已退出。请使用新密码重新登录已退出的设备。"}


def _public_token(row):
    last_used = int(row.get("last_used") or 0)
    return {"id": row.get("id", ""), "name": row.get("name", ""), "scopes": row.get("scopes", []),
            "created": int(row.get("created") or 0), "last_used": last_used,
            "last_used_text": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(last_used)) if last_used else "从未使用"}


def list_tokens():
    return {"ok": True, "tokens": [_public_token(row) for row in _load_tokens()],
            "scopes": [{"id": "read", "label": "只读"}, {"id": "control", "label": "完全控制"}]}


def create_token(payload):
    name = str(payload.get("name") or "").strip()[:40] or "API Token"
    raw_scopes = payload.get("scopes") or ["read"]
    if not isinstance(raw_scopes, list):
        raise ApiError(400, "权限范围格式错误")
    scopes = [item for item in ("read", "control") if item in raw_scopes]
    if not scopes:
        raise ApiError(400, "请至少选择一种权限")
    token = "rvn_" + secrets.token_urlsafe(28)
    now = int(time.time())
    row = {"id": secrets.token_hex(5), "name": name, "hash": _token_hash(token), "scopes": scopes,
           "created": now, "last_used": None}
    with _DATA_LOCK:
        rows = _load_tokens()
        rows.append(row)
        _save_tokens(rows)
    LOG.info("API token created: %s", name)
    return {"ok": True, "message": "API Token 已创建，明文只显示这一次，请立即复制保存。",
            "token": token, "row": _public_token(row)}


def revoke_token(payload):
    token_id = str(payload.get("id") or "")
    with _DATA_LOCK:
        rows = _load_tokens()
        kept = [row for row in rows if row.get("id") != token_id]
        if len(kept) == len(rows):
            raise ApiError(404, "找不到这个 API Token")
        _save_tokens(kept)
    return {"ok": True, "message": "API Token 已吊销", "tokens": [_public_token(row) for row in kept]}


def sessions_payload(handler):
    cookie = handler._cookie_token()
    return {"ok": True, "sessions": _session_rows(handler, cookie),
            "current_session_id": _session_id(cookie) if cookie else ""}


def revoke_sessions(handler, payload):
    target = str(payload.get("id") or "")
    if not target:
        raise ApiError(400, "缺少会话 ID")
    count = _revoke_sessions(handler, target)
    message = "已退出 %d 个其他会话" % count if count else "没有可退出的其他会话"
    return {"ok": True, "message": message, "revoked": count}


# ---- console snapshots and firmware staging -----------------------------

FIRMWARE_DIR = STAGING_DIR / "firmware"
FIRMWARE_MAX = 512 * 1024 * 1024
_SNAPSHOT_RE = re.compile(r"^console-\d{8}-\d{6}-[0-9a-f]{4}\.tar\.gz$")


def _snapshot_path(name):
    if not isinstance(name, str) or not _SNAPSHOT_RE.fullmatch(name):
        raise ApiError(400, "快照名称无效")
    path = SNAPSHOT_DIR / name
    if not path.is_file():
        raise ApiError(404, "快照不存在")
    return path


def _snapshot_info(path):
    try:
        stat = path.stat()
    except OSError:
        stat = None
    return {"name": path.name, "size": stat.st_size if stat else 0,
            "mtime": int(stat.st_mtime) if stat else 0,
            "mtime_text": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(stat.st_mtime)) if stat else ""}


def snapshot_list():
    _ensure_dirs()
    rows = [_snapshot_info(path) for path in SNAPSHOT_DIR.glob("console-*.tar.gz") if path.is_file()]
    rows.sort(key=lambda row: row["mtime"], reverse=True)
    return {"ok": True, "snapshots": rows,
            "note": "快照保存控制台程序与静态页面，可用于更新失败后的回滚；不包含密码和 Wi‑Fi 配置。"}


def snapshot_create(payload):
    _ensure_dirs()
    files = [path for path in (BASE_DIR / "server.py", BASE_DIR / "v2api.py") if path.is_file()]
    if STATIC_DIR.is_dir():
        files.extend(path for path in sorted(STATIC_DIR.iterdir())
                     if path.is_file() and path.suffix in (".html", ".css", ".js", ".svg", ".png"))
    if len(files) < 2:
        raise ApiError(500, "控制台程序文件不完整，无法创建快照")
    name = "console-" + time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(2) + ".tar.gz"
    target = SNAPSHOT_DIR / name
    try:
        with tarfile.open(target, "w:gz") as archive:
            for path in files:
                archive.add(str(path), arcname=path.relative_to(BASE_DIR).as_posix())
    except (OSError, tarfile.TarError) as exc:
        try:
            if target.exists():
                target.unlink()
        except OSError:
            pass
        raise ApiError(500, "创建快照失败：" + str(exc))
    return {"ok": True, "message": "控制台程序快照已创建", "snapshot": _snapshot_info(target),
            "snapshots": snapshot_list()["snapshots"]}


def _snapshot_member_ok(name):
    if name in ("server.py", "v2api.py"):
        return True
    if name.startswith("static/") and name.count("/") == 1 and ".." not in name and "\\" not in name:
        return name.endswith((".html", ".css", ".js", ".svg", ".png"))
    return False


def snapshot_restore(payload):
    path = _snapshot_path(str(payload.get("name") or ""))
    files = {}
    total = 0
    try:
        with tarfile.open(path, "r:gz") as archive:
            members = archive.getmembers()
            if len(members) > 80:
                raise ApiError(400, "快照内文件数量异常")
            for member in members:
                if not member.isfile():
                    continue
                if not _snapshot_member_ok(member.name):
                    raise ApiError(400, "快照包含不支持的文件：" + member.name[:120])
                if member.size > 2 * 1024 * 1024:
                    raise ApiError(400, "快照中有文件过大")
                handle = archive.extractfile(member)
                if handle is None:
                    continue
                data = handle.read(2 * 1024 * 1024 + 1)
                total += len(data)
                if total > 10 * 1024 * 1024:
                    raise ApiError(400, "快照解压后体积过大")
                files[member.name] = data
    except ApiError:
        raise
    except (tarfile.TarError, OSError, EOFError) as exc:
        raise ApiError(400, "无法读取快照：" + str(exc))
    if "server.py" not in files or "v2api.py" not in files:
        raise ApiError(400, "快照不完整，缺少控制台程序文件")
    for name, data in files.items():
        _atomic_write(BASE_DIR / name, data, 0o644)
    LOG.warning("console snapshot restored: %s", path.name)
    return {"ok": True, "message": "控制台程序已从快照恢复；请点击“重启控制台”或重启开发板使其生效。",
            "restart_required": True, "snapshot": path.name, "files": sorted(files)}


def snapshot_delete(payload):
    path = _snapshot_path(str(payload.get("name") or ""))
    try:
        path.unlink()
    except OSError as exc:
        raise ApiError(500, "删除快照失败：" + str(exc))
    return {"ok": True, "message": "快照已删除", "snapshots": snapshot_list()["snapshots"]}


def restart_console(payload):
    script = "/etc/init.d/S90webconsole"
    if not os.path.exists(script):
        raise ApiError(404, "找不到控制台启动脚本")
    try:
        subprocess.Popen(["/bin/sh", "-c", "sleep 1; /bin/sh /etc/init.d/S90webconsole restart"],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True)
    except OSError as exc:
        raise ApiError(500, "无法重启控制台：" + str(exc))
    return {"ok": True, "message": "Web 控制台将在约 1 秒后重启，请等待数秒后刷新页面。"}


def _firmware_dir():
    FIRMWARE_DIR.mkdir(parents=True, exist_ok=True)
    return FIRMWARE_DIR


def _sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _firmware_info(path):
    try:
        stat = path.stat()
    except OSError:
        return None
    sign = path.parent / (".sha256-" + path.name)
    sha256 = ""
    try:
        sha256 = sign.read_text(encoding="ascii").strip()
    except OSError:
        pass
    return {"name": path.name, "size": stat.st_size, "mtime": int(stat.st_mtime),
            "mtime_text": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(stat.st_mtime)),
            "sha256": sha256}


def firmware_list():
    directory = _firmware_dir()
    rows = []
    for path in sorted(directory.iterdir()):
        if path.is_file() and not path.name.startswith(".") and not path.name.endswith(".sha256"):
            info = _firmware_info(path)
            if info:
                rows.append(info)
    rows.sort(key=lambda row: row["mtime"], reverse=True)
    return {"ok": True, "files": rows, "max_bytes": FIRMWARE_MAX,
            "note": "固件/镜像仅做上传暂存与 SHA-256 校验，不会自动写入正在运行此系统的 SD 卡。"
                    "请在关机后取出 SD 卡，用 Balena Etcher/Rufus 等工具刷写校验通过的镜像。"}


def firmware_delete(payload):
    name = payload.get("name")
    if not isinstance(name, str) or not name or "/" in name or "\\" in name or name.startswith(".") or ".." in name:
        raise ApiError(400, "文件名无效")
    path = _firmware_dir() / name
    if not path.is_file():
        raise ApiError(404, "固件文件不存在")
    path.unlink()
    try:
        (path.parent / (".sha256-" + name)).unlink()
    except OSError:
        pass
    return {"ok": True, "message": "已删除暂存文件：" + name, "files": firmware_list()["files"]}


# ---- MQTT / Home Assistant ----------------------------------------------

_MQTT_WAKE_EVENT = threading.Event()


def _mqtt_clean_prefix(value, label, default):
    if value is None or str(value).strip() == "":
        value = default
    value = str(value).strip().strip("/")
    if not value or len(value) > 80 or any(ch in value for ch in "+# \t\r\n"):
        raise ApiError(400, label + "不能为空，且不能包含通配符或空格")
    return value


def _mqtt_public_settings(raw):
    result = dict(raw)
    result["password_set"] = bool(result.get("password"))
    result["password"] = ""
    return result


def mqtt_state():
    settings = get_settings()["mqtt"]
    prefix = settings.get("prefix", "rvnano").strip("/") or "rvnano"
    return {"ok": True, "settings": _mqtt_public_settings(settings),
            "status": dict(_MQTT_STATUS),
            "topics": {"state": prefix + "/state", "availability": prefix + "/availability"}}


def save_mqtt(payload):
    settings = get_settings()
    current = settings["mqtt"]
    host = str(payload.get("host", current.get("host", "")) or "").strip()
    if host and (len(host) > 253 or not re.fullmatch(r"[A-Za-z0-9._:-]+", host)):
        raise ApiError(400, "MQTT 服务器地址格式不正确")
    port = _as_int(payload.get("port", current.get("port", 1883)), 1, 65535, "MQTT 端口")
    interval = _as_int(payload.get("interval", current.get("interval", 15)), 5, 3600, "上报间隔（秒）")
    prefix = _mqtt_clean_prefix(payload.get("prefix", current.get("prefix", "rvnano")), "主题前缀", "rvnano")
    discovery_prefix = _mqtt_clean_prefix(payload.get("discovery_prefix", current.get("discovery_prefix", "homeassistant")),
                                          "Home Assistant 发现前缀", "homeassistant")
    enabled = bool(payload.get("enabled", current.get("enabled", False)))
    discovery = bool(payload.get("discovery", current.get("discovery", True)))
    if enabled and not host:
        raise ApiError(400, "启用 MQTT 前请填写服务器地址")
    username = str(payload.get("username", current.get("username", "")) or "").strip()[:100]
    password = current.get("password", "")
    if payload.get("clear_password"):
        password = ""
    elif payload.get("password"):
        password = str(payload["password"])[:256]
    new = {"enabled": enabled, "host": host, "port": port, "username": username,
           "password": password, "prefix": prefix, "discovery": discovery,
           "discovery_prefix": discovery_prefix, "interval": interval}
    settings["mqtt"] = new
    _save_settings(settings)
    _MQTT_WAKE_EVENT.set()
    result = mqtt_state()
    result["message"] = "MQTT 设置已保存" + ("，正在连接并上报。" if enabled else "。")
    return result


def _mqtt_encode_len(length):
    encoded = bytearray()
    while True:
        digit = length % 128
        length //= 128
        if length > 0:
            digit |= 0x80
        encoded.append(digit)
        if length == 0:
            break
    return bytes(encoded)


def _mqtt_string(value):
    import struct
    raw = str(value).encode("utf-8")
    return struct.pack("!H", len(raw)) + raw


def _mqtt_connect(cfg):
    import struct
    host = cfg.get("host", "")
    if not host:
        raise RuntimeError("未配置服务器地址")
    sock = socket.create_connection((host, int(cfg.get("port", 1883))), timeout=5)
    try:
        sock.settimeout(5)
        flags = 0x02  # clean session
        username = cfg.get("username", "")
        password = cfg.get("password", "")
        if username:
            flags |= 0x80
        if username and password:
            flags |= 0x40
        client_id = "rvnano-" + secrets.token_hex(4)
        body = _mqtt_string("MQTT") + bytes([4, flags]) + struct.pack("!H", 60) + _mqtt_string(client_id)
        if username:
            body += _mqtt_string(username)
        if username and password:
            body += _mqtt_string(password)
        sock.sendall(bytes([0x10]) + _mqtt_encode_len(len(body)) + body)
        reply = b""
        while len(reply) < 4:
            part = sock.recv(4 - len(reply))
            if not part:
                break
            reply += part
        if len(reply) < 4 or (reply[0] & 0xF0) != 0x20:
            raise RuntimeError("服务器未返回有效的 CONNACK")
        if reply[3] != 0:
            reasons = {1: "协议版本不支持", 2: "客户端标识被拒绝", 3: "服务不可用",
                       4: "用户名或密码错误", 5: "未授权"}
            raise RuntimeError("连接被拒绝：" + reasons.get(reply[3], "返回码 %d" % reply[3]))
        return sock
    except Exception:
        sock.close()
        raise


def _mqtt_publish(sock, topic, payload, retain=False):
    import struct
    topic_raw = topic.encode("utf-8")
    if not topic_raw or len(topic_raw) > 65000:
        raise RuntimeError("MQTT 主题无效")
    body = struct.pack("!H", len(topic_raw)) + topic_raw + payload
    fixed = 0x31 if retain else 0x30
    sock.sendall(bytes([fixed]) + _mqtt_encode_len(len(body)) + body)


def _mqtt_discovery_messages(cfg):
    prefix = cfg["prefix"].strip("/")
    disc = cfg["discovery_prefix"].strip("/")
    node = re.sub(r"[^A-Za-z0-9_-]", "_", prefix) or "rvnano"
    state_topic = prefix + "/state"
    availability = prefix + "/availability"
    device = {"identifiers": [node], "name": "LicheeRV Nano", "model": "SG2002",
              "manufacturer": "Sipeed", "sw_version": app.APP_VERSION}
    expire_after = max(60, int(cfg.get("interval", 15)) * 3)
    sensors = (("cpu", "CPU 使用率", "cpu", "%"), ("memory", "内存使用率", "mem", "%"),
               ("temperature", "SoC 温度", "temp", "°C"), ("load", "1 分钟负载", "load", ""),
               ("disk", "根文件系统使用率", "disk", "%"), ("uptime", "运行时间", "uptime", "s"),
               ("rx_rate", "网络接收速率", "rx", "B/s"), ("tx_rate", "网络发送速率", "tx", "B/s"))
    messages = []
    for key, name, field, unit in sensors:
        data = {"name": name, "unique_id": node + "_" + key, "state_topic": state_topic,
                "value_template": "{{ value_json." + field + " }}",
                "availability_topic": availability, "payload_available": "online",
                "payload_not_available": "offline", "expire_after": expire_after,
                "state_class": "measurement", "device": device}
        if unit:
            data["unit_of_measurement"] = unit
        if key == "temperature":
            data["device_class"] = "temperature"
        topic = disc + "/sensor/" + node + "_" + key + "/config"
        messages.append((topic, data, True))
    return messages


def _mqtt_publish_cycle(cfg):
    status = app.collect_status()
    with _DATA_LOCK:
        last = dict(_HISTORY[-1]) if _HISTORY else {}
    cpu = status["cpu"].get("percent")
    if cpu is None:
        cpu = last.get("cpu")
    disks = status.get("disks") or []
    disk = disks[0].get("percent") if disks else last.get("disk")
    state = {"time": int(time.time()), "hostname": status["system"]["hostname"],
             "uptime": round(float(status.get("uptime", 0)), 1), "cpu": cpu,
             "mem": status["memory"].get("percent"), "temp": status.get("temperature_c"),
             "load": (status.get("load") or [0])[0], "disk": disk,
             "rx": last.get("rx", 0), "tx": last.get("tx", 0)}
    prefix = cfg["prefix"].strip("/")
    sock = _mqtt_connect(cfg)
    try:
        if cfg.get("discovery", True):
            for topic, data, retain in _mqtt_discovery_messages(cfg):
                _mqtt_publish(sock, topic, json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), retain)
        _mqtt_publish(sock, prefix + "/state", json.dumps(state, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), True)
        _mqtt_publish(sock, prefix + "/availability", b"online", True)
        sock.sendall(b"\xe0\x00")
    finally:
        sock.close()
    return state


def mqtt_test():
    cfg = get_settings()["mqtt"]
    if not cfg.get("host"):
        raise ApiError(400, "请先填写并保存 MQTT 服务器地址")
    try:
        _mqtt_publish_cycle(cfg)
    except Exception as exc:
        _MQTT_STATUS.update({"connected": False, "last_error": str(exc)[:300],
                             "last_publish_error": str(exc)[:300]})
        raise ApiError(502, "MQTT 测试失败：" + str(exc)[:300])
    now = int(time.time())
    _MQTT_STATUS.update({"connected": True, "last_error": "", "last_connect": now,
                         "last_publish": now, "last_publish_error": ""})
    return {"ok": True, "message": "MQTT 连接成功，状态与 Home Assistant 发现消息已发布。", "status": dict(_MQTT_STATUS)}


def _mqtt_loop():
    while not _STOP_EVENT.is_set():
        cfg = get_settings()["mqtt"]
        interval = max(3, min(3600, int(cfg.get("interval", 15) or 15)))
        if cfg.get("enabled") and cfg.get("host"):
            try:
                _mqtt_publish_cycle(cfg)
            except Exception as exc:
                _MQTT_STATUS.update({"connected": False, "last_error": str(exc)[:300],
                                     "last_publish_error": str(exc)[:300]})
                LOG.warning("MQTT publish failed: %s", exc)
            else:
                now = int(time.time())
                _MQTT_STATUS.update({"connected": True, "last_error": "", "last_connect": now,
                                     "last_publish": now, "last_publish_error": ""})
            _MQTT_WAKE_EVENT.wait(interval)
        else:
            if _MQTT_STATUS.get("connected") or _MQTT_STATUS.get("last_error"):
                _MQTT_STATUS.update({"connected": False, "last_error": ""})
            _MQTT_WAKE_EVENT.wait(3)
        _MQTT_WAKE_EVENT.clear()


# ---- HTTP dispatch -------------------------------------------------------

def settings_state(handler):
    settings = get_settings()
    mqtt = _mqtt_public_settings(settings["mqtt"])
    sessions = sessions_payload(handler)
    return {"ok": True, "alerts": settings["alerts"], "wifi_static": settings["wifi"]["static"],
            "mqtt": mqtt, "mqtt_status": dict(_MQTT_STATUS), "tokens": list_tokens()["tokens"],
            "sessions": sessions["sessions"], "current_session_id": sessions["current_session_id"],
            "version": app.APP_VERSION}


def _send_bytes(handler, data, content_type, filename=None, inline=False):
    handler.send_response(200)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(data)))
    handler.send_header("Cache-Control", "no-store")
    if filename:
        disposition = "inline" if inline else "attachment"
        handler.send_header("Content-Disposition", disposition + "; filename*=UTF-8''" + quote(filename))
    handler._security_headers()
    handler.end_headers()
    handler.wfile.write(data)


def _send_file_stream(handler, path, filename):
    try:
        size = os.path.getsize(path)
        handle = open(path, "rb")
    except OSError as exc:
        raise ApiError(500, "无法读取文件：" + str(exc))
    try:
        handler.send_response(200)
        handler.send_header("Content-Type", "application/octet-stream")
        handler.send_header("Content-Length", str(size))
        handler.send_header("Cache-Control", "no-store")
        handler.send_header("Content-Disposition", "attachment; filename*=UTF-8''" + quote(filename))
        handler._security_headers()
        handler.end_headers()
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            handler.wfile.write(chunk)
    except (BrokenPipeError, ConnectionResetError):
        pass
    finally:
        handle.close()


def _read_raw_body(handler, max_bytes):
    try:
        length = int(handler.headers.get("Content-Length", "-1"))
    except ValueError:
        length = -1
    if length < 0 or length > max_bytes:
        raise ApiError(413, "请求体为空或超过大小限制")
    data = handler.rfile.read(length)
    if len(data) != length:
        raise ApiError(400, "请求体读取不完整")
    return data


def dispatch(handler, method, path):
    if method == "GET":
        _auth(handler, write=False)
        qs = parse_qs(urlsplit(handler.path).query, keep_blank_values=True)

        def q(name, default=""):
            return qs.get(name, [default])[0]

        if path == "/api/v2/status":
            data = app.collect_status()
            data["username"] = app.USERNAME
            handler._send_json(data)
            return
        if path == "/api/v2/monitor":
            try:
                minutes = int(q("minutes", "60"))
            except ValueError:
                raise ApiError(400, "minutes 必须是数字")
            handler._send_json(monitor_payload(minutes))
            return
        if path == "/api/v2/logs":
            try:
                lines = int(q("lines", "200"))
            except ValueError:
                raise ApiError(400, "lines 必须是数字")
            handler._send_json(get_logs(q("name", "messages"), lines))
            return
        if path == "/api/v2/processes":
            handler._send_json(list_processes())
            return
        if path == "/api/v2/files":
            handler._send_json(file_list(q("path", "/boot")))
            return
        if path == "/api/v2/files/read":
            handler._send_json(file_read(q("path", "")))
            return
        if path == "/api/v2/files/download":
            real, name = file_download(q("path", ""))
            _send_file_stream(handler, real, name)
            return
        if path == "/api/v2/backup":
            data = build_backup()
            _send_bytes(handler, data, "application/gzip",
                        "rvnano-console-backup-" + time.strftime("%Y%m%d-%H%M%S") + ".tar.gz")
            return
        if path == "/api/v2/usb":
            handler._send_json(usb_state())
            return
        if path == "/api/v2/wifi":
            handler._send_json(wifi_state())
            return
        if path == "/api/v2/wifi/scan":
            handler._send_json(scan_wifi_v2())
            return
        if path == "/api/v2/hardware":
            handler._send_json(hardware_state())
            return
        if path == "/api/v2/hardware/record.wav":
            if not RECORDING_PATH.is_file():
                raise ApiError(404, "还没有录音文件")
            _send_bytes(handler, RECORDING_PATH.read_bytes(), "audio/wav", "record.wav", inline=True)
            return
        if path == "/api/v2/schedules":
            handler._send_json(schedule_list())
            return
        if path == "/api/v2/snapshots":
            handler._send_json(snapshot_list())
            return
        if path == "/api/v2/firmware":
            handler._send_json(firmware_list())
            return
        if path == "/api/v2/mqtt":
            handler._send_json(mqtt_state())
            return
        if path == "/api/v2/settings":
            handler._send_json(settings_state(handler))
            return
        if path == "/api/v2/tokens":
            handler._send_json(list_tokens())
            return
        if path == "/api/v2/sessions":
            handler._send_json(sessions_payload(handler))
            return
        raise ApiError(404, "接口不存在")

    if method == "POST":
        _auth(handler, write=True)
        handler._check_origin()
        qs = parse_qs(urlsplit(handler.path).query, keep_blank_values=True)

        def q(name, default=""):
            return qs.get(name, [default])[0]

        if path == "/api/v2/files/upload":
            result = receive_file_upload(handler, q("dir", "/root"), q("name", ""), MAX_UPLOAD)
            LOG.info("file manager uploaded %s", result.get("path"))
            handler._send_json(result)
            return
        if path == "/api/v2/firmware/upload":
            _firmware_dir()
            result = receive_file_upload(handler, str(FIRMWARE_DIR), q("name", ""), FIRMWARE_MAX)
            target = Path(result["path"])
            digest = _sha256_file(target)
            (FIRMWARE_DIR / (".sha256-" + target.name)).write_text(digest, encoding="ascii")
            info = _firmware_info(target)
            handler._send_json({"ok": True, "message": "镜像已暂存并完成 SHA-256 校验（不会自动刷写 SD 卡）。",
                                "file": info})
            return
        if path == "/api/v2/backup/restore":
            data = _read_raw_body(handler, 4 * MAX_CONFIG_BACKUP)
            handler._send_json(restore_backup(data))
            return

        payload = handler._json_body()

        if path == "/api/v2/password":
            handler._send_json(change_password(handler, payload))
            return
        if path == "/api/v2/sessions/revoke":
            handler._send_json(revoke_sessions(handler, payload))
            return
        if path == "/api/v2/tokens/create":
            handler._send_json(create_token(payload))
            return
        if path == "/api/v2/tokens/revoke":
            handler._send_json(revoke_token(payload))
            return
        if path == "/api/v2/mqtt/save":
            handler._send_json(save_mqtt(payload))
            return
        if path == "/api/v2/mqtt/test":
            handler._send_json(mqtt_test())
            return
        if path == "/api/v2/monitor/config":
            handler._send_json(set_monitor_config(payload))
            return
        if path == "/api/v2/alerts/clear":
            with _DATA_LOCK:
                _ALERTS.clear()
                _ACTIVE_ALERTS.clear()
                _ALERT_FLAGS.clear()
            handler._send_json({"ok": True, "message": "告警记录已清空"})
            return
        if path == "/api/v2/processes/kill":
            handler._send_json(kill_process(payload))
            return
        if path == "/api/v2/files/save":
            handler._send_json(file_save(payload))
            return
        if path == "/api/v2/files/create":
            handler._send_json(file_create(payload))
            return
        if path == "/api/v2/files/mkdir":
            handler._send_json(file_mkdir(payload))
            return
        if path == "/api/v2/files/rename":
            handler._send_json(file_rename(payload))
            return
        if path == "/api/v2/files/delete":
            handler._send_json(file_delete(payload))
            return
        if path == "/api/v2/usb/save":
            handler._send_json(save_usb(payload))
            return
        if path == "/api/v2/hostname/save":
            handler._send_json(save_hostname(payload))
            return
        if path == "/api/v2/network/diag":
            handler._send_json(network_diag(payload))
            return
        if path == "/api/v2/system/time":
            handler._send_json(set_system_time(payload))
            return
        if path == "/api/v2/wifi/profile/save":
            handler._send_json(save_wifi_profile(payload))
            return
        if path == "/api/v2/wifi/profile/delete":
            handler._send_json(delete_wifi_profile(payload))
            return
        if path == "/api/v2/wifi/mode":
            handler._send_json(save_wifi_mode(payload))
            return
        if path == "/api/v2/wifi/static":
            handler._send_json(save_wifi_static(payload))
            return
        if path == "/api/v2/hardware/action":
            handler._send_json(hardware_action(payload))
            return
        if path == "/api/v2/schedules/save":
            handler._send_json(save_schedule(payload))
            return
        if path == "/api/v2/schedules/delete":
            handler._send_json(delete_schedule(payload))
            return
        if path == "/api/v2/schedules/run":
            handler._send_json(run_schedule(payload))
            return
        if path == "/api/v2/snapshots/create":
            handler._send_json(snapshot_create(payload))
            return
        if path == "/api/v2/snapshots/restore":
            handler._send_json(snapshot_restore(payload))
            return
        if path == "/api/v2/snapshots/delete":
            handler._send_json(snapshot_delete(payload))
            return
        if path == "/api/v2/firmware/delete":
            handler._send_json(firmware_delete(payload))
            return
        if path == "/api/v2/console/restart":
            handler._send_json(restart_console(payload))
            return
        raise ApiError(404, "接口不存在")

    raise ApiError(405, "不支持的请求方法")


def start():
    global _STARTED
    if _STARTED:
        return
    _ensure_dirs()
    _firmware_dir()
    if not hasattr(app, "SESSIONS_META"):
        app.SESSIONS_META = {}
    _STARTED = True
    for target, name in ((_monitor_loop, "rvn-monitor"), (_scheduler_loop, "rvn-scheduler"),
                         (_mqtt_loop, "rvn-mqtt")):
        threading.Thread(target=target, name=name, daemon=True).start()
    LOG.info("Web Console v2 extensions started")
