(function () {
  "use strict";

  var TAB_TITLES = {
    overview: "概览",
    network: "网络",
    wifi: "Wi‑Fi",
    services: "服务",
    system: "系统"
  };
  var KIND_LABEL = {
    wifi: "Wi‑Fi 接口",
    usb: "USB 共享网络",
    ethernet: "以太网接口",
    loopback: "回环接口",
    other: "其他接口"
  };
  var state = {
    data: null,
    activeTab: "overview",
    refreshing: false,
    serviceBusy: {},
    wifiScanning: false,
    wifiNetworks: null,
    selectedSsid: "",
    wifiSubmitting: false
  };
  var modalResolve = null;
  var toastTimer = null;
  var wasOffline = false;
  var hasLoaded = false;
  var powerPending = false;

  function $(id) { return document.getElementById(id); }
  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
  function esc(value) {
    var map = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) { return map[ch]; });
  }
  function icon(name) {
    return '<svg class="ic" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
  }
  function fmtBytes(value) {
    var n = Number(value) || 0;
    if (n < 1024) return Math.round(n) + " B";
    var units = ["KB", "MB", "GB", "TB"];
    var v = n;
    var i = -1;
    do { v /= 1024; i += 1; } while (v >= 1024 && i < units.length - 1);
    return (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)) + " " + units[i];
  }
  function fmtUptime(seconds) {
    var t = Math.max(0, Math.floor(Number(seconds) || 0));
    var d = Math.floor(t / 86400);
    var h = Math.floor((t % 86400) / 3600);
    var m = Math.floor((t % 3600) / 60);
    var s = t % 60;
    if (d > 0) return d + " 天 " + h + " 小时";
    if (h > 0) return h + " 小时 " + m + " 分";
    if (m > 0) return m + " 分 " + s + " 秒";
    return s + " 秒";
  }
  function bandLabel(freq) {
    var f = Number(freq) || 0;
    if (f >= 5925) return "6 GHz";
    if (f >= 4900) return "5 GHz";
    if (f >= 2400) return "2.4 GHz";
    if (f > 0) return f + " MHz";
    return "未知频段";
  }
  function toneFor(percent) {
    var p = Number(percent) || 0;
    if (p >= 90) return "danger";
    if (p >= 75) return "warn";
    return "";
  }
  function toast(message, type) {
    var el = $("toast");
    el.textContent = message;
    el.className = "toast show " + (type === "error" ? "error" : "success");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove("show"); }, 3600);
  }

  async function api(path, options) {
    var opts = Object.assign({ credentials: "same-origin", cache: "no-store" }, options || {});
    opts.headers = Object.assign({}, (options && options.headers) || {});
    if (opts.body && typeof opts.body === "string") opts.headers["Content-Type"] = "application/json";
    var response;
    try {
      response = await fetch(path, opts);
    } catch (err) {
      var netErr = new Error("无法连接到控制台，请检查网络连接");
      netErr.network = true;
      throw netErr;
    }
    var data = {};
    try { data = await response.json(); } catch (err) {}
    if (response.status === 401) {
      window.location.replace("/");
      var authErr = new Error((data && data.error) || "登录已过期，请重新登录");
      authErr.auth = true;
      throw authErr;
    }
    if (!response.ok) {
      throw new Error((data && data.error) || ("请求失败 (" + response.status + ")"));
    }
    return data || {};
  }

  function showTab(name, doScroll) {
    if (!TAB_TITLES[name]) return;
    state.activeTab = name;
    document.querySelectorAll(".nav-item").forEach(function (btn) {
      var active = btn.dataset.tab === name;
      btn.classList.toggle("active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
    document.querySelectorAll(".tab-panel").forEach(function (panel) {
      panel.classList.toggle("active", panel.dataset.tab === name);
    });
    $("pageTitle").textContent = TAB_TITLES[name];
    document.title = TAB_TITLES[name] + " · LicheeRV Nano 控制台";
    if (history.replaceState) history.replaceState(null, "", "#" + name);
    if (doScroll !== false) window.scrollTo({ top: 0, behavior: "smooth" });
    if (state.data) renderTab(name);
  }

  function renderTab(name) {
    if (!state.data) return;
    if (name === "overview") renderOverview();
    else if (name === "network") renderNetwork();
    else if (name === "wifi") renderWifiStatus();
    else if (name === "services") renderServices();
    else if (name === "system") renderSystem();
  }

  async function refreshStatus(manual) {
    if (state.refreshing || powerPending) return;
    state.refreshing = true;
    var button = $("refreshBtn");
    button.classList.add("spinning");
    button.disabled = true;
    try {
      var data = await api("/api/status");
      state.data = data;
      var reconnected = wasOffline;
      wasOffline = false;
      document.body.classList.remove("offline");
      var hostname = (data.system && data.system.hostname) || "licheervnano";
      $("hostName").textContent = hostname;
      var username = data.username || "admin";
      $("userName").textContent = username;
      $("avatar").textContent = String(username).slice(0, 1).toUpperCase();
      $("lastUpdated").textContent = "状态更新于 " + new Date().toLocaleTimeString("zh-CN", { hour12: false });
      $("footerVersion").textContent = "LicheeRV Nano Web Console v" + (data.version || "1.0.0") + " · 本地连接";
      if (hasLoaded && reconnected) toast("已重新连接到控制台", "success");
      hasLoaded = true;
      renderTab(state.activeTab);
      if (manual && !reconnected) {
        // The refreshing icon and timestamp are enough feedback for a manual refresh.
      }
    } catch (err) {
      if (err && err.auth) return;
      wasOffline = true;
      document.body.classList.add("offline");
      $("hostName").textContent = "连接已断开";
      $("lastUpdated").textContent = "无法刷新 · " + new Date().toLocaleTimeString("zh-CN", { hour12: false });
      if (manual) toast(err.message || "刷新失败", "error");
    } finally {
      state.refreshing = false;
      button.disabled = false;
      button.classList.remove("spinning");
    }
  }

  async function logout() {
    try {
      await api("/api/logout", { method: "POST" });
      window.location.replace("/");
    } catch (err) {
      if (!err.auth) toast(err.message || "退出失败", "error");
    }
  }

  // ---------------- overview ----------------
  function ring(value, label, tone) {
    var numeric = value == null ? 0 : Math.max(0, Math.min(100, Number(value)));
    var circumference = 2 * Math.PI * 52;
    var offset = circumference * (1 - numeric / 100);
    var high = numeric >= 90 ? " is-danger" : numeric >= 75 ? " is-warn" : "";
    return '<div class="ring"><svg viewBox="0 0 120 120" aria-hidden="true">' +
      '<circle class="ring-track" cx="60" cy="60" r="52"></circle>' +
      '<circle class="ring-value ' + tone + high + '" cx="60" cy="60" r="52" transform="rotate(-90 60 60)" ' +
      'style="stroke-dasharray:' + circumference.toFixed(2) + ';stroke-dashoffset:' + offset.toFixed(2) + '"></circle>' +
      '</svg><div class="ring-center"><strong>' + (value == null ? "—" : Math.round(numeric) + "%") + '</strong><small>' + label + '</small></div></div>';
  }

  function diskMarkup(disk) {
    var p = Math.max(0, Math.min(100, Number(disk.percent) || 0));
    var tone = toneFor(p);
    return '<div class="disk-row">' +
      '<div class="disk-line"><div class="disk-title">' + esc(disk.label) + '<span class="disk-mount">' + esc(disk.mount) + '</span></div>' +
      '<div class="disk-numbers"><strong>' + fmtBytes(disk.used) + '</strong> / ' + fmtBytes(disk.total) +
      '<span class="disk-pct ' + tone + '">' + p.toFixed(p < 10 ? 1 : 0) + '%</span></div></div>' +
      '<div class="bar ' + tone + '"><span style="width:' + p.toFixed(1) + '%"></span></div>' +
      '<div class="disk-foot">可用空间 ' + fmtBytes(disk.free) + '</div></div>';
  }

  function renderOverview() {
    var s = state.data;
    var sys = s.system || {};
    var mem = s.memory || { total: 0, used: 0, available: 0, percent: 0 };
    var cpu = s.cpu || { percent: null, cores: 1 };
    var load = Array.isArray(s.load) ? s.load : [0, 0, 0];
    var temp = s.temperature_c;
    var ifaces = (s.interfaces || []).filter(function (item) { return item.name !== "lo" && item.type !== "other"; });
    var disks = Array.isArray(s.disks) ? s.disks : [];
    var cpuValue = cpu.percent == null ? null : Number(cpu.percent);
    var tempText = temp == null ? "—" : Number(temp).toFixed(1);
    var tempHint = temp == null ? "未找到温度传感器" : Number(temp) >= 80 ? "温度偏高，请留意散热" : Number(temp) >= 65 ? "温度略高" : "传感器 thermal_zone0";
    var miniNet = ifaces.length ? ifaces.map(function (item) {
      var ips = item.ipv4 && item.ipv4.length ? item.ipv4.join(", ") : "未分配 IP";
      return '<div class="mini-net"><span class="net-dot ' + (item.state === "up" ? "on" : "") + '"></span>' +
        '<span class="mini-name">' + esc(item.name) + '</span>' +
        '<span class="mini-ip ' + (item.ipv4 && item.ipv4.length ? "" : "none") + '">' + esc(ips) + '</span></div>';
    }).join("") : '<div class="empty-state">没有可显示的网络接口</div>';
    var diskHtml = disks.length ? disks.map(diskMarkup).join("") : '<div class="empty-state">未读取到磁盘信息</div>';

    $("overviewDynamic").innerHTML = '' +
      '<div class="hero">' +
        '<div class="hero-left">' +
          '<div class="hero-kicker"><span class="live-dot"></span>设备在线 · 运行正常</div>' +
          '<div class="hero-model">' + esc(sys.board || "LicheeRV Nano") + '</div>' +
          '<p class="hero-sub"><span class="mono">' + esc(sys.hostname || "—") + '</span> · ' + esc(sys.os || "Buildroot") + '</p>' +
          '<div class="hero-tags"><span class="tag">SG2002</span><span class="tag">' + esc(sys.arch || "riscv64") + '</span>' +
          '<span class="tag" title="板载物理内存；Linux 可用 ' + esc(fmtBytes(mem.total)) + '">RAM ' + fmtBytes(Math.round((mem.hardware_total || mem.total) / 64 / 1048576) * 64 * 1048576) + '</span></div>' +
        '</div>' +
        '<div class="hero-right">' +
          '<div class="hero-label">已连续运行</div>' +
          '<div class="hero-uptime">' + esc(fmtUptime(s.uptime)) + '</div>' +
          '<div class="hero-label">内核 ' + esc(sys.kernel || "—") + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="stats-grid">' +
        '<article class="panel stat-card">' + ring(cpuValue, "CPU", "teal") +
          '<div class="stat-body"><div class="stat-label">CPU 占用</div>' +
          '<div class="stat-num">' + (cpuValue == null ? "—" : cpuValue.toFixed(1)) + '<span class="stat-unit">%</span></div>' +
          '<div class="stat-sub">' + esc(cpu.cores || 1) + ' 核 · RISC‑V</div></div></article>' +
        '<article class="panel stat-card">' + ring(mem.percent == null ? null : Number(mem.percent), "RAM", "sky") +
          '<div class="stat-body"><div class="stat-label">内存使用</div>' +
          '<div class="stat-num">' + ((Number(mem.percent) || 0).toFixed(1)) + '<span class="stat-unit">%</span></div>' +
          '<div class="stat-sub">已用 ' + fmtBytes(mem.used) + ' / Linux 可用 ' + fmtBytes(mem.total) + '</div></div></article>' +
        '<article class="panel stat-card">' +
          '<div class="icon-tile amber">' + icon("thermometer") + '</div>' +
          '<div class="stat-body"><div class="stat-label">SoC 温度</div>' +
          '<div class="stat-num">' + tempText + '<span class="stat-unit">°C</span></div>' +
          '<div class="stat-sub">' + tempHint + '</div></div></article>' +
        '<article class="panel stat-card">' +
          '<div class="icon-tile purple">' + icon("activity") + '</div>' +
          '<div class="stat-body"><div class="stat-label">系统负载</div>' +
          '<div class="stat-num">' + Number(load[0] || 0).toFixed(2) + '</div>' +
          '<div class="stat-sub">5 分钟 ' + Number(load[1] || 0).toFixed(2) + ' · 15 分钟 ' + Number(load[2] || 0).toFixed(2) + '</div></div></article>' +
      '</div>' +
      '<div class="overview-grid">' +
        '<article class="panel"><div class="panel-head"><div><h3>存储空间</h3><p class="muted small">根文件系统与启动分区</p></div></div>' + diskHtml + '</article>' +
        '<article class="panel"><div class="panel-head"><div><h3>网络接口</h3><p class="muted small">USB / Wi‑Fi / 以太网</p></div>' +
          '<button class="btn ghost small" type="button" data-goto="network">查看全部 →</button></div>' +
          '<div class="mini-net-list">' + miniNet + '</div></article>' +
      '</div>';
  }

  // ---------------- network ----------------
  function renderNetwork() {
    var all = state.data.interfaces || [];
    var ifaces = all.filter(function (item) { return item.type !== "loopback" && item.type !== "other"; });
    var cards = ifaces.length ? ifaces.map(function (item) {
      var isWifi = item.type === "wifi";
      var typeLabel = KIND_LABEL[item.type] || KIND_LABEL.other;
      var ips = item.ipv4 && item.ipv4.length
        ? item.ipv4.map(function (ip) { return '<span class="iface-ip">' + esc(ip) + '</span>'; }).join("")
        : '<span class="iface-ip none">未分配 IPv4 地址</span>';
      var up = item.state === "up";
      var stateText = up ? "运行中" : item.state === "down" ? "已断开" : item.state === "dormant" ? "休眠" : esc(item.state || "未知");
      return '<article class="panel iface-card">' +
        '<div class="iface-head"><div class="icon-tile small ' + (isWifi ? "teal" : "sky") + '">' + icon(isWifi ? "wifi" : "network") + '</div>' +
        '<div class="iface-title"><div class="iface-name">' + esc(item.name) + '</div><div class="iface-kind">' + esc(typeLabel) + '</div></div>' +
        '<span class="iface-state ' + (up ? "on" : "") + '"><span class="net-dot ' + (up ? "on" : "") + '"></span>' + stateText + '</span></div>' +
        '<div class="iface-ips">' + ips + '</div>' +
        '<dl class="iface-meta"><dt>MAC 地址</dt><dd>' + esc(item.mac || "—") + '</dd></dl>' +
        '<div class="iface-foot"><span>已接收 <strong>' + fmtBytes(item.rx_bytes) + '</strong></span>' +
        '<span>已发送 <strong>' + fmtBytes(item.tx_bytes) + '</strong></span></div></article>';
    }).join("") : '<div class="panel empty-state">没有检测到可显示的网络接口。</div>';
    $("networkDynamic").innerHTML = '<div class="iface-grid">' + cards + '</div>' +
      '<div class="info-banner">' + icon("network") +
      '<div>USB 网络接口（usb0 / usb1）由板载网络共享提供。Windows 通常会自动获得 10.203.210.x 或 10.203.209.x 地址；若未获取到 IP，请重新插拔 USB 数据线或检查 RNDIS / NCM 驱动。</div></div>';
  }

  // ---------------- wifi ----------------
  function wifiStateLabel(wifi) {
    var st = String(wifi.state || "").toLowerCase();
    if (wifi.connected) return "已连接";
    if (!wifi.available) return "Wi‑Fi 不可用";
    if (["associating", "associated", "authenticating", "4way_handshake", "group_handshake", "completed"].indexOf(st) !== -1) return "正在连接…";
    if (st === "scanning") return "未连接 · 正在扫描";
    if (st === "inactive") return "未启用";
    return "未连接";
  }

  function renderWifiStatus() {
    var w = state.data.wifi || { available: false };
    var connected = !!w.connected;
    var modeLabel = w.mode === "station" ? "STA 模式" : "未启用 STA";
    var note;
    if (!w.available) {
      note = "系统未检测到 wlan0 无线接口。";
    } else if (connected) {
      note = "已接入无线网络，IPv4 地址通过 DHCP 自动获取。";
    } else if (w.configured_ssid) {
      note = "已保存网络 “" + w.configured_ssid + "”。如长时间未连接，请检查密码或信号强度。";
    } else {
      note = "尚未配置 Wi‑Fi。请在下方选择一个网络并输入密码。";
    }
    var metrics = "";
    if (connected) {
      var signalText = w.signal == null ? "—" : (w.signal + " dBm");
      var freqText = w.freq ? (bandLabel(w.freq) + " · " + w.freq + " MHz") : "—";
      var ipText = w.ipv4 && w.ipv4.length ? w.ipv4.join(", ") : "等待 DHCP";
      var items = [
        { k: "信号强度", v: signalText, cls: "" },
        { k: "频段", v: freqText, cls: "" },
        { k: "连接速率", v: w.bitrate || "—", cls: "" },
        { k: "IPv4 地址", v: ipText, cls: "wrap" }
      ];
      metrics = '<div class="wifi-metrics">' + items.map(function (item) {
        return '<div class="wifi-metric"><div class="k">' + esc(item.k) + '</div><div class="v ' + item.cls + '">' + esc(item.v) + '</div></div>';
      }).join("") + '</div>';
    }
    $("wifiStatus").innerHTML = '<div class="panel wifi-status ' + (connected ? "connected" : "") + '">' +
      '<div class="wifi-glyph">' + icon("wifi") + '</div>' +
      '<div class="wifi-main"><div class="wifi-kicker">WI‑FI · ' + esc(wifiStateLabel(w)) + '</div>' +
      '<div class="wifi-ssid-line"><div class="wifi-ssid">' + (connected ? esc(w.ssid || "Wi‑Fi 网络") : "未连接") + '</div>' +
      '<span class="wifi-badge">' + esc(modeLabel) + '</span></div>' +
      '<p class="wifi-note">' + esc(note) + '</p></div>' + metrics + '</div>';
  }

  function signalLevel(signal) {
    var v = Number(signal);
    if (!isFinite(v)) return 1;
    if (v >= -55) return 4;
    if (v >= -67) return 3;
    if (v >= -78) return 2;
    return 1;
  }
  function barsHtml(level) {
    var out = "";
    for (var i = 1; i <= 4; i += 1) out += '<i class="' + (i <= level ? "on" : "") + '"></i>';
    return out;
  }
  function renderWifiList() {
    var host = $("wifiList");
    if (state.wifiScanning) {
      host.innerHTML = '<div class="empty-state">正在扫描附近网络…</div>';
      return;
    }
    var nets = state.wifiNetworks;
    if (!Array.isArray(nets)) {
      host.innerHTML = '<div class="empty-state">点击“扫描附近网络”查看周围的热点。</div>';
      return;
    }
    if (!nets.length) {
      host.innerHTML = '<div class="empty-state">没有发现可用网络。<br>请确认 wlan0 正常后重试。</div>';
      return;
    }
    host.innerHTML = nets.map(function (net) {
      var secure = !!net.secure;
      var selected = net.ssid === state.selectedSsid;
      var disabled = !secure;
      var title = disabled ? "开放网络暂不支持，请手动配置" : "选择此网络";
      return '<button class="wifi-row ' + (selected ? "selected" : "") + '" type="button" data-ssid="' + esc(net.ssid) + '"' +
        (disabled ? ' disabled' : '') + ' title="' + title + '">' +
        '<span class="wifi-row-main"><span class="wifi-ssid-text">' + (secure ? icon("lock") : icon("wifi")) + esc(net.ssid) + '</span>' +
        '<span class="wifi-net-sub">' + bandLabel(net.freq) + ' · ' + (secure ? "加密网络" : "开放网络（暂不支持）") + '</span></span>' +
        '<span class="wifi-net-signal"><span class="signal-bars" aria-hidden="true">' + barsHtml(signalLevel(net.signal)) + '</span>' + esc(net.signal) + ' dBm</span></button>';
    }).join("");
  }
  async function scanWifi() {
    if (state.wifiScanning) return;
    state.wifiScanning = true;
    var old = state.wifiNetworks;
    var button = $("scanBtn");
    button.disabled = true;
    button.classList.add("busy");
    $("scanBtnText").textContent = "正在扫描…";
    renderWifiList();
    var failed = false;
    try {
      var data = await api("/api/wifi/scan");
      state.wifiNetworks = Array.isArray(data.networks) ? data.networks : [];
    } catch (err) {
      failed = true;
      state.wifiNetworks = old;
      if (!err.auth) toast(err.message || "扫描失败", "error");
    }
    state.wifiScanning = false;
    button.disabled = false;
    button.classList.remove("busy");
    $("scanBtnText").textContent = "扫描附近网络";
    renderWifiList();
    if (!failed) {
      var count = state.wifiNetworks ? state.wifiNetworks.length : 0;
      toast(count ? ("发现 " + count + " 个网络") : "未发现可用的 Wi‑Fi 网络", count ? "success" : "error");
    }
  }

  function syncWifiSelection() {
    var value = $("wifiSsid").value;
    state.selectedSsid = value;
    document.querySelectorAll("#wifiList .wifi-row").forEach(function (row) {
      row.classList.toggle("selected", row.dataset.ssid === value);
    });
  }
  function pickWifi(event) {
    var button = event.target.closest("button.wifi-row");
    if (!button || button.disabled) return;
    $("wifiSsid").value = button.dataset.ssid || "";
    syncWifiSelection();
    $("wifiPass").focus();
  }
  function toggleWifiPass() {
    var input = $("wifiPass");
    var button = $("wifiPassToggle");
    var show = input.type === "password";
    input.type = show ? "text" : "password";
    button.textContent = show ? "隐藏" : "显示";
    button.setAttribute("aria-label", show ? "隐藏密码" : "显示密码");
    button.setAttribute("aria-pressed", show ? "true" : "false");
    input.focus();
  }
  async function submitWifi(event) {
    event.preventDefault();
    if (state.wifiSubmitting) return;
    var ssid = $("wifiSsid").value.trim();
    var password = $("wifiPass").value;
    if (!ssid) {
      toast("请输入 Wi‑Fi 名称（SSID）", "error");
      $("wifiSsid").focus();
      return;
    }
    if (password.length < 8 || password.length > 63) {
      toast("Wi‑Fi 密码长度应为 8–63 位", "error");
      $("wifiPass").focus();
      return;
    }
    state.wifiSubmitting = true;
    var button = $("wifiConnectBtn");
    button.disabled = true;
    $("wifiConnectText").textContent = "正在保存配置…";
    try {
      var data = await api("/api/wifi/connect", { method: "POST", body: JSON.stringify({ ssid: ssid, password: password }) });
      toast(data.message || "Wi‑Fi 配置已保存", "success");
      $("wifiPass").value = "";
      setTimeout(function () { refreshStatus(); }, 1400);
      setTimeout(function () { refreshStatus(); }, 5000);
      setTimeout(function () { refreshStatus(); }, 11000);
    } catch (err) {
      if (!err.auth) toast(err.message || "Wi‑Fi 连接失败", "error");
    } finally {
      state.wifiSubmitting = false;
      button.disabled = false;
      $("wifiConnectText").textContent = "连接网络";
    }
  }

  // ---------------- services ----------------
  function renderServices() {
    var list = state.data.services || [];
    var rows = list.map(function (svc) {
      var busy = !!state.serviceBusy[svc.id];
      var running = !!svc.running;
      var pids = Array.isArray(svc.pids) && svc.pids.length ? "PID " + svc.pids.join(", ") : "无运行进程";
      var actions = "";
      if (busy) {
        actions = '<span class="muted small">正在处理…</span>';
      } else if (svc.manageable) {
        if (running) {
          actions += '<button class="btn small" type="button" data-service="' + esc(svc.id) + '" data-action="restart">重启</button>' +
            '<button class="btn danger small" type="button" data-service="' + esc(svc.id) + '" data-action="stop">停止</button>';
        } else {
          actions += '<button class="btn primary small" type="button" data-service="' + esc(svc.id) + '" data-action="start">启动</button>';
        }
      } else {
        actions = '<span class="wifi-badge">当前页面服务</span>';
      }
      return '<div class="service-row ' + (running ? "is-running" : "") + '">' +
        '<div class="service-icon">' + icon(svc.id === "webconsole" ? "cpu" : "server") + '</div>' +
        '<div class="service-info"><div class="service-title">' + esc(svc.name) +
        '<span class="pill ' + (running ? "on" : "off") + '">' + (running ? "运行中" : "已停止") + '</span></div>' +
        '<div class="service-desc">' + esc(svc.description) + '</div>' +
        '<div class="service-pids">' + esc(pids) + '</div></div>' +
        '<div class="service-actions">' + actions + '</div></div>';
    }).join("");
    $("servicesDynamic").innerHTML = '<article class="panel service-panel">' +
      '<p class="service-note">服务通过板载 /etc/init.d 脚本管理。停止 SSH 或 Wi‑Fi 会中断对应的连接；此 Web 控制台由独立进程提供。</p>' +
      (rows || '<div class="empty-state">没有可显示的服务</div>') + '</article>';
  }

  async function onServiceClick(event) {
    var button = event.target.closest("button[data-service]");
    if (!button || button.disabled) return;
    var id = button.dataset.service;
    var action = button.dataset.action;
    if (!id || state.serviceBusy[id]) return;
    var list = state.data.services || [];
    var svc = list.filter(function (item) { return item.id === id; })[0];
    if (!svc || !svc.manageable) return;
    if (action === "stop" || action === "restart") {
      var message = (action === "stop" ? "停止" : "重启") + "「" + svc.name + "」？\n";
      if (id === "sshd") message += "停止后新的 SSH 连接将无法建立，可以在此页面重新启动。";
      else if (id === "wifi") message += "当前 Wi‑Fi 连接会暂时中断，配置会保留。";
      else if (id === "webconsole") message += "此操作会断开当前控制台页面。";
      else message += "依赖该服务的功能会暂时不可用。";
      var ok = await confirmDialog({
        title: action === "stop" ? "停止服务" : "重启服务",
        message: message,
        confirmLabel: action === "stop" ? "停止" : "重启",
        danger: action === "stop"
      });
      if (!ok) return;
    }
    state.serviceBusy[id] = action;
    renderTab("services");
    try {
      var data = await api("/api/service", { method: "POST", body: JSON.stringify({ id: id, action: action }) });
      toast(data.message || "操作成功", "success");
    } catch (err) {
      if (!err.auth) toast(err.message || "操作失败", "error");
    } finally {
      delete state.serviceBusy[id];
      renderTab("services");
      await refreshStatus();
    }
  }

  // ---------------- system ----------------
  function renderSystem() {
    var s = state.data;
    var sys = s.system || {};
    var mem = s.memory || {};
    var rows = [
      ["主机名", sys.hostname || "—"],
      ["设备型号", sys.board || "—"],
      ["系统", sys.os || "—"],
      ["内核版本", sys.kernel || "—"],
      ["处理器架构", sys.arch || "—"],
      ["运行时间", fmtUptime(s.uptime)],
      ["内存使用", fmtBytes(mem.used) + " / " + fmtBytes(mem.total)],
      ["控制台版本", "v" + (s.version || "1.0.0")]
    ];
    $("deviceInfo").innerHTML = rows.map(function (row) {
      return '<div class="kv"><dt>' + esc(row[0]) + '</dt><dd>' + esc(row[1]) + '</dd></div>';
    }).join("");
  }

  // ---------------- confirm modal / power ----------------
  function confirmDialog(options) {
    return new Promise(function (resolve) {
      if (modalResolve) {
        var previous = modalResolve;
        modalResolve = null;
        previous(false);
      }
      modalResolve = resolve;
      $("confirmTitle").textContent = options.title || "确认操作";
      $("confirmText").textContent = options.message || "";
      var okButton = $("confirmOk");
      okButton.textContent = options.confirmLabel || "确认";
      okButton.className = "btn " + (options.danger === false ? "primary" : "danger");
      $("confirmModal").hidden = false;
      document.body.classList.add("no-scroll");
      setTimeout(function () { try { okButton.focus(); } catch (err) {} }, 30);
    });
  }
  function closeConfirm(result) {
    if (!modalResolve) return;
    var resolve = modalResolve;
    modalResolve = null;
    $("confirmModal").hidden = true;
    document.body.classList.remove("no-scroll");
    resolve(result);
  }
  function showPowerOverlay(kind) {
    $("powerOverlay").hidden = false;
    document.body.classList.add("no-scroll");
    $("powerSpin").hidden = false;
    $("powerTitle").textContent = kind === "reboot" ? "正在重启设备…" : "正在关闭设备…";
    $("powerText").textContent = kind === "reboot" ? "开发板将重新启动，控制台会自动尝试重新连接。" : "开发板正在关机，请稍候。";
  }
  async function waitForBoard() {
    var started = Date.now();
    var sawDown = false;
    await sleep(1500);
    while (Date.now() - started < 95000) {
      var alive = false;
      try {
        var response = await fetch("/api/health", { cache: "no-store" });
        alive = response.ok;
      } catch (err) {}
      if (!alive) sawDown = true;
      if (alive && (sawDown || Date.now() - started > 9000)) {
        $("powerTitle").textContent = "设备已重新上线";
        $("powerText").textContent = "正在重新载入控制台，请重新登录。";
        $("powerSpin").hidden = true;
        await sleep(1000);
        window.location.reload();
        return;
      }
      await sleep(1200);
    }
    $("powerSpin").hidden = true;
    $("powerTitle").textContent = "尚未检测到设备";
    $("powerText").textContent = "重启可能需要更长时间。请稍后手动刷新此页面。";
  }
  async function powerAction(kind) {
    if (powerPending) return;
    var reboot = kind === "reboot";
    var confirmed = await confirmDialog({
      title: reboot ? "重启设备？" : "关闭设备？",
      message: reboot
        ? "开发板会立即重启，正在运行的任务将中断。\n重启完成后控制台会自动恢复。"
        : "开发板会立即关机，控制台连接将中断。\n再次使用需要重新上电。",
      confirmLabel: reboot ? "重启" : "关机",
      danger: !reboot
    });
    if (!confirmed) return;
    try {
      await api("/api/system/" + kind, { method: "POST", body: JSON.stringify({ confirm: true }) });
    } catch (err) {
      if (!err.auth) toast(err.message || "电源操作失败", "error");
      return;
    }
    powerPending = true;
    showPowerOverlay(kind);
    if (reboot) {
      await waitForBoard();
    } else {
      await sleep(3500);
      $("powerSpin").hidden = true;
      $("powerTitle").textContent = "设备已关机";
      $("powerText").textContent = "请等待电源指示灯熄灭后关闭此页面。下次使用需要重新上电。";
    }
  }

  function init() {
    var hash = String(window.location.hash || "").replace(/^#\/?/, "");
    state.activeTab = TAB_TITLES[hash] ? hash : "overview";

    document.querySelectorAll(".nav-item").forEach(function (button) {
      button.addEventListener("click", function () { showTab(button.dataset.tab); });
    });
    $("refreshBtn").addEventListener("click", function () { refreshStatus(true); });
    $("logoutBtn").addEventListener("click", logout);
    $("scanBtn").addEventListener("click", scanWifi);
    $("wifiForm").addEventListener("submit", submitWifi);
    $("wifiPassToggle").addEventListener("click", toggleWifiPass);
    $("wifiSsid").addEventListener("input", syncWifiSelection);
    $("wifiList").addEventListener("click", pickWifi);
    $("servicesDynamic").addEventListener("click", onServiceClick);
    $("rebootBtn").addEventListener("click", function () { powerAction("reboot"); });
    $("shutdownBtn").addEventListener("click", function () { powerAction("shutdown"); });
    $("confirmOk").addEventListener("click", function () { closeConfirm(true); });
    $("confirmCancel").addEventListener("click", function () { closeConfirm(false); });
    $("confirmModal").addEventListener("mousedown", function (event) {
      if (event.target === $("confirmModal")) closeConfirm(false);
    });
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && modalResolve) closeConfirm(false);
    });
    document.addEventListener("click", function (event) {
      var goto = event.target.closest("[data-goto]");
      if (goto) showTab(goto.dataset.goto);
    });
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && state.data && !powerPending) refreshStatus();
    });

    showTab(state.activeTab, false);
    refreshStatus();
    setInterval(function () {
      if (!document.hidden && !powerPending) refreshStatus();
    }, 5000);
  }

  init();
})();
