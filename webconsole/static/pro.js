(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const TABS = {
    overview: "概览",
    monitor: "监控",
    files: "文件",
    network: "网络",
    wifi: "Wi‑Fi",
    hardware: "外设",
    automation: "自动化",
    system: "系统"
  };

  const SUBVIEWS = {
    monitor: [
      { id: "trend", label: "资源趋势", icon: "activity", sections: [0] },
      { id: "alerts", label: "告警阈值", icon: "bell", sections: [1] },
      { id: "logs", label: "日志查看", icon: "terminal", sections: [2] },
      { id: "processes", label: "进程管理", icon: "cpu", sections: [3] }
    ],
    system: [
      { id: "device", label: "设备与电源", icon: "clock", sections: [0] },
      { id: "security", label: "访问与安全", icon: "shield", sections: [1, 2] },
      { id: "data", label: "备份与固件", icon: "server", sections: [3, 4] },
      { id: "mqtt", label: "MQTT / HA", icon: "network", sections: [5] }
    ]
  };

  const state = {
    tab: "overview",
    subviews: { monitor: "trend", system: "device" },
    status: null,
    monitorMinutes: 60,
    logName: "messages",
    logLines: 200,
    monitor: null,
    logs: null,
    procs: null,
    files: null,
    filePath: "/root",
    net: null,
    usb: null,
    diagForm: { action: "ping", host: "10.203.210.1", port: 22, hops: 12 },
    diagResult: null,
    wifi: null,
    wifiNetworks: null,
    hw: null,
    hwResult: null,
    hwAudioUrl: "",
    automation: null,
    settings: null,
    snapshots: null,
    firmware: null,
    mqtt: null,
    modalConfirm: null,
    modalCancel: null
  };

  let toastTimer = null;

  function esc(value) {
    return String(value === null || value === undefined ? "" : value).replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[ch]));
  }

  function icon(name, cls) {
    return '<svg class="ic' + (cls ? " " + cls : "") + '" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
  }

  function fmtBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n)) return "—";
    if (n < 1024) return Math.round(n) + " B";
    const units = ["KB", "MB", "GB", "TB"];
    let v = n, i = -1;
    do { v /= 1024; i += 1; } while (v >= 1024 && i < units.length - 1);
    return v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2) + " " + units[i];
  }

  function fmtRate(bytesPerSecond) {
    return fmtBytes(bytesPerSecond) + "/s";
  }

  function fmtUptime(seconds) {
    let s = Math.max(0, Math.floor(Number(seconds) || 0));
    if (s < 60) return s + " 秒";
    const m = Math.floor(s / 60);
    if (m < 60) return m + " 分 " + (s % 60) + " 秒";
    const h = Math.floor(m / 60);
    if (h < 24) return h + " 小时 " + (m % 60) + " 分";
    const d = Math.floor(h / 24);
    return d + " 天 " + (h % 24) + " 小时";
  }

  function fmtTime(epoch) {
    const n = Number(epoch);
    if (!Number.isFinite(n) || n <= 0) return "—";
    return new Date(n * 1000).toLocaleString("zh-CN", { hour12: false });
  }

  function shortText(value, max) {
    const s = String(value === null || value === undefined ? "" : value);
    return s.length > max ? s.slice(0, max - 1) + "…" : s;
  }

  function metric(label, value, sub, tone) {
    return '<div class="pro-metric' + (tone ? " " + tone : "") + '">' +
      '<div class="k">' + label + "</div>" +
      '<div class="v">' + value + "</div>" +
      '<div class="s">' + (sub || "&nbsp;") + "</div></div>";
  }

  function loadingMarkup(label) {
    return '<div class="panel loading-panel"><span class="loading-dot"></span><span>' +
      esc(label || "正在读取开发板…") + "</span></div>";
  }

  function tabErrorMarkup(message) {
    return '<div class="panel"><div class="pro-note danger">' + icon("x") +
      "<p>" + esc(message || "加载失败") + '</p></div>' +
      '<div class="pro-btn-row" style="margin-top:12px"><button class="btn secondary" data-action="retry">' +
      icon("refresh") + "重试</button></div></div>";
  }

  function toast(message, type) {
    const el = $("proToast");
    if (!el) return;
    el.textContent = message;
    el.className = "toast show " + (type || "success");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = "toast"; }, 4500);
  }

  async function api(path, options) {
    const opts = options || {};
    const init = { method: opts.method || "GET", credentials: "same-origin", headers: Object.assign({}, opts.headers || {}) };
    if (opts.body !== undefined && opts.body !== null) {
      if (typeof opts.body === "string" || opts.body instanceof Blob || opts.body instanceof ArrayBuffer) {
        init.body = opts.body;
      } else {
        init.body = JSON.stringify(opts.body);
        init.headers["Content-Type"] = "application/json";
      }
    }
    let res;
    try { res = await fetch(path, init); }
    catch (err) { throw new Error("无法连接开发板上的控制台服务"); }
    let data = null;
    const text = await res.text();
    if (text) { try { data = JSON.parse(text); } catch (err) { data = null; } }
    if (res.status === 401) {
      location.href = "/";
      throw new Error("登录会话已失效，请重新登录");
    }
    if (!res.ok || (data && data.ok === false)) {
      const msg = (data && (data.error || data.message)) || ("请求失败 (" + res.status + ")");
      throw new Error(msg);
    }
    return data === null ? { ok: true } : data;
  }

  function uploadRaw(url, body, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      if (onProgress && xhr.upload) {
        xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) onProgress(ev.loaded, ev.total); };
      }
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch (err) { data = null; }
        if (xhr.status === 401) { location.href = "/"; reject(new Error("登录会话已失效")); return; }
        if (xhr.status >= 200 && xhr.status < 300 && (!data || data.ok !== false)) {
          if (onProgress) onProgress(1, 1);
          resolve(data || { ok: true });
        } else {
          reject(new Error((data && (data.error || data.message)) || ("上传失败 (" + xhr.status + ")")));
        }
      };
      xhr.onerror = () => reject(new Error("上传失败，连接已断开"));
      xhr.onabort = () => reject(new Error("上传已取消"));
      xhr.send(body);
    });
  }

  function updateHeader(s) {
    if (!s) return;
    const host = (s.system && s.system.hostname) || "licheervnano";
    $("hostChip").textContent = host;
    $("userName").textContent = s.username || "admin";
    $("userAvatar").textContent = String(s.username || "a").slice(0, 1).toUpperCase();
    if (s.version) $("versionLabel").textContent = "LicheeRV Nano Web Console v" + s.version;
  }

  // ---- modal helpers -------------------------------------------------
  function showModal(opts) {
    const actions = [];
    if (opts.cancelLabel !== null) {
      actions.push('<button type="button" class="btn ghost" data-modal="cancel">' +
        esc(opts.cancelLabel || "取消") + "</button>");
    }
    actions.push('<button type="button" class="btn ' + (opts.danger ? "danger" : "primary") +
      '" data-modal="confirm">' + esc(opts.confirmLabel || "确认") + "</button>");
    $("proModalIcon").innerHTML = icon(opts.icon || "shield");
    $("proModalTitle").textContent = opts.title || "";
    $("proModalSub").textContent = opts.sub || "";
    $("proModalBody").innerHTML = opts.body || "";
    $("proModalActions").innerHTML = actions.join("");
    state.modalConfirm = opts.onConfirm || null;
    state.modalCancel = opts.onCancel || null;
    $("proModal").hidden = false;
  }

  function closeModal() {
    const cancel = state.modalCancel;
    $("proModal").hidden = true;
    state.modalConfirm = null;
    state.modalCancel = null;
    if (cancel) cancel();
  }

  function confirmDialog(opts) {
    return new Promise((resolve) => {
      showModal({
        icon: opts.icon || "shield",
        title: opts.title || "确认操作",
        sub: opts.sub || "",
        body: opts.body || "",
        confirmLabel: opts.confirmLabel || "确认",
        cancelLabel: opts.cancelLabel || "取消",
        danger: !!opts.danger,
        onConfirm: () => { resolve(true); },
        onCancel: () => resolve(false)
      });
    });
  }

  async function modalConfirmClick(btn) {
    const cb = state.modalConfirm;
    if (!cb) { closeModal(); return; }
    btn.disabled = true;
    btn.classList.add("busy");
    try {
      const result = await cb();
      if (result === false) return;
      state.modalCancel = null;
      closeModal();
    } catch (err) {
      toast(err.message || String(err), "error");
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.classList.remove("busy"); }
    }
  }

  async function withBusy(btn, fn) {
    if (btn && btn.disabled) return;
    const original = btn ? btn.innerHTML : "";
    if (btn) { btn.disabled = true; btn.classList.add("busy"); }
    try { return await fn(); }
    finally {
      if (btn && btn.isConnected) {
        btn.disabled = false;
        btn.innerHTML = original;
        btn.classList.remove("busy");
      }
    }
  }

  function askText(opts) {
    return new Promise((resolve) => {
      let done = false;
      showModal({
        icon: opts.icon || "edit",
        title: opts.title || "输入",
        sub: opts.sub || "",
        body: '<label class="pro-field"><span class="lbl">' + esc(opts.label || "值") +
          '</span><input id="promptInput" class="pro-input" type="text" value="' + esc(opts.value || "") +
          '" placeholder="' + esc(opts.placeholder || "") + '"></label>',
        confirmLabel: opts.confirmLabel || "确定",
        onConfirm: () => { done = true; resolve(($("promptInput").value || "").trim()); },
        onCancel: () => { if (!done) resolve(null); }
      });
      const input = $("promptInput");
      if (input) { input.focus(); input.select(); }
    });
  }

  // ---- navigation ----------------------------------------------------
  function showTab(name, push) {
    if (!TABS[name]) name = "overview";
    state.tab = name;
    document.querySelectorAll(".pro-nav .nav-item").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === name);
    });
    document.querySelectorAll(".tab-panel").forEach((panel) => {
      panel.classList.toggle("active", panel.id === "tab-" + name);
    });
    $("pageTitle").textContent = TABS[name];
    document.title = TABS[name] + " · LicheeRV Nano";
    if (push !== false) history.replaceState(null, "", "#" + name);
    loadTab(name);
  }

  function applySubview(name) {
    const root = $("tab-" + name);
    if (!root) return;
    const buttons = Array.from(root.querySelectorAll(".pro-subtab"));
    if (!buttons.length) return;
    const wanted = state.subviews[name];
    const active = buttons.some((btn) => btn.dataset.subtab === wanted) ? wanted : buttons[0].dataset.subtab;
    state.subviews[name] = active;
    buttons.forEach((btn) => {
      const on = btn.dataset.subtab === active;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
      btn.tabIndex = on ? 0 : -1;
    });
    root.querySelectorAll(".pro-subview").forEach((view) => {
      const on = view.dataset.subview === active;
      view.hidden = !on;
      view.classList.toggle("active", on);
    });
  }

  function decorateSubviews(name) {
    const defs = SUBVIEWS[name];
    if (!defs) return;
    const root = $("tab-" + name);
    if (!root) return;
    const known = Array.from(root.children).find((el) => el.classList && el.classList.contains("pro-known"));
    if (!known) return;
    if (known.dataset.subviews) { applySubview(name); return; }
    const children = Array.from(known.children);
    known.innerHTML = "";
    const tabs = document.createElement("div");
    tabs.className = "pro-subnav";
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", TABS[name] + " 分组");
    known.appendChild(tabs);
    defs.forEach((def) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pro-subtab";
      btn.dataset.subtab = def.id;
      btn.setAttribute("role", "tab");
      btn.innerHTML = icon(def.icon) + "<span>" + esc(def.label) + "</span>";
      tabs.appendChild(btn);
      const view = document.createElement("div");
      view.className = "pro-subview stack";
      view.dataset.subview = def.id;
      view.setAttribute("role", "tabpanel");
      view.setAttribute("aria-label", def.label);
      (def.sections || []).forEach((index) => { if (children[index]) view.appendChild(children[index]); });
      known.appendChild(view);
    });
    known.dataset.subviews = "1";
    applySubview(name);
  }

  async function loadTab(name) {
    const el = $("tab-" + name);
    if (!el) return;
    if (!el.dataset.loaded && !el.querySelector(".pro-known")) el.innerHTML = loadingMarkup();
    try {
      if (name === "overview") await loadOverview();
      else if (name === "monitor") await loadMonitor();
      else if (name === "files") await loadFiles(state.filePath);
      else if (name === "network") await loadNetwork();
      else if (name === "wifi") await loadWifi();
      else if (name === "hardware") await loadHardware();
      else if (name === "automation") await loadAutomation();
      else if (name === "system") await loadSystem();
      el.dataset.loaded = "1";
    } catch (err) {
      el.innerHTML = tabErrorMarkup(err.message || String(err));
      delete el.dataset.loaded;
    }
  }

  // ---- overview ------------------------------------------------------
  async function loadOverview() {
    const s = await api("/api/v2/status");
    state.status = s;
    updateHeader(s);
    renderOverview(s);
  }

  function renderOverview(s) {
    const sys = s.system || {};
    const cpu = Number((s.cpu && s.cpu.percent) || 0);
    const mem = Number((s.memory && s.memory.percent) || 0);
    const temp = s.temperature_c === null || s.temperature_c === undefined ? null : Number(s.temperature_c);
    const load = Array.isArray(s.load) ? s.load : [0, 0, 0];
    const ifaces = (s.interfaces || []).filter((i) => i.type !== "loopback" && i.type !== "other");
    const services = s.services || [];
    const running = services.filter((x) => x.running).length;
    const host = sys.hostname || "licheervnano";
    const os = sys.os || "Buildroot";
    const arch = sys.arch || "riscv64";
    const memHardware = Number(s.memory && s.memory.hardware_total) || Number(s.memory && s.memory.total) || 0;
    // The device-tree node can be slightly smaller than the chip (firmware reservations).
    const ram = memHardware ? Math.round(memHardware / 1024 / 1024 / 64) * 64 + " MB" : "";

    const disks = (s.disks || []).map((d) => {
      const pct = Math.max(0, Math.min(100, Number(d.percent) || 0));
      return '<div class="disk-line">' +
        '<div class="disk-title"><span>' + esc(d.label || "存储") + '</span><span class="disk-mount mono">' + esc(d.mount || "") + "</span></div>" +
        '<div class="disk-numbers"><span><strong>' + fmtBytes(d.used) + "</strong> / " + fmtBytes(d.total) +
        '</span><span class="disk-pct' + (pct >= 90 ? " danger" : pct >= 80 ? " warn" : "") + '">' + pct.toFixed(1) + "%</span></div>" +
        '<div class="bar' + (pct >= 90 ? " danger" : pct >= 80 ? " warn" : "") + '"><span style="width:' + Math.max(pct, 1) + '%"></span></div>' +
        '<div class="disk-foot">可用空间 ' + fmtBytes(d.free) + "</div></div>";
    }).join("") || '<div class="pro-empty">没有返回存储信息</div>';

    const miniNets = ifaces.map((i) => {
      const ip = (i.ipv4 && i.ipv4.length) ? i.ipv4.join(", ") : "未分配 IP";
      return '<div class="mini-net"><span class="net-dot' + (i.state === "up" ? " on" : "") + '"></span>' +
        '<span class="mini-name mono">' + esc(i.name) + '</span><span class="mini-ip' + (i.ipv4 && i.ipv4.length ? "" : " none") + '">' + esc(ip) + "</span></div>";
    }).join("") || '<div class="pro-empty">没有网络接口</div>';

    const chips = services.map((sv) => '<span class="pro-service-chip"><span class="pro-dot' +
      (sv.running ? "" : " off") + '"></span>' + esc(sv.name) + "</span>").join("");
    const quick = [
      ["monitor", "activity", "监控与日志"],
      ["files", "folder", "文件管理"],
      ["network", "network", "网络与诊断"],
      ["wifi", "wifi", "Wi‑Fi 配置"],
      ["hardware", "cpu", "外设控制"],
      ["automation", "calendar", "定时与服务"],
      ["system", "shield", "系统与安全", "security"],
      ["system", "upload", "备份与固件", "data"]
    ].map((q) => '<button class="pro-quick" data-goto="' + q[0] + '"' + (q[3] ? ' data-subview="' + q[3] + '"' : "") + ">" + icon(q[1]) +
      "<span>" + q[2] + "</span></button>").join("");

    $("tab-overview").innerHTML =
      '<section class="hero pro-known"><div class="hero-left">' +
        '<div class="hero-kicker"><span class="live-dot"></span>设备在线 · 运行正常</div>' +
        '<div class="hero-model">LicheeRV Nano</div>' +
        '<div class="hero-sub"><span class="mono">' + esc(host) + "</span> · " + esc(os) + "</div>" +
        '<div class="hero-tags"><span class="tag">' + esc(sys.board || "SG2002") + '</span><span class="tag">' +
          esc(arch) + '</span><span class="tag" title="板载物理内存；Linux 可用 ' + esc(fmtBytes(s.memory && s.memory.total)) + '">' + (ram ? "RAM " + esc(ram) : "RAM") + '</span><span class="tag pro-tag info">PRO 控制台</span></div>' +
      "</div>" +
      '<div class="hero-right"><div class="hero-label">已连续运行</div><div class="hero-uptime">' + fmtUptime(s.uptime) +
        '</div><div class="hero-label">内核 ' + esc(sys.kernel || "—") + "</div></div></section>" +
      '<div class="pro-metrics pro-known">' +
        metric("CPU 占用", Math.round(cpu) + "<small>%</small>", esc((s.cpu && s.cpu.cores) || 1) + " 核 · " + esc(arch), "accent") +
        metric("内存使用", Math.round(mem) + "<small>%</small>", "已用 " + fmtBytes(s.memory && s.memory.used) + " / Linux 可用 " + fmtBytes(s.memory && s.memory.total), "sky") +
        metric("SoC 温度", temp === null ? "—" : temp.toFixed(1) + "<small>°C</small>", "传感器 thermal_zone0", "warn") +
        metric("系统负载", Number(load[0] || 0).toFixed(2), "5 分钟 " + Number(load[1] || 0).toFixed(2) + " · 15 分钟 " + Number(load[2] || 0).toFixed(2), "good") +
      "</div>" +
      '<div class="pro-grid pro-known">' +
        '<section class="panel"><div class="panel-head"><div><h3>存储空间</h3><p>根文件系统与启动分区</p></div></div>' + disks + "</section>" +
        '<section class="panel"><div class="panel-head"><div><h3>网络接口</h3><p>USB / Wi‑Fi / 以太网</p></div>' +
          '<button class="btn ghost small" data-goto="network">查看全部 →</button></div>' +
          '<div class="mini-net-list">' + miniNets + "</div></section>" +
      "</div>" +
      '<section class="panel pro-known"><div class="panel-head"><div><h3>板载服务</h3><p>' +
        running + " / " + services.length + ' 个服务正在运行</p></div><button class="btn ghost small" data-goto="automation">服务管理 →</button></div>' +
        '<div class="pro-service-summary">' + (chips || '<span class="pro-muted">没有服务列表</span>') + "</div></section>" +
      '<section class="panel pro-known"><div class="panel-head"><div><h3>快捷入口</h3><p>监控、文件、网络、外设与系统维护</p></div></div>' +
        '<div class="pro-quick-grid">' + quick + "</div></section>";
  }

  // ---- monitor / logs / processes -----------------------------------
  async function loadMonitor() {
    const [mon, logs, procs] = await Promise.all([
      api("/api/v2/monitor?minutes=" + encodeURIComponent(state.monitorMinutes)),
      api("/api/v2/logs?name=" + encodeURIComponent(state.logName) + "&lines=" + encodeURIComponent(state.logLines)),
      api("/api/v2/processes")
    ]);
    state.monitor = mon;
    state.logs = logs;
    state.procs = procs;
    renderMonitor();
  }

  function sparkline(values, color) {
    const w = 600, h = 108, top = 8, bottom = 96;
    const raw = values.map((v) => Number(v));
    let last = 0;
    const nums = raw.map((v) => { if (Number.isFinite(v)) last = v; return last; });
    let max = Math.max.apply(null, nums.concat([1]));
    if (!Number.isFinite(max) || max <= 0) max = 1;
    const pts = nums.map((v, i) => {
      const x = nums.length <= 1 ? w / 2 : (i / (nums.length - 1)) * w;
      const y = bottom - Math.max(0, Math.min(max, v)) / max * (bottom - top);
      return x.toFixed(1) + "," + y.toFixed(1);
    });
    const line = pts.join(" ");
    const area = nums.length ? "0," + bottom + " " + line + " " + w + "," + bottom : "";
    return '<svg class="pro-chart-svg" viewBox="0 0 ' + w + " " + (h + 10) + '" preserveAspectRatio="none" role="img" aria-hidden="true">' +
      '<line x1="0" y1="' + bottom + '" x2="' + w + '" y2="' + bottom + '" stroke="rgba(148,190,220,.13)" stroke-width="1"></line>' +
      '<line x1="0" y1="' + ((top + bottom) / 2) + '" x2="' + w + '" y2="' + ((top + bottom) / 2) + '" stroke="rgba(148,190,220,.08)" stroke-width="1"></line>' +
      (nums.length ? '<polygon points="' + area + '" fill="' + color + '" fill-opacity=".12"></polygon>' +
        '<polyline points="' + line + '" fill="none" stroke="' + color + '" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></polyline>' : "") +
      "</svg>";
  }

  function chartCard(title, rawValues, color, formatter, suffix) {
    const nums = rawValues.map((v) => Number(v)).filter((v) => Number.isFinite(v));
    const last = nums.length ? nums[nums.length - 1] : 0;
    const peak = nums.length ? Math.max.apply(null, nums) : 0;
    const low = nums.length ? Math.min.apply(null, nums) : 0;
    const fmt = formatter || ((v) => v.toFixed(1) + (suffix || ""));
    return '<div class="pro-chart"><div class="pro-chart-head"><span class="pro-chart-name">' + title +
      '</span><span class="pro-chart-val">' + fmt(last) + "</span></div>" +
      sparkline(rawValues, color) +
      '<div class="pro-chart-foot"><span>最低 ' + fmt(low) + '</span><span>峰值 ' + fmt(peak) +
      '</span><span>最近 ' + rawValues.length + " 个采样</span></div></div>";
  }

  function renderMonitor() {
    const m = state.monitor || {};
    const points = m.points || [];
    const th = m.thresholds || { enabled: true, temp_c: 70, memory_percent: 90, load1: 3.5, disk_percent: 90 };
    const minutes = state.monitorMinutes;
    const rangeBtn = (n, label) => '<button type="button" class="btn' + (minutes === n ? " active" : "") +
      '" data-action="monitor-range" data-range="' + n + '">' + label + "</button>";
    const charts = points.length ?
      chartCard("CPU 占用", points.map((p) => p.cpu), "#2ee6c5", (v) => v.toFixed(1) + "%") +
      chartCard("内存占用", points.map((p) => p.mem), "#38bdf8", (v) => v.toFixed(1) + "%") +
      chartCard("SoC 温度", points.map((p) => p.temp), "#fbbf24", (v) => v.toFixed(1) + " °C") +
      chartCard("1 分钟负载", points.map((p) => p.load), "#a78bfa", (v) => v.toFixed(2)) +
      chartCard("根目录占用", points.map((p) => p.disk), "#34d399", (v) => v.toFixed(1) + "%") +
      chartCard("网络接收", points.map((p) => (Number(p.rx) || 0) / 1024), "#38bdf8", (v) => fmtBytes(v * 1024) + "/s") +
      chartCard("网络发送", points.map((p) => (Number(p.tx) || 0) / 1024), "#fb7185", (v) => fmtBytes(v * 1024) + "/s")
      : '<div class="pro-empty">还没有监控采样。后台每 5 秒采样一次，请稍后刷新。</div>';

    const active = (m.active_alerts || []).map((a) => '<div class="pro-alert-item"><strong>' + esc(a.label || a.metric) +
      '</strong> · ' + esc(a.value) + esc(a.unit || "") + ' <span class="pro-tag bad">超过阈值 ' + esc(a.threshold) +
      esc(a.unit || "") + "</span></div>").join("");
    const history = (m.alerts || []).slice(-12).reverse().map((a) => '<div class="pro-alert-item"><span class="time">' +
      fmtTime(a.time) + "</span> " + esc(a.message || "") + "</div>").join("");

    const logSelections = (state.logs && state.logs.sources || []).map((src) =>
      '<option value="' + esc(src.name) + '"' + (src.name === state.logName ? " selected" : "") + ">" + esc(src.label) + "</option>").join("");
    const lineOptions = [100, 200, 500, 1000].map((n) => '<option value="' + n + '"' + (Number(state.logLines) === n ? " selected" : "") + ">" + n + " 行</option>").join("");

    const procs = (state.procs && state.procs.processes) || [];
    const procRows = procs.slice(0, 70).map((p) =>
      "<tr><td class=\"mono\">" + p.pid + "</td><td>" + esc(p.name) + "</td><td class=\"mono\">" + esc(p.user) + "</td>" +
      '<td class="num">' + fmtBytes((p.rss_kb || 0) * 1024) + "</td><td class=\"pro-truncate\" title=\"" + esc(p.cmd || "") + "\">" + esc(shortText(p.cmd || "", 74)) + "</td>" +
      '<td><div class="pro-actions">' + (p.protected ? '<span class="pro-tag">受保护</span>' :
        '<button class="btn ghost small" data-action="kill-proc" data-pid="' + p.pid + '" data-name="' + esc(p.name) + '">结束</button>') + "</div></td></tr>").join("");

    $("tab-monitor").innerHTML = '<div class="pro-known">' +
      '<section class="panel"><div class="panel-head"><div><h3>资源历史</h3><p>后台每 5 秒采样；悬停查看峰值，数据保存在内存中。</p></div>' +
      '<div class="pro-range">' + rangeBtn(15, "15 分钟") + rangeBtn(60, "1 小时") + rangeBtn(180, "3 小时") + rangeBtn(720, "12 小时") + "</div></div>" +
      '<div class="pro-chart-grid">' + charts + "</div></section>" +

      '<section class="panel"><div class="panel-head"><div><h3>告警阈值与历史</h3><p>超过阈值会记录一次告警，并出现在 MQTT / Home Assistant 中。</p></div>' +
      (active ? '<button class="btn ghost small" data-action="alerts-clear">清除当前告警</button>' : "") + "</div>" +
      '<div class="pro-note ' + (active ? "warn" : "") + '" style="margin-bottom:12px">' + icon(active ? "bell" : "check") +
      "<p>" + (active ? "当前有 " + (m.active_alerts || []).length + " 项告警处于触发状态。" : "当前没有触发中的告警。") + "</p></div>" +
      '<div class="pro-alert-list" style="margin-bottom:14px">' + active + "</div>" +
      '<form class="pro-form cols-3" data-form="monitor">' +
        '<label class="pro-field"><span class="lbl">SoC 温度阈值 (°C)</span><input class="pro-input" id="monTemp" type="number" step="0.1" min="30" max="100" value="' + esc(th.temp_c) + '"></label>' +
        '<label class="pro-field"><span class="lbl">内存占用阈值 (%)</span><input class="pro-input" id="monMem" type="number" step="0.1" min="30" max="99.9" value="' + esc(th.memory_percent) + '"></label>' +
        '<label class="pro-field"><span class="lbl">1 分钟负载阈值</span><input class="pro-input" id="monLoad" type="number" step="0.1" min="0.1" max="50" value="' + esc(th.load1) + '"></label>' +
        '<label class="pro-field"><span class="lbl">根目录占用阈值 (%)</span><input class="pro-input" id="monDisk" type="number" step="1" min="30" max="99" value="' + esc(th.disk_percent) + '"></label>' +
        '<div class="pro-field"><span class="lbl">状态</span><label class="pro-check"><input type="checkbox" id="monEnabled"' + (th.enabled ? " checked" : "") + ">启用阈值告警</label></div>" +
        '<div class="pro-form-actions"><button class="btn primary" type="submit">' + icon("check") + "保存阈值</button></div>" +
      "</form>" +
      (history ? '<h3 style="margin:19px 0 8px;font-size:13px;color:var(--text-2)">最近告警</h3><div class="pro-alert-list">' + history + "</div>" : "") +
      "</section>" +

      '<section class="panel"><div class="panel-head"><div><h3>日志查看</h3><p>当前：' + esc(state.logs && state.logs.label || "") + "</p></div></div>" +
      '<form class="pro-toolbar" data-form="logs" style="margin-bottom:10px">' +
        '<label class="pro-field"><span class="lbl">日志来源</span><select id="logSource">' + logSelections + "</select></label>" +
        '<label class="pro-field"><span class="lbl">显示行数</span><select id="logLines">' + lineOptions + "</select></label>" +
        '<div class="pro-field"><span class="lbl">&nbsp;</span><button class="btn secondary" type="submit">' + icon("refresh") + "读取日志</button></div>" +
      "</form>" +
      '<pre class="pro-raw log" id="logText">' + esc(state.logs && state.logs.text || "") + "</pre></section>" +

      '<section class="panel"><div class="panel-head"><div><h3>进程管理</h3><p>' + esc(state.procs && state.procs.count || 0) + " 个进程 · 按内存占用排序（最多显示 70 个）</p></div>" +
      '<button class="btn ghost small" data-action="proc-refresh">' + icon("refresh") + "刷新</button></div>" +
      '<div class="pro-table-wrap"><table class="pro-table"><thead><tr><th>PID</th><th>名称</th><th>用户</th><th class="num">内存</th><th>命令行</th><th>操作</th></tr></thead><tbody>' +
      procRows + "</tbody></table></div></section></div>";
    decorateSubviews("monitor");
  }

  // ---- files ---------------------------------------------------------
  function renderFiles() {
    const d = state.files;
    if (!d) return;
    const rows = (d.entries || []).map((e) => {
      const isDir = e.type === "dir";
      const typeIcon = isDir ? "folder" : "file";
      const actions = '<div class="pro-actions">' +
        (isDir
          ? '<button class="btn ghost small" data-action="file-open" data-kind="dir" data-path="' + esc(e.path) + '">打开</button>'
          : '<button class="btn ghost small" data-action="file-open" data-kind="file" data-path="' + esc(e.path) + '">查看</button>' +
            '<button class="btn ghost small" data-action="file-edit" data-path="' + esc(e.path) + '">编辑</button>' +
            '<a class="btn ghost small" href="/api/v2/files/download?path=' + encodeURIComponent(e.path) + '">下载</a>') +
        '<button class="btn ghost small" data-action="file-rename" data-path="' + esc(e.path) + '" data-name="' + esc(e.name) + '">改名</button>' +
        '<button class="btn danger small" data-action="file-delete" data-path="' + esc(e.path) + '" data-kind="' + esc(e.type) + '">删除</button></div>';
      return '<tr><td><button class="pro-file-name' + (isDir ? " dir" : "") + '" data-action="file-open" data-kind="' + esc(e.type) + '" data-path="' + esc(e.path) + '">' +
        icon(typeIcon) + esc(e.name) + (e.target ? ' <span class="pro-muted">→ ' + esc(e.target) + "</span>" : "") + "</button></td>" +
        '<td class="num">' + (isDir ? "—" : fmtBytes(e.size)) + '</td><td class="num">' + (e.mtime ? fmtTime(e.mtime) : "—") +
        (e.protected ? ' <span class="pro-tag warn">受保护</span>' : "") + "</td>" + "<td>" + actions + "</td></tr>";
    }).join("");
    const roots = (d.roots || []).map((r) => '<button class="btn ghost small" data-action="file-open" data-kind="dir" data-path="' +
      esc(r.path) + '">' + esc(r.name || r.path) + "</button>").join("");

    $("tab-files").innerHTML = '<div class="pro-known">' +
      '<div class="pro-note">' + icon("folder") + "<p>可管理 <b>/boot</b>、<b>/root</b>、<b>/opt</b>。删除、写文件会直接修改开发板；编辑系统关键文件前建议先创建快照或备份。</p></div>" +
      '<section class="panel"><div class="panel-head"><div><h3>文件管理</h3><p>' + esc(d.note || "") + "</p></div></div>" +
      '<div class="pro-toolbar" style="margin-bottom:10px">' + roots +
        '<form class="pro-toolbar" data-form="file-goto" style="flex:1 1 260px">' +
          '<input id="filePathInput" class="pro-input pro-path-current" type="text" value="' + esc(d.path) + '" aria-label="目录路径">' +
          '<button class="btn secondary small" type="submit">前往</button></form>' +
        (d.parent ? '<button class="btn ghost small" data-action="file-open" data-kind="dir" data-path="' + esc(d.parent) + '">↑ 上一级</button>' : "") +
      "</div>" +
      '<div class="pro-pathbar"><span class="pro-muted">当前：</span><span class="pro-path-current">' + esc(d.path) + "</span>" +
        '<span class="pro-tag ' + (d.writable ? "ok" : "warn") + '">' + (d.writable ? "可写" : "只读") + "</span></div>" +
      '<div class="pro-toolbar" style="margin:12px 0">' +
        '<button class="btn secondary small" data-action="file-newdir">' + icon("folder") + "新建文件夹</button>" +
        '<button class="btn secondary small" data-action="file-newfile">' + icon("file") + "新建文件</button>" +
        '<div class="spacer"></div><span class="pro-muted">文件按名称排序</span></div>' +
      '<div class="pro-table-wrap"><table class="pro-table"><thead><tr><th>名称</th><th class="num">大小</th><th class="num">修改时间</th><th>操作</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="4"><div class="pro-empty">这个文件夹是空的</div></td></tr>') + "</tbody></table></div>" +
      '<div class="pro-toolbar" style="margin-top:14px;align-items:flex-end">' +
        '<label class="pro-field"><span class="lbl">上传文件到当前目录（单文件最大 40 MiB）</span><input id="fileUpload" type="file"></label>' +
        '<button class="btn primary small" data-action="file-upload">' + icon("upload") + "上传</button>" +
      "</div>" +
      '<div class="pro-progress" id="fileUploadProgress"><span></span></div>' +
      "</section></div>";
  }

  async function loadFiles(path) {
    const data = await api("/api/v2/files?path=" + encodeURIComponent(path || state.filePath || "/root"));
    state.files = data;
    state.filePath = data.path;
    renderFiles();
  }

  async function openFilePreview(path) {
    const d = await api("/api/v2/files/read?path=" + encodeURIComponent(path));
    showModal({
      icon: "file", title: d.path, sub: fmtBytes(d.size) + (d.mtime ? " · " + fmtTime(d.mtime) : ""),
      body: '<pre class="pro-raw log" style="max-height:55vh">' + esc(d.content) + "</pre>",
      confirmLabel: "关闭", cancelLabel: null, onConfirm: () => {}
    });
  }

  async function openFileEdit(path) {
    const d = await api("/api/v2/files/read?path=" + encodeURIComponent(path));
    showModal({
      icon: "edit", title: "编辑文件", sub: d.path + " · " + fmtBytes(d.size),
      body: '<textarea id="fileEditArea" class="pro-input pro-editor" spellcheck="false"></textarea>',
      confirmLabel: "保存文件",
      onConfirm: async () => {
        const res = await api("/api/v2/files/save", { method: "POST", body: { path: d.path, content: $("fileEditArea").value, encoding: d.encoding } });
        toast(res.message || "文件已保存");
        await loadFiles(state.filePath);
      }
    });
    $("fileEditArea").value = d.content;
  }

  function openFileNewDir() {
    showModal({
      icon: "folder", title: "新建文件夹", sub: "在 " + state.files.path + " 中创建",
      body: '<label class="pro-field"><span class="lbl">文件夹名称</span><input id="fileNewName" class="pro-input" placeholder="例如 backups"></label>',
      confirmLabel: "创建",
      onConfirm: async () => {
        const res = await api("/api/v2/files/mkdir", { method: "POST", body: { path: state.files.path, name: $("fileNewName").value.trim() } });
        toast(res.message || "已创建"); await loadFiles(state.filePath);
      }
    });
    $("fileNewName").focus();
  }

  function openFileNewFile() {
    showModal({
      icon: "file", title: "新建文件", sub: "在 " + state.files.path + " 中创建文本文件",
      body: '<label class="pro-field"><span class="lbl">文件名</span><input id="fileNewName" class="pro-input" placeholder="例如 notes.txt"></label>' +
        '<label class="pro-field" style="margin-top:10px"><span class="lbl">内容（可留空）</span><textarea id="fileNewContent" class="pro-input pro-editor" style="min-height:180px"></textarea></label>',
      confirmLabel: "创建",
      onConfirm: async () => {
        const res = await api("/api/v2/files/create", { method: "POST", body: { path: state.files.path, name: $("fileNewName").value.trim(), content: $("fileNewContent").value } });
        toast(res.message || "已创建"); await loadFiles(state.filePath);
      }
    });
    $("fileNewName").focus();
  }

  async function openFileRename(path, name) {
    const next = await askText({ icon: "edit", title: "重命名", sub: path, label: "新名称", value: name, confirmLabel: "重命名" });
    if (next === null) return;
    if (!next) { toast("名称不能为空", "error"); return; }
    const res = await api("/api/v2/files/rename", { method: "POST", body: { path: path, to: next } });
    toast(res.message || "已重命名"); await loadFiles(state.filePath);
  }

  async function deleteFile(path, kind) {
    const isDir = kind === "dir";
    const yes = await confirmDialog({
      icon: "trash", title: isDir ? "删除文件夹" : "删除文件", sub: path,
      body: isDir ? '<div class="pro-note danger">' + icon("x") + "<p>将递归删除整个文件夹及其全部内容，无法撤销。</p></div>" : "",
      confirmLabel: "删除", danger: true
    });
    if (!yes) return;
    const res = await api("/api/v2/files/delete", { method: "POST", body: { path: path, recursive: isDir } });
    toast(res.message || "已删除"); await loadFiles(state.filePath);
  }

  async function uploadFileFrom(btn) {
    const input = $("fileUpload");
    const file = input && input.files && input.files[0];
    if (!file) { toast("请先选择文件", "error"); return; }
    const bar = $("fileUploadProgress") && $("fileUploadProgress").firstElementChild;
    await withBusy(btn, async () => {
      try {
        const res = await uploadRaw("/api/v2/files/upload?dir=" + encodeURIComponent(state.files.path) + "&name=" + encodeURIComponent(file.name), file,
          (loaded, total) => { if (bar) bar.style.width = Math.round(loaded / total * 100) + "%"; });
        toast(res.message || "上传完成");
        await loadFiles(state.filePath);
      } catch (err) { toast(err.message, "error"); }
    });
  }

  // ---- network / usb / diagnostics ----------------------------------
  async function loadNetwork() {
    const [st, usb] = await Promise.all([api("/api/v2/status"), api("/api/v2/usb")]);
    state.status = st; state.usb = usb; updateHeader(st);
    renderNetwork();
  }

  function diagResultMarkup() {
    const r = state.diagResult;
    if (!r) return '<div class="pro-empty">填写目标后运行诊断，结果会显示在这里。</div>';
    let meta = "";
    if (r.action === "port") meta = "端口 " + esc(r.port || "") + " · " + (r.reachable ? "可达" : "不可达") +
      (r.ms !== undefined && r.ms !== null ? " · " + esc(r.ms) + " ms" : "");
    else meta = "耗时 " + (r.elapsed !== undefined ? Number(r.elapsed).toFixed(2) + " 秒" : "—") +
      (r.rc !== undefined ? " · 退出码 " + esc(r.rc) : "");
    return '<div class="pro-chips" style="margin-bottom:8px"><span class="pro-tag info">' + esc(r.action || "") + " " +
      esc(r.host || "") + '</span><span class="pro-tag ' + (r.ok ? "ok" : "bad") + '">' + meta + "</span></div>" +
      (r.error ? '<div class="pro-note danger" style="margin-bottom:8px">' + icon("x") + "<p>" + esc(r.error) + "</p></div>" : "") +
      (r.output ? '<pre class="pro-raw log">' + esc(r.output) + "</pre>" : "");
  }

  function renderNetwork() {
    const s = state.status; const u = state.usb;
    if (!s || !u) return;
    const ifaces = (s.interfaces || []).filter((i) => i.type !== "loopback" && i.type !== "other");
    const cards = ifaces.map((i) => {
      const ips = i.ipv4 || [];
      const mainIp = ips.length ? esc(ips.join(", ")) : '<span class="pro-muted">未分配 IPv4</span>';
      return '<div class="pro-metric"><div class="k">' + icon("network") + esc(i.name) + " " +
        '<span class="pro-tag ' + (i.state === "up" ? "ok" : "") + '">' + esc(i.state || "down") + "</span> " +
        '<span class="pro-tag">' + esc(i.type || "") + "</span></div>" +
        '<div class="v" style="font-size:17px">' + mainIp + "</div>" +
        '<div class="s">' + (ips.length > 1 ? "其他地址：" + esc(ips.slice(1).join(", ")) + "<br>" : "") +
        "MAC " + esc(i.mac || "—") + "<br>RX " + fmtBytes(i.rx_bytes) + " · TX " + fmtBytes(i.tx_bytes) + "</div></div>";
    }).join("") || '<div class="pro-empty">没有网络接口</div>';
    const d = state.diagForm;
    const options = [["ping", "Ping（4 次）"], ["dns", "DNS 解析（nslookup）"], ["traceroute", "Traceroute 路由跟踪"], ["port", "TCP 端口探测"], ["route", "路由表"], ["arp", "ARP 邻居表"]]
      .map((x) => '<option value="' + x[0] + '"' + (d.action === x[0] ? " selected" : "") + ">" + x[1] + "</option>").join("");
    const host = esc((s.system && s.system.hostname) || "");

    $("tab-network").innerHTML = '<div class="pro-known">' +
      '<section class="panel"><div class="panel-head"><div><h3>网络接口</h3><p>对 USB 虚拟网卡、以太网和 Wi‑Fi 的实时概览</p></div>' +
        '<button class="btn ghost small" data-action="network-refresh">' + icon("refresh") + "刷新</button></div>" +
        '<div class="pro-metrics">' + cards + "</div></section>" +
      '<div class="pro-grid">' +
        '<section class="panel"><div class="panel-head"><div><h3>主机名</h3><p>修改 /etc/hostname 与 127.0.1.1 的对应关系</p></div></div>' +
          '<form class="pro-form" data-form="hostname">' +
            '<label class="pro-field"><span class="lbl">主机名（小写字母、数字、连字符）</span>' +
            '<input class="pro-input" id="hostnameInput" maxlength="63" value="' + host + '"></label>' +
            '<div class="pro-form-actions"><button class="btn primary" type="submit">' + icon("check") + "保存主机名</button>" +
            '<span class="pro-muted small">当前 ' + esc(host) + '；修改后 mDNS 名称可能需要重启 avahi。</span></div>' +
          "</form></section>" +
        '<section class="panel"><div class="panel-head"><div><h3>USB 网络（Gadget）</h3><p>通过 USB 线提供 RNDIS / NCM 虚拟网卡，设置重启后生效。</p></div></div>' +
          '<form class="pro-form cols-2" data-form="usb">' +
            '<label class="pro-check"><input type="checkbox" id="usbDev"' + (u.flags.usb_dev ? " checked" : "") + ">启用 USB 网络总开关（usb.dev）</label>" +
            '<label class="pro-check"><input type="checkbox" id="usbRndis"' + (u.flags.rndis ? " checked" : "") + ">RNDIS（Windows 常用 usb0）</label>" +
            '<label class="pro-check"><input type="checkbox" id="usbNcm"' + (u.flags.ncm ? " checked" : "") + ">NCM（usb1 / 部分系统）</label>" +
            '<label class="pro-check"><input type="checkbox" id="usbRndisNoDhcp"' + (u.rndis.nodhcpd ? " checked" : "") + ">usb0 关闭内置 DHCP 服务</label>" +
            '<label class="pro-check"><input type="checkbox" id="usbNcmNoDhcp"' + (u.ncm.nodhcpd ? " checked" : "") + ">usb1 关闭内置 DHCP 服务</label>" +
            '<span></span>' +
            '<label class="pro-field"><span class="lbl">RNDIS 网段（x.y.z，留空自动）</span><input class="pro-input" id="usbRndisPrefix" value="' + esc(u.rndis.prefix || "") + '" placeholder="留空自动"></label>' +
            '<label class="pro-field"><span class="lbl">NCM 网段（x.y.z，留空自动）</span><input class="pro-input" id="usbNcmPrefix" value="' + esc(u.ncm.prefix || "") + '" placeholder="留空自动"></label>' +
            '<label class="pro-field"><span class="lbl">RNDIS MAC（可留空）</span><input class="pro-input" id="usbRndisMac" value="' + esc(u.rndis.mac || "") + '" placeholder="aa:bb:cc:dd:ee:ff"></label>' +
            '<label class="pro-field"><span class="lbl">NCM MAC（可留空）</span><input class="pro-input" id="usbNcmMac" value="' + esc(u.ncm.mac || "") + '" placeholder="aa:bb:cc:dd:ee:ff"></label>' +
            '<div class="pro-form-actions span-all"><button class="btn primary" type="submit">' + icon("check") + "保存 USB 设置（重启生效）</button></div>" +
          "</form>" +
          '<div class="pro-note warn" style="margin-top:12px">' + icon("bell") + "<p>" + esc(u.note || "USB 网络设置保存后重启生效。") +
          "<br>当前生效网段：usb0 " + esc(u.effective_prefixes && u.effective_prefixes.usb0 || "—") + " · usb1 " + esc(u.effective_prefixes && u.effective_prefixes.usb1 || "—") + "</p></div>" +
        "</section>" +
      "</div>" +
      '<section class="panel"><div class="panel-head"><div><h3>网络诊断</h3><p>从开发板发起 ping、DNS、路由跟踪和端口探测</p></div></div>' +
        '<form class="pro-form cols-3" data-form="diag">' +
          '<label class="pro-field"><span class="lbl">诊断类型</span><select class="pro-input" id="diagAction">' + options + "</select></label>" +
          '<label class="pro-field"><span class="lbl">目标主机 / 域名</span><input class="pro-input" id="diagHost" value="' + esc(d.host) + '" placeholder="例如 example.com 或 1.1.1.1"></label>' +
          '<label class="pro-field"><span class="lbl">TCP 端口（仅 port）</span><input class="pro-input" id="diagPort" type="number" min="1" max="65535" value="' + esc(d.port) + '"></label>' +
          '<label class="pro-field"><span class="lbl">最大跳数（仅 traceroute）</span><input class="pro-input" id="diagHops" type="number" min="1" max="20" value="' + esc(d.hops) + '"></label>' +
          '<div class="pro-form-actions"><button class="btn primary" type="submit">' + icon("activity") + "运行诊断</button></div>" +
        "</form>" +
        '<div id="diagResult" style="margin-top:12px">' + diagResultMarkup() + "</div>" +
        '<div class="pro-note" style="margin-top:12px">' + icon("shield") + "<p>路由表和 ARP 表不需要目标；其余诊断需要有效的主机名或 IP。诊断在开发板端执行，部分操作可能耗时数秒。</p></div>" +
      "</section></div>";
  }

  // ---- Wi-Fi ---------------------------------------------------------
  async function loadWifi() {
    const data = await api("/api/v2/wifi");
    state.wifi = data;
    renderWifi();
  }

  function wifiNetworksMarkup() {
    if (state.wifiNetworks === null) return '<div class="pro-empty">点击“扫描附近网络”查看周围 2.4 GHz 热点。</div>';
    if (!state.wifiNetworks.length) return '<div class="pro-empty">没有扫描到网络</div>';
    return state.wifiNetworks.map((n, idx) => {
      const secure = n.secure !== false && n.secure !== undefined && n.secure !== 0;
      const freq = Number(n.freq || n.frequency || 0);
      const band = freq >= 5000 ? "5 GHz" : (freq ? "2.4 GHz" : "");
      return '<button class="pro-net" data-action="wifi-pick" data-index="' + idx + '">' + icon("wifi", "nic") +
        '<span class="name">' + esc(n.ssid) + (band ? " · " + band : "") + " · " + (secure ? "加密网络" : "开放网络") +
        '</span><span class="sig">' + esc(n.signal) + " dBm</span></button>";
    }).join("");
  }

  function renderWifi() {
    const d = state.wifi; if (!d) return;
    const w = d.wifi || {};
    const connected = !!w.connected;
    const profiles = d.profiles || [];
    const staticCfg = d.static || { enabled: false, address: "", prefix: 24, gateway: "", dns: "" };
    const ap = d.ap || {};
    const mode = ["station", "ap", "off"].includes(d.mode) ? d.mode : "off";
    const modeLabel = { station: "STA 客户端", ap: "AP 热点", off: "已关闭", monitor: "监听" }[d.mode] || d.mode || "未知";
    const stateLine = connected ? "已连接到 " + esc(w.ssid || "") : (w.state || w.mode || "未连接");

    const profRows = profiles.map((p) =>
      "<tr><td>" + (p.enabled ? '<span class="pro-tag ok">已启用</span>' : '<span class="pro-tag">已停用</span>') + "</td>" +
      '<td class="mono">' + esc(p.ssid) + "</td><td class=\"num\">" + esc(p.priority) + "</td>" +
      "<td>" + (p.password ? '<span class="pro-secret">••••••••</span>' : '<span class="pro-muted">开放网络</span>') + "</td>" +
      '<td><div class="pro-actions">' +
        '<button class="btn primary small" data-action="wifi-apply" data-id="' + esc(p.id) + '">连接 / 应用</button>' +
        '<button class="btn ghost small" data-action="wifi-edit" data-id="' + esc(p.id) + '">编辑</button>' +
        '<button class="btn danger small" data-action="wifi-delete" data-id="' + esc(p.id) + '">删除</button>' +
      "</div></td></tr>").join("");

    $("tab-wifi").innerHTML = '<div class="pro-known">' +
      '<div class="pro-wifi-banner"><div class="glyph">' + icon("wifi") + "</div><div class=\"pro-wifi-main\">" +
        '<div class="kicker">Wi‑Fi · ' + esc(modeLabel) + " · " + (connected ? "已连接" : "未连接") + "</div>" +
        '<div class="ssid">' + (connected ? esc(w.ssid || "") : "未连接") + "</div>" +
        '<div class="sub">' + stateLine + (w.configured_ssid ? " · 已配置 " + esc(w.configured_ssid) : "") + "</div></div>" +
        (connected ? '<div class="pro-chips"><span class="pro-tag ok">RX/TX ' + esc(w.bitrate || "—") + '</span><span class="pro-tag info">' + esc(w.signal || "—") + " dBm</span></div>" : "") + "</div>" +
      '<div class="pro-grid">' +
        '<section class="panel"><div class="panel-head"><div><h3>已保存的 Wi‑Fi 配置</h3><p>按优先级尝试连接（越高的先尝试）；密码保存在开发板本地。</p></div>' +
          '<button class="btn primary small" data-action="wifi-add">' + icon("plus") + "添加网络</button></div>" +
          (profiles.length ? '<div class="pro-table-wrap"><table class="pro-table"><thead><tr><th>状态</th><th>SSID</th><th class="num">优先级</th><th>密码</th><th>操作</th></tr></thead><tbody>' + profRows + "</tbody></table></div>" :
            '<div class="pro-empty">还没有保存的网络配置。扫描附近网络，或在下方手动填写 SSID。</div>') +
          '<div class="pro-wifi-banner" style="margin-top:12px;padding:10px 12px"><div class="glyph">' + icon("wifi") + '</div><div class="pro-wifi-main"><div class="kicker">快速手动连接</div>' +
            '<form class="pro-toolbar" id="wifiQuickForm" style="margin-top:6px">' +
              '<input class="pro-input" id="wifiQuickSsid" placeholder="手动输入热点名称（SSID）" style="flex:1 1 190px">' +
              '<input class="pro-input" id="wifiQuickPass" type="password" placeholder="密码（开放网络留空）" style="flex:1 1 190px">' +
              '<button class="btn secondary small" type="button" data-action="wifi-quick-connect">' + icon("wifi") + "连接</button>" +
            "</form></div></div></section>" +
        '<section class="panel"><div class="panel-head"><div><h3>附近的网络</h3><p>扫描附近 2.4 GHz / 5 GHz Wi‑Fi 热点</p></div>' +
          '<button class="btn secondary small" data-action="wifi-scan">' + icon("refresh") + "扫描附近网络</button></div>" +
          '<div id="wifiNetworks" class="pro-net-list">' + wifiNetworksMarkup() + "</div></section>" +
      "</div>" +

      '<div class="pro-grid">' +
        '<section class="panel"><div class="panel-head"><div><h3>Wi‑Fi 模式</h3><p>切换客户端、板载热点或关闭 Wi‑Fi；切换会重启无线服务。</p></div></div>' +
          '<form class="pro-form" data-form="wifi-mode">' +
            '<label class="pro-field"><span class="lbl">当前 / 目标模式</span><select class="pro-input" id="wifiMode">' +
              '<option value="station"' + (mode === "station" ? " selected" : "") + ">客户端 STA（连接路由器）</option>" +
              '<option value="ap"' + (mode === "ap" ? " selected" : "") + ">热点 AP（开发板创建热点）</option>" +
              '<option value="off"' + (mode === "off" ? " selected" : "") + ">关闭 Wi‑Fi</option>" +
            "</select></label>" +
            '<div class="pro-note warn">' + icon("bell") + "<p>当前实际模式：" + esc(modeLabel) + "。切换到 AP 需要填写热点名称、至少 8 位密码和网段前缀；将从 DHCP 分配 " + esc((ap.ip_prefix || "192.168.50") + ".x") + " 地址。通过 Wi‑Fi 访问控制台时可能短暂断开。</p></div>" +
            '<div class="pro-field"><span class="lbl">AP 热点名称（SSID）</span><input class="pro-input" id="wifiApSsid" maxlength="32" value="' + esc(ap.ssid || "") + '" placeholder="例如 LicheeRV-Nano-AP"></div>' +
            '<label class="pro-field"><span class="lbl">AP 热点密码（至少 8 位）</span><input class="pro-input" id="wifiApPass" type="password" autocomplete="new-password" placeholder="仅 AP 模式需要"></label>' +
            '<label class="pro-field"><span class="lbl">AP 网段前缀（x.y.z）</span><input class="pro-input" id="wifiApPrefix" value="' + esc(ap.ip_prefix || "192.168.50") + '" placeholder="192.168.50"></label>' +
            '<div class="pro-form-actions"><button class="btn primary" type="submit">' + icon("check") + "切换 / 保存模式</button></div>" +
          "</form></section>" +
        '<section class="panel"><div class="panel-head"><div><h3>静态 IP（STA 模式）</h3><p>未启用时使用 DHCP。设置会写入配置并在重启 Wi‑Fi 后生效。</p></div></div>' +
          '<form class="pro-form cols-2" data-form="wifi-static">' +
            '<label class="pro-check span-all"><input type="checkbox" id="wifiStaticEnabled"' + (staticCfg.enabled ? " checked" : "") + ">启用静态 IPv4</label>" +
            '<label class="pro-field"><span class="lbl">IP 地址</span><input class="pro-input" id="wifiStaticAddress" value="' + esc(staticCfg.address || "") + '" placeholder="例如 192.168.1.50"></label>' +
            '<label class="pro-field"><span class="lbl">子网前缀（1–32，常用 24）</span><input class="pro-input" id="wifiStaticPrefix" type="number" min="1" max="32" value="' + esc(staticCfg.prefix || 24) + '"></label>' +
            '<label class="pro-field"><span class="lbl">网关</span><input class="pro-input" id="wifiStaticGateway" value="' + esc(staticCfg.gateway || "") + '" placeholder="例如 192.168.1.1"></label>' +
            '<label class="pro-field"><span class="lbl">DNS（逗号分隔，可留空）</span><input class="pro-input" id="wifiStaticDns" value="' + esc(staticCfg.dns || "") + '" placeholder="例如 223.5.5.5,1.1.1.1"></label>' +
            '<div class="pro-form-actions span-all"><button class="btn primary" type="submit">' + icon("check") + "保存静态 IP</button></div>" +
          "</form></section>" +
      "</div></div>";
  }

  function openWifiProfileModal(existing, presetSsid) {
    const p = existing || { ssid: presetSsid || "", password: "", priority: 10, enabled: true };
    const isNew = !existing;
    showModal({
      icon: "wifi", title: isNew ? "添加 Wi‑Fi 配置" : "编辑 Wi‑Fi 配置", sub: isNew ? "保存后可在列表中点击“连接 / 应用”" : p.ssid,
      body: '<div class="pro-form cols-2">' +
        '<label class="pro-field span-all"><span class="lbl">SSID（热点名称）</span><input class="pro-input" id="wifiProfileSsid" maxlength="32" value="' + esc(p.ssid || "") + '"></label>' +
        '<label class="pro-field span-all"><span class="lbl">密码（开放网络留空）</span><input class="pro-input" id="wifiProfilePass" type="password" autocomplete="new-password" value="' + esc(p.password || "") + '" placeholder="8–63 位个人网络密码；开放网络留空"></label>' +
        '<label class="pro-field"><span class="lbl">优先级（越大越先尝试）</span><input class="pro-input" id="wifiProfilePriority" type="number" min="0" max="1000" value="' + esc(p.priority === undefined ? 10 : p.priority) + '"></label>' +
        '<div class="pro-field"><span class="lbl">选项</span><label class="pro-check"><input type="checkbox" id="wifiProfileEnabled"' + (p.enabled !== false ? " checked" : "") + ">启用此配置</label>" +
        '<label class="pro-check"><input type="checkbox" id="wifiProfileApply">保存后立即连接</label></div></div>',
      confirmLabel: "保存配置",
      onConfirm: async () => {
        const payload = { ssid: $("wifiProfileSsid").value.trim(), password: $("wifiProfilePass").value,
          priority: Number($("wifiProfilePriority").value), enabled: $("wifiProfileEnabled").checked,
          apply: $("wifiProfileApply").checked };
        if (!isNew) payload.id = p.id;
        const res = await api("/api/v2/wifi/profile/save", { method: "POST", body: payload });
        toast(res.message || "Wi‑Fi 配置已保存");
        await loadWifi();
      }
    });
  }

  // ---- hardware ------------------------------------------------------
  async function loadHardware() {
    const d = await api("/api/v2/hardware");
    state.hw = d;
    renderHardware();
  }

  function hwResultMarkup() {
    const r = state.hwResult; if (!r) return "";
    const parts = [];
    if (r.message) parts.push('<p style="margin:0 0 8px">' + esc(r.message) + "</p>");
    if (r.meta) parts.push('<div class="pro-muted small" style="margin-bottom:8px">' + esc(r.meta) + "</div>");
    if (r.note) parts.push('<div class="pro-note" style="margin-bottom:8px">' + icon("bell") + "<p>" + esc(r.note) + "</p></div>");
    if (r.output) parts.push('<pre class="pro-raw log">' + esc(r.output) + "</pre>");
    return '<section class="panel"><div class="panel-head"><div><h3>最近一次操作结果</h3><p>' + esc(r.title || "") + '</p></div>' +
      '<button class="btn ghost small" data-action="hw-clear">' + icon("x") + "清除</button></div>" + parts.join("") + "</section>";
  }

  function renderHardware() {
    const h = state.hw; if (!h) return;
    const bt = h.bluetooth || {}; const led = h.led || {}; const audio = h.audio || {}; const caps = h.capabilities || {}; const npu = h.npu || {};
    const devices = (bt.devices || []).map((d) => '<div class="pro-alert-item"><span class="mono">' + esc(d.address) +
      '</span> · ' + esc(d.name || "未命名设备") + "</div>").join("") || '<div class="pro-empty">尚未发现蓝牙设备</div>';
    const triggers = (led.triggers || []).slice();
    if (!triggers.includes("none")) triggers.push("none");
    const trigOpts = triggers.map((t) => '<option value="' + esc(t) + '"' + (t === (led.trigger || "none") ? " selected" : "") + ">" + esc(t) + "</option>").join("");
    const audioUrl = state.hwAudioUrl || (audio.recording_ready ? "/api/v2/hardware/record.wav" : "");

    $("tab-hardware").innerHTML = '<div class="pro-known">' +
      '<div class="pro-metrics">' +
        metric("蓝牙", bt.available ? (bt.powered ? "已开启" : "已关闭") : "不可用", esc(bt.address || "无控制器"), bt.powered ? "sky" : "") +
        metric("LED", led.available ? esc(led.brightness + " / " + led.max_brightness) : "不可用", "触发器：" + esc(led.trigger || "—"), "warn") +
        metric("音频", audio.available ? "可用" : "不可用", (audio.playback ? "播放 " : "") + (audio.capture ? " · 录音" : "") + (audio.ffmpeg ? " · ffmpeg" : ""), "good") +
        metric("NPU", caps.npu ? "已检测" : "未检测", esc(npu.binary ? "nn_yolov5 可用" : "示例程序未找到"), "accent") +
      "</div>" +
      '<div class="pro-chips">' + ["camera:摄像头", "display:显示输出", "npu:NPU 加速器", "input:按键输入"].map((x) => {
        const k = x.split(":")[0]; const label = x.split(":")[1];
        return '<span class="pro-tag ' + (caps[k] ? "ok" : "warn") + '">' + label + "：" + (caps[k] ? "已检测" : "未检测") + "</span>";
      }).join("") + "</div>" +
      '<div class="pro-note warn">' + icon("bell") + "<p>" + esc(h.note || "") +
      (caps.camera ? "" : "<br>当前固件未检测到摄像头或显示设备：拍照 / 视频 / MJPEG 与屏幕展示无法使用。") + "</p></div></div>" +

      hwResultMarkup() +
      '<div class="pro-grid pro-known">' +
        '<section class="panel"><div class="panel-head"><div><h3>蓝牙</h3><p>' + (bt.available ? (bt.powered ? "控制器已开启 · " + esc(bt.address || "") : "控制器当前关闭") : "没有找到蓝牙控制器") + "</p></div></div>" +
          (bt.available ?
            '<div class="pro-btn-row" style="margin-bottom:10px">' +
              (bt.powered ? '<button class="btn secondary" data-action="hw" data-kind="bt_down">' + icon("x") + "关闭蓝牙</button>" +
                '<button class="btn primary" data-action="hw" data-kind="bt_scan">' + icon("activity") + "扫描附近设备（约 7 秒）</button>"
                : '<button class="btn primary" data-action="hw" data-kind="bt_up">' + icon("check") + "开启蓝牙</button>") +
            "</div>" +
            '<div class="pro-toolbar" style="margin-bottom:10px"><input id="btAddressInput" class="pro-input" placeholder="AA:BB:CC:DD:EE:FF" style="flex:1 1 180px">' +
              '<button class="btn secondary small" data-action="hw" data-kind="bt_connect">' + icon("network") + "连接设备</button></div>" +
            '<div class="pro-alert-list">' + devices + "</div>"
            : '<div class="pro-empty">蓝牙控制器不可用</div>') + "</section>" +

        '<section class="panel"><div class="panel-head"><div><h3>用户 LED</h3><p>led-user 的亮度与内核触发器</p></div></div>' +
          (led.available ?
            '<form class="pro-form" data-form="led">' +
              '<label class="pro-field"><span class="lbl">亮度 0–255：<span id="ledValue">' + esc(led.brightness) + '</span></span>' +
              '<input id="ledBrightness" type="range" min="0" max="' + esc(led.max_brightness || 255) + '" value="' + esc(led.brightness || 0) + '"></label>' +
              '<label class="pro-field"><span class="lbl">触发器（trigger）</span><select class="pro-input" id="ledTrigger">' + trigOpts + "</select></label>" +
              '<div class="pro-form-actions"><button class="btn primary" type="submit">' + icon("check") + "应用 LED 设置</button></div>" +
            "</form>" : '<div class="pro-empty">未检测到 led-user</div>') + "</section>" +
      "</div>" +

      '<div class="pro-grid pro-known">' +
        '<section class="panel"><div class="panel-head"><div><h3>音频</h3><p>' + esc(audio.available ? "板载声卡：" + (audio.cards || "").replace(/\n/g, " / ") : "未检测到音频设备") + "</p></div></div>" +
          (audio.available ?
            '<div class="pro-btn-row" style="margin-bottom:10px">' +
              '<button class="btn secondary" data-action="hw" data-kind="tone">' + icon("play") + "播放 440 Hz 测试音</button>" +
              '<label class="pro-field" style="flex-direction:row;align-items:center;gap:6px"><span class="lbl">录音</span>' +
                '<input class="pro-input" id="recordSeconds" type="number" min="1" max="8" value="3" style="width:72px"></label>' +
              '<button class="btn primary" data-action="hw" data-kind="record">' + icon("activity") + "录制</button>" +
            "</div>" +
            (audioUrl ? '<audio controls preload="none" src="' + esc(audioUrl) + '" style="width:100%"></audio>' +
              '<div class="pro-btn-row" style="margin-top:8px"><a class="btn ghost small" href="' + esc(audioUrl) + '" download="rvnano-record.wav">' + icon("download") + "下载录音</a></div>"
              : '<div class="pro-empty">还没有录音。录制完成后可在这里播放。</div>') +
            '<div class="pro-note" style="margin-top:12px">' + icon("bell") + "<p>音频播放会从开发板声卡输出；录音需要麦克风输入。若没有接扬声器/麦克风，可能只得到无声或错误。</p></div>"
            : '<div class="pro-empty">音频不可用（没有 /dev/snd 或 aplay/arecord）</div>') + "</section>" +

        '<section class="panel"><div class="panel-head"><div><h3>NPU 自检</h3><p>' + esc(npu.camera_note || "") + "</p></div></div>" +
          '<div class="pro-metrics">' +
            metric("设备节点", caps.npu ? "/dev/cvi-tpu0" : "未检测", npu.binary ? "nn_yolov5 存在" : "nn_yolov5 未找到", caps.npu ? "good" : "") +
            metric("模型", npu.model_present ? "已就绪" : "未找到", esc(npu.model || ""), npu.model_present ? "good" : "bad") +
          "</div>" +
          '<div class="pro-btn-row" style="margin-top:12px"><button class="btn secondary" ' + (caps.npu ? "" : "disabled") + ' data-action="hw" data-kind="npu">' +
            icon("play") + "运行 NPU 自检（合成测试图）</button></div>" +
          '<div class="pro-note" style="margin-top:12px">' + icon("shield") + "<p>供应商 nn_yolov5 仅做推理演示；当前未检测到摄像头，因此使用 ffmpeg 生成的测试图。运行最长约 45 秒。</p></div></section>" +
      "</div>";
  }

  // ---- automation / services / schedules -----------------------------
  async function loadAutomation() {
    const [sched, st] = await Promise.all([api("/api/v2/schedules"), api("/api/v2/status")]);
    state.automation = sched; state.status = st; updateHeader(st);
    renderAutomation();
  }

  function renderAutomation() {
    const d = state.automation; const st = state.status; if (!d || !st) return;
    const actionLabels = {}; (d.actions || []).forEach((a) => { actionLabels[a.id] = a.label; });
    const svc = st.services || [];
    const svcRows = svc.map((s) => {
      const id = esc(s.id);
      return '<tr><td><strong>' + esc(s.name) + '</strong><div class="pro-muted small">' + esc(s.description || "") + "</div></td>" +
        '<td><span class="pro-tag ' + (s.running ? "ok" : "bad") + '">' + (s.running ? "运行中" : "已停止") + "</span></td>" +
        '<td class="mono small">' + esc((s.pids || []).join(", ") || "—") + "</td><td><div class=\"pro-actions\">" +
        (s.manageable === false ? '<span class="pro-tag">当前页面服务</span>' :
          (s.running
            ? '<button class="btn ghost small" data-action="service-act" data-id="' + id + '" data-act="restart">重启</button>' +
              '<button class="btn danger small" data-action="service-act" data-id="' + id + '" data-act="stop">停止</button>'
            : '<button class="btn primary small" data-action="service-act" data-id="' + id + '" data-act="start">启动</button>')) +
        "</div></td></tr>";
    }).join("");

    const rows = (d.schedules || []).map((r) => {
      const scheduleText = r.kind === "daily" ? "每天 " + esc(r.time) : "每 " + esc(r.interval_minutes) + " 分钟";
      const target = r.action === "service_restart" ? ((st.services.find((x) => x.id === r.target) || {}).name || r.target)
        : (r.action === "script" ? r.target : "—");
      const status = !r.enabled ? '<span class="pro-tag">已停用</span>' :
        (r.last_status ? '<span class="pro-tag ' + (/成功|成功|完成|ok/i.test(r.last_status) ? "ok" : "warn") + '">' + esc(shortText(r.last_status, 44)) + "</span>" : '<span class="pro-tag">等待执行</span>');
      return "<tr><td><strong>" + esc(r.name || "未命名任务") + '</strong></td><td>' + scheduleText + "</td><td>" + esc(actionLabels[r.action] || r.action) + " → " + esc(target || "—") + "</td>" +
        "<td>" + status + '<div class="pro-muted small">上次 ' + fmtTime(r.last_run) + '<br>下次 ' + (r.enabled ? fmtTime(r.next_run) : "—") + "</div></td>" +
        '<td><div class="pro-actions"><button class="btn ghost small" data-action="sched-run" data-id="' + esc(r.id) + '">立即运行</button>' +
        '<button class="btn ghost small" data-action="sched-edit" data-id="' + esc(r.id) + '">编辑</button>' +
        '<button class="btn danger small" data-action="sched-delete" data-id="' + esc(r.id) + '">删除</button></div></td></tr>';
    }).join("");

    $("tab-automation").innerHTML = '<div class="pro-known">' +
      '<section class="panel"><div class="panel-head"><div><h3>板载服务</h3><p>通过 /etc/init.d 启停 SSH、FTP、Avahi、蓝牙、SSDP、NTP 和 Wi‑Fi；停止 SSH / Wi‑Fi 会切断相应连接。</p></div>' +
        '<button class="btn ghost small" data-action="automation-refresh">' + icon("refresh") + "刷新</button></div>" +
        '<div class="pro-table-wrap"><table class="pro-table"><thead><tr><th>服务</th><th>状态</th><th>PID</th><th>操作</th></tr></thead><tbody>' + svcRows + "</tbody></table></div>" +
        '<div class="pro-note" style="margin-top:12px">' + icon("shield") + "<p>Web 控制台由独立后台进程提供，不会因这些服务停止而退出（除非重启开发板或控制台本身）。</p></div></section>" +

      '<section class="panel"><div class="panel-head"><div><h3>计划任务</h3><p>定时重启服务、NTP 校时、重启开发板或执行本地脚本</p></div>' +
        '<button class="btn primary small" data-action="sched-new">' + icon("plus") + "新建任务</button></div>" +
        (d.schedules && d.schedules.length ? '<div class="pro-table-wrap"><table class="pro-table"><thead><tr><th>名称</th><th>计划</th><th>操作 → 目标</th><th>状态 / 时间</th><th>管理</th></tr></thead><tbody>' + rows + "</tbody></table></div>" :
          '<div class="pro-empty">还没有计划任务。可以为定期维护创建每天/固定间隔的任务。</div>') +
        '<div class="pro-note warn" style="margin-top:12px">' + icon("clock") + "<p>" + esc(d.note || "计划时间使用开发板本地时间。") +
        '<br>可用脚本（' + esc(d.scripts ? d.scripts.length : 0) + " 个）：" + esc((d.scripts || []).join("、") || "尚未上传 .sh 脚本") + "</p></div></section></div>";
  }

  function syncScheduleFields() {
    const kind = $("schKind"), action = $("schAction");
    if (!kind || !action) return;
    const intervalField = $("schIntervalField"), timeField = $("schTimeField");
    const serviceField = $("schServiceField"), scriptField = $("schScriptField");
    if (intervalField) intervalField.style.display = kind.value === "interval" ? "" : "none";
    if (timeField) timeField.style.display = kind.value === "daily" ? "" : "none";
    if (serviceField) serviceField.style.display = action.value === "service_restart" ? "" : "none";
    if (scriptField) scriptField.style.display = action.value === "script" ? "" : "none";
  }

  function openScheduleModal(existing) {
    const d = state.automation; if (!d) return;
    const ex = existing || { name: "", kind: "interval", action: "service_restart", target: "", interval_minutes: 60, time: "03:00", enabled: true };
    const svcOpts = (state.status.services || []).filter((s) => s.id !== "webconsole").map((s) =>
      '<option value="' + esc(s.id) + '"' + (ex.target === s.id ? " selected" : "") + ">" + esc(s.name) + " (" + esc(s.id) + ")</option>").join("");
    const scriptOpts = (d.scripts || []).map((s) => '<option value="' + esc(s) + '"' + (ex.target === s ? " selected" : "") + ">" + esc(s) + "</option>").join("");
    const actionOpts = (d.actions || []).map((a) => '<option value="' + esc(a.id) + '"' + (ex.action === a.id ? " selected" : "") + ">" + esc(a.label) + "</option>").join("");
    showModal({
      icon: "calendar", title: existing ? "编辑计划任务" : "新建计划任务", sub: "计划使用开发板本地时间；请留意页面上的当前时间。",
      body: '<div class="pro-form cols-2">' +
        '<label class="pro-field span-all"><span class="lbl">任务名称</span><input class="pro-input" id="schName" maxlength="60" value="' + esc(ex.name) + '" placeholder="例如 每晚重启 SSH"></label>' +
        '<label class="pro-field"><span class="lbl">计划类型</span><select class="pro-input" id="schKind"><option value="interval"' + (ex.kind !== "daily" ? " selected" : "") + '>固定间隔</option><option value="daily"' + (ex.kind === "daily" ? " selected" : "") + ">每天定时</option></select></label>" +
        '<label class="pro-field"><span class="lbl">执行操作</span><select class="pro-input" id="schAction">' + actionOpts + "</select></label>" +
        '<label class="pro-field span-all" id="schServiceField"><span class="lbl">重启的服务</span><select class="pro-input" id="schService">' + svcOpts + "</select></label>" +
        '<label class="pro-field span-all" id="schScriptField"><span class="lbl">运行的脚本</span><select class="pro-input" id="schScript">' + (scriptOpts || '<option value="">没有可用脚本</option>') + "</select></label>" +
        '<label class="pro-field" id="schIntervalField"><span class="lbl">间隔（分钟，1–10080）</span><input class="pro-input" id="schInterval" type="number" min="1" max="10080" value="' + esc(ex.interval_minutes || 60) + '"></label>' +
        '<label class="pro-field" id="schTimeField"><span class="lbl">每天执行时间（HH:MM）</span><input class="pro-input" id="schTime" type="time" value="' + esc(ex.time || "03:00") + '"></label>' +
        '<div class="pro-field span-all"><label class="pro-check"><input type="checkbox" id="schEnabled"' + (ex.enabled !== false ? " checked" : "") + ">启用此任务</label></div>" +
        "</div>",
      confirmLabel: "保存任务",
      onConfirm: async () => {
        const kind = $("schKind").value; const action = $("schAction").value;
        const payload = { name: $("schName").value.trim(), kind: kind, action: action,
          interval_minutes: Number($("schInterval").value), time: $("schTime").value,
          enabled: $("schEnabled").checked,
          target: action === "service_restart" ? $("schService").value : action === "script" ? $("schScript").value : "" };
        if (existing) payload.id = existing.id;
        const res = await api("/api/v2/schedules/save", { method: "POST", body: payload });
        toast(res.message || "计划任务已保存");
        await loadAutomation();
      }
    });
    $("schAction").addEventListener("change", syncScheduleFields);
    $("schKind").addEventListener("change", syncScheduleFields);
    syncScheduleFields();
  }

  // ---- system / security / backup / firmware / MQTT ------------------
  async function loadSystem() {
    const [settings, snaps, fw, st, mq] = await Promise.all([
      api("/api/v2/settings"), api("/api/v2/snapshots"), api("/api/v2/firmware"), api("/api/v2/status"), api("/api/v2/mqtt")
    ]);
    state.settings = settings; state.snapshots = snaps.snapshots || snaps; state.firmware = fw; state.status = st; state.mqtt = mq;
    updateHeader(st); renderSystem();
  }

  function renderSystem() {
    const st = state.status; const s = state.settings; const m = s.mqtt || {}; const mq = state.mqtt || {};
    const ms = s.mqtt_status || mq.status || {};
    const snaps = state.snapshots || []; const fw = state.firmware || {};
    const tokens = s.tokens || []; const sessions = s.sessions || [];
    const now = st.time || 0; const client = Math.floor(Date.now() / 1000);
    const drift = Math.abs(client - now);
    const version = s.version || st.version || "2.0.0";

    const tokRows = tokens.map((t) => "<tr><td><strong>" + esc(t.name) + '</strong><div class="pro-muted small mono">' + esc(t.id) + "</div></td>" +
      '<td data-label="权限">' + (t.scopes || []).map((x) => '<span class="pro-tag info">' + (x === "control" ? "完全控制" : "只读") + "</span>").join(" ") + "</td>" +
      '<td data-label="创建时间">' + fmtTime(t.created) + '</td><td data-label="最近使用">' + esc(t.last_used_text || "从未使用") + "</td>" +
      '<td data-label="操作"><button class="btn danger small" data-action="token-revoke" data-id="' + esc(t.id) + '">吊销</button></td></tr>').join("");
    const sessRows = sessions.map((x) => "<tr><td>" + (x.current ? '<span class="pro-tag ok">当前会话</span>' : '<span class="pro-tag">会话</span>') +
      '<div class="pro-muted small mono">' + esc(x.id) + '</div></td><td data-label="IP">' + esc(x.ip || "—") +
      '</td><td data-label="客户端" class="pro-truncate" title="' + esc(x.agent || "") + '">' + esc(shortText(x.agent || "", 70)) + "</td>" +
      '<td data-label="时间">' + fmtTime(x.created) + "<br><span class=\"pro-muted small\">最近 " + fmtTime(x.last_seen) + "</span></td>" +
      '<td data-label="操作">' + (x.current ? '<span class="pro-muted">当前</span>' : '<button class="btn ghost small" data-action="session-revoke" data-id="' + esc(x.id) + '">退出</button>') + "</td></tr>").join("");
    const snapRows = snaps.map((x) => "<tr><td>" + esc(x.name) + "</td><td class=\"num\">" + fmtBytes(x.size) + '</td><td>' + esc(x.mtime_text || fmtTime(x.mtime)) + "</td>" +
      '<td><div class="pro-actions"><button class="btn secondary small" data-action="snap-restore" data-name="' + esc(x.name) + '">恢复</button>' +
      '<button class="btn danger small" data-action="snap-delete" data-name="' + esc(x.name) + '">删除</button></div></td></tr>').join("");
    const fwRows = (fw.files || []).map((x) => "<tr><td>" + esc(x.name) + '<div class="pro-muted small">SHA-256 ' +
      '<span class="mono" title="' + esc(x.sha256 || "") + '">' + (x.sha256 ? esc(shortText(x.sha256, 28)) : "—") + "</span></div></td>" +
      '<td class="num">' + fmtBytes(x.size) + '</td><td>' + esc(x.mtime_text || fmtTime(x.mtime)) + "</td>" +
      '<td><button class="btn danger small" data-action="fw-delete" data-name="' + esc(x.name) + '">删除</button></td></tr>').join("");

    $("tab-system").innerHTML = '<div class="pro-known">' +
      '<section class="panel"><div class="panel-head"><div><h3>设备时间与电源</h3><p>版本 v' + esc(version) + " · " + esc((st.system && st.system.hostname) || "") + "</p></div></div>" +
        '<div class="pro-metrics">' +
          metric("设备时间", fmtTime(now), drift > 60 ? "与浏览器相差 " + fmtUptime(drift) : "与浏览器时间基本一致", drift > 60 ? "warn" : "good") +
          metric("已运行", fmtUptime(st.uptime), "内核 " + esc((st.system && st.system.kernel) || ""), "accent") +
        "</div>" +
        (drift > 60 ? '<div class="pro-note warn" style="margin-top:12px">' + icon("clock") + "<p>开发板时间与浏览器相差较大。可点击“同步浏览器时间”立即校正（需要互联网或可用的 NTP，取决于系统设置）。</p></div>" : "") +
        '<div class="pro-btn-row" style="margin-top:12px">' +
          '<button class="btn secondary" data-action="sync-time">' + icon("clock") + "同步浏览器时间</button>" +
          '<button class="btn ghost" data-action="console-restart">' + icon("restart") + "重启控制台</button>" +
          '<button class="btn ghost" data-action="reboot">' + icon("restart") + "重启开发板</button>" +
          '<button class="btn danger" data-action="shutdown">' + icon("power") + "关机</button>" +
        "</div></section>" +

      '<div class="pro-grid">' +
        '<section class="panel"><div class="panel-head"><div><h3>访问密码</h3><p>修改登录密码；其他已登录会话会被强制退出，当前会话保留。</p></div></div>' +
          '<form class="pro-form" data-form="password" autocomplete="off">' +
            '<label class="pro-field"><span class="lbl">当前密码</span><input class="pro-input" id="pwCurrent" type="password" autocomplete="current-password" required></label>' +
            '<label class="pro-field"><span class="lbl">新密码（8–128 个字符）</span><input class="pro-input" id="pwNew" type="password" autocomplete="new-password" minlength="8" maxlength="128" required></label>' +
            '<label class="pro-field"><span class="lbl">再次输入新密码</span><input class="pro-input" id="pwConfirm" type="password" autocomplete="new-password" required></label>' +
            '<div class="pro-form-actions"><button class="btn primary" type="submit">' + icon("lock") + "修改密码</button></div>" +
          "</form></section>" +

        '<section class="panel"><div class="panel-head"><div><h3>API 令牌</h3><p>用于 REST API / 自建集成：<span class="mono">Authorization: Bearer &lt;token&gt;</span></p></div>' +
          '<button class="btn primary small" data-action="token-new">' + icon("plus") + "创建 Token</button></div>" +
          (tokRows ? '<div class="pro-table-wrap pro-card-wrap"><table class="pro-table pro-card-table"><thead><tr><th>名称</th><th>权限</th><th>创建时间</th><th>最近使用</th><th></th></tr></thead><tbody>' + tokRows + "</tbody></table></div>" :
            '<div class="pro-empty">还没有 API Token。只读令牌可用于读取状态 / 监控；控制令牌还可调用修改类接口。</div>') +
        "</section>" +
      "</div>" +

      '<section class="panel"><div class="panel-head"><div><h3>登录会话</h3><p>当前浏览器会话可通过 Cookie 使用；退出后需重新登录。</p></div>' +
        '<button class="btn ghost small" data-action="sessions-revoke-others">' + icon("logout") + "退出其他所有会话</button></div>" +
        '<div class="pro-table-wrap pro-card-wrap"><table class="pro-table pro-card-table"><thead><tr><th>会话</th><th>IP</th><th>客户端</th><th>时间</th><th>操作</th></tr></thead><tbody>' + sessRows + "</tbody></table></div></section>" +

      '<div class="pro-grid">' +
        '<section class="panel"><div class="panel-head"><div><h3>配置备份与恢复</h3><p>备份包含服务设置、Wi‑Fi 配置、MQTT、定时任务和部分启动配置（不含访问密码）。</p></div></div>' +
          '<div class="pro-btn-row" style="margin-bottom:12px"><a class="btn secondary" href="/api/v2/backup">' + icon("download") + "下载备份 (.tar.gz)</a></div>" +
          '<div class="pro-upload-zone"><div class="pro-toolbar"><input id="backupFile" type="file" accept=".tar.gz,.tgz,application/gzip"><button class="btn danger small" data-action="backup-restore">' + icon("upload") + "上传并恢复备份</button></div>" +
          '<div class="pro-muted small" style="margin-top:6px">恢复会覆盖当前部分设置；Wi‑Fi / 主机名等可能需要重启后生效。</div></div></section>' +

        '<section class="panel"><div class="panel-head"><div><h3>控制台程序快照</h3><p>快照保存当前控制台程序与静态页面，不包含密码和 Wi‑Fi 配置。恢复后需要重启控制台。</p></div>' +
          '<button class="btn secondary small" data-action="snap-create">' + icon("plus") + "创建快照</button></div>" +
          (snapRows ? '<div class="pro-table-wrap"><table class="pro-table"><thead><tr><th>快照</th><th class="num">大小</th><th>创建时间</th><th>操作</th></tr></thead><tbody>' + snapRows + "</tbody></table></div>" :
            '<div class="pro-empty">还没有快照。在进行大改动前可以先创建一个。</div>') + "</section>" +
      "</div>" +

      '<section class="panel"><div class="panel-head"><div><h3>固件 / 镜像暂存</h3><p>上传后只做 SHA‑256 校验与暂存，不会自动写入 SD 卡；可在关机后取出卡用电脑刷写。</p></div></div>' +
        '<div class="pro-upload-zone"><div class="pro-toolbar"><input id="fwFile" type="file"><button class="btn primary small" data-action="fw-upload">' + icon("upload") + "上传到开发板暂存（最大 512 MiB）</button></div>" +
          '<div class="pro-progress" id="fwProgress"><span></span></div><div id="fwStatus" class="pro-muted small" style="margin-top:6px"></div></div>' +
        (fwRows ? '<div class="pro-table-wrap" style="margin-top:12px"><table class="pro-table"><thead><tr><th>文件</th><th class="num">大小</th><th>上传时间</th><th>操作</th></tr></thead><tbody>' + fwRows + "</tbody></table></div>" :
          '<div class="pro-empty">暂存目录为空。</div>') +
        '<div class="pro-note warn" style="margin-top:12px">' + icon("bell") + "<p>" + esc(fw.note || "固件/镜像仅做上传暂存与校验，不会自动刷写。") + "</p></div></section>" +

      '<section class="panel"><div class="panel-head"><div><h3>MQTT / Home Assistant</h3><p>连接 MQTT Broker 后发布状态，并可通过 Home Assistant Discovery 自动发现设备实体。</p></div>' +
        '<div class="pro-chips"><span class="pro-tag ' + (ms.connected ? "ok" : "warn") + '">' + (ms.connected ? "已连接" : "未连接") + "</span>" +
        (ms.last_publish ? '<span class="pro-tag">最近发布 ' + esc(fmtTime(ms.last_publish)) + "</span>" : "") + "</div></div>" +
        (ms.last_error ? '<div class="pro-note danger" style="margin-bottom:10px">' + icon("x") + "<p>" + esc(ms.last_error) + "</p></div>" : "") +
        '<form class="pro-form cols-3" data-form="mqtt">' +
          '<div class="pro-field span-all"><label class="pro-check"><input type="checkbox" id="mqEnabled"' + (m.enabled ? " checked" : "") + ">启用 MQTT 发布</label></div>" +
          '<label class="pro-field"><span class="lbl">Broker 主机</span><input class="pro-input" id="mqHost" value="' + esc(m.host || "") + '" placeholder="例如 192.168.1.10"></label>' +
          '<label class="pro-field"><span class="lbl">端口</span><input class="pro-input" id="mqPort" type="number" min="1" max="65535" value="' + esc(m.port || 1883) + '"></label>' +
          '<label class="pro-field"><span class="lbl">用户名（可留空）</span><input class="pro-input" id="mqUser" value="' + esc(m.username || "") + '"></label>' +
          '<label class="pro-field"><span class="lbl">密码 ' + (m.password_set ? "（已保存，留空不修改）" : "（未设置）") + '</span><input class="pro-input" id="mqPass" type="password" autocomplete="new-password" value="" placeholder="' + (m.password_set ? "留空保持原密码" : "可留空") + '"></label>' +
          '<label class="pro-field"><span class="lbl">主题前缀</span><input class="pro-input" id="mqPrefix" value="' + esc(m.prefix || "licheervnano") + '"></label>' +
          '<label class="pro-field"><span class="lbl">发布间隔（秒，最小 5）</span><input class="pro-input" id="mqInterval" type="number" min="5" max="3600" value="' + esc(m.interval || 15) + '"></label>' +
          '<label class="pro-field"><span class="lbl">Home Assistant Discovery 前缀</span><input class="pro-input" id="mqDiscPrefix" value="' + esc(m.discovery_prefix || "homeassistant") + '"></label>' +
          '<div class="pro-field"><span class="lbl">选项</span><label class="pro-check"><input type="checkbox" id="mqDiscovery"' + (m.discovery !== false ? " checked" : "") + '>启用 Home Assistant Discovery</label>' +
          '<label class="pro-check"><input type="checkbox" id="mqClear">清除已保存的 MQTT 密码</label></div>' +
          '<div class="pro-form-actions span-all"><button class="btn primary" type="submit">' + icon("check") + "保存 MQTT 设置</button>" +
            '<button class="btn secondary" type="button" data-action="mqtt-test">' + icon("activity") + "测试连接并发布</button></div>" +
        "</form>" +
        (mq.topics ? '<div class="pro-note" style="margin-top:12px">' + icon("server") + "<p>状态主题 <span class=\"mono\">" + esc(mq.topics.state) + "</span><br>可用性主题 <span class=\"mono\">" + esc(mq.topics.availability) + "</span></p></div>" : "") +
      "</section></div>";
    decorateSubviews("system");
  }

  function showTokenReveal(token) {
    showModal({
      icon: "shield", title: "API Token 已创建", sub: "明文只显示这一次，请立即复制并妥善保存。",
      body: '<div class="pro-note warn" style="margin-bottom:10px">' + icon("bell") + "<p>关闭此窗口后将无法再次查看完整 Token。</p></div>" +
        '<textarea id="tokenReveal" class="pro-input" readonly style="width:100%;min-height:64px">' + esc(token) + "</textarea>" +
        '<div class="pro-btn-row" style="margin-top:8px"><button type="button" class="btn secondary small" data-action="token-copy">复制 Token</button></div>',
      confirmLabel: "我已保存", cancelLabel: null, onConfirm: () => {}
    });
    const el = $("tokenReveal"); if (el) { el.focus(); el.select(); }
  }

  function openTokenModal() {
    showModal({
      icon: "shield", title: "创建 API Token",
      body: '<div class="pro-form">' +
        '<label class="pro-field"><span class="lbl">名称（用于识别设备/集成）</span><input class="pro-input" id="tokenName" maxlength="40" placeholder="例如 Home Assistant"></label>' +
        '<div class="pro-field"><span class="lbl">权限范围</span><label class="pro-check"><input type="checkbox" id="tokenRead" checked>只读（read）—— 查看状态、监控、日志和文件</label>' +
        '<label class="pro-check"><input type="checkbox" id="tokenControl">完全控制（control）—— 可修改设置、启停服务、重启等</label></div>' +
        '<div class="pro-note">' + icon("shield") + "<p>请求时添加 HTTP 头 <span class=\"mono\">Authorization: Bearer &lt;token&gt;</span>。Token 明文只显示一次，请妥善保存。</p></div></div>",
      confirmLabel: "创建 Token",
      onConfirm: async () => {
        const scopes = [];
        if ($("tokenRead").checked) scopes.push("read");
        if ($("tokenControl").checked) scopes.push("control");
        const res = await api("/api/v2/tokens/create", { method: "POST", body: { name: $("tokenName").value.trim(), scopes: scopes } });
        toast(res.message || "Token 已创建");
        await loadSystem();
        setTimeout(() => showTokenReveal(res.token), 120);
      }
    });
  }

  // ---- global actions and forms --------------------------------------
  async function runAction(action, el) {
    if (action === "retry") { await loadTab(state.tab); return; }
    if (action === "monitor-range") { state.monitorMinutes = Number(el.dataset.range); await withBusy(el, loadMonitor); return; }
    if (action === "alerts-clear") {
      const ok = await confirmDialog({ title: "清除当前告警状态", sub: "只清除当前触发列表，不修改阈值和历史告警。", confirmLabel: "清除" });
      if (!ok) return;
      const res = await api("/api/v2/alerts/clear", { method: "POST", body: {} }); toast(res.message || "已清除"); await loadMonitor(); return;
    }
    if (action === "proc-refresh") { await withBusy(el, loadMonitor); return; }
    if (action === "kill-proc") {
      const pid = Number(el.dataset.pid); const name = el.dataset.name || "";
      const ok = await confirmDialog({ title: "结束进程", sub: "向 " + name + "（PID " + pid + "）发送 SIGTERM。", confirmLabel: "结束进程", danger: true });
      if (!ok) return;
      const res = await api("/api/v2/processes/kill", { method: "POST", body: { pid: pid, signal: "TERM" } });
      toast(res.message || "已发送信号"); await loadMonitor(); return;
    }
    if (action === "file-open") {
      const path = el.dataset.path; const kind = el.dataset.kind;
      if (kind === "dir") await loadFiles(path); else await openFilePreview(path); return;
    }
    if (action === "file-edit") { await openFileEdit(el.dataset.path); return; }
    if (action === "file-rename") { await openFileRename(el.dataset.path, el.dataset.name); return; }
    if (action === "file-delete") { await deleteFile(el.dataset.path, el.dataset.kind); return; }
    if (action === "file-newdir") { openFileNewDir(); return; }
    if (action === "file-newfile") { openFileNewFile(); return; }
    if (action === "file-upload") { await uploadFileFrom(el); return; }
    if (action === "network-refresh") { await withBusy(el, loadNetwork); return; }
    if (action === "wifi-scan") {
      await withBusy(el, async () => {
        try { const res = await api("/api/v2/wifi/scan"); state.wifiNetworks = res.networks || []; const box = $("wifiNetworks"); if (box) box.innerHTML = wifiNetworksMarkup(); toast("发现 " + state.wifiNetworks.length + " 个网络"); }
        catch (err) { toast(err.message, "error"); }
      }); return;
    }
    if (action === "wifi-add") { openWifiProfileModal(null); return; }
    if (action === "wifi-edit") { const p = state.wifi.profiles.find((x) => x.id === el.dataset.id); if (p) openWifiProfileModal(p); return; }
    if (action === "wifi-delete") {
      const p = state.wifi.profiles.find((x) => x.id === el.dataset.id); if (!p) return;
      const ok = await confirmDialog({ title: "删除 Wi‑Fi 配置", sub: p.ssid, body: '<div class="pro-note">删除后不会立即断开当前连接；下次应用配置或重启后生效。</div>', confirmLabel: "删除", danger: true });
      if (!ok) return;
      const res = await api("/api/v2/wifi/profile/delete", { method: "POST", body: { id: p.id, apply: false } }); toast(res.message || "已删除"); await loadWifi(); return;
    }
    if (action === "wifi-apply") {
      const p = state.wifi.profiles.find((x) => x.id === el.dataset.id); if (!p) return;
      const ok = await confirmDialog({ title: "应用 Wi‑Fi 配置", sub: "将连接 " + p.ssid + " 并重启无线服务。", body: '<div class="pro-note warn">' + icon("bell") + "<p>Wi‑Fi 会短暂断开；如果当前正通过 Wi‑Fi 使用控制台，连接会中断。通过 USB 访问则不受影响。</p></div>", confirmLabel: "连接 / 应用" });
      if (!ok) return;
      const res = await api("/api/v2/wifi/profile/save", { method: "POST", body: { id: p.id, ssid: p.ssid, password: p.password || "", priority: p.priority, enabled: true, apply: true } });
      toast(res.message || "正在连接"); await loadWifi(); return;
    }
    if (action === "wifi-pick") {
      const n = state.wifiNetworks && state.wifiNetworks[Number(el.dataset.index)]; if (!n) return;
      openWifiProfileModal(null, n.ssid); return;
    }
    if (action === "wifi-quick-connect") {
      const ssid = $("wifiQuickSsid").value.trim(); const password = $("wifiQuickPass").value;
      if (!ssid) { toast("请输入 SSID", "error"); return; }
      const ok = await confirmDialog({ title: "连接 Wi‑Fi", sub: ssid, confirmLabel: "连接" }); if (!ok) return;
      const res = await api("/api/v2/wifi/profile/save", { method: "POST", body: { ssid: ssid, password: password, priority: 10, enabled: true, apply: true } });
      toast(res.message || "正在连接"); await loadWifi(); return;
    }
    if (action === "hw-clear") { state.hwResult = null; renderHardware(); return; }
    if (action === "hw") {
      const kind = el.dataset.kind;
      const payload = { action: kind };
      if (kind === "bt_connect") { payload.address = $("btAddressInput").value.trim(); if (!payload.address) { toast("请输入蓝牙地址", "error"); return; } }
      if (kind === "record") { payload.seconds = Number($("recordSeconds").value); }
      await withBusy(el, async () => {
        try {
          const res = await api("/api/v2/hardware/action", { method: "POST", body: payload });
          state.hwResult = { title: kind, message: res.message || "操作完成", output: res.output || "", note: res.note || "", meta: res.elapsed !== undefined ? "耗时 " + res.elapsed + " 秒" : "" };
          if (res.url) { state.hwAudioUrl = res.url; }
          toast(res.message || "操作完成", "success");
          await loadHardware();
        } catch (err) { toast(err.message, "error"); }
      }); return;
    }
    if (action === "service-act") {
      const id = el.dataset.id; const act = el.dataset.act; const svc = (state.status.services || []).find((x) => x.id === id);
      const label = svc ? svc.name : id;
      const ok = await confirmDialog({ title: (act === "stop" ? "停止 " : act === "restart" ? "重启 " : "启动 ") + label,
        sub: id === "ssh" || id === "wifi" ? "此操作可能切断你当前的连接。" : "", confirmLabel: "确认", danger: act === "stop" });
      if (!ok) return;
      const res = await api("/api/service", { method: "POST", body: { id: id, action: act } });
      toast(res.message || "操作完成"); await loadAutomation(); return;
    }
    if (action === "automation-refresh") { await withBusy(el, loadAutomation); return; }
    if (action === "sched-new") { openScheduleModal(null); return; }
    if (action === "sched-edit") { const row = state.automation.schedules.find((x) => x.id === el.dataset.id); if (row) openScheduleModal(row); return; }
    if (action === "sched-run") {
      const row = state.automation.schedules.find((x) => x.id === el.dataset.id); if (!row) return;
      const ok = await confirmDialog({ title: "立即运行任务", sub: row.name || row.id, confirmLabel: "运行" }); if (!ok) return;
      const res = await api("/api/v2/schedules/run", { method: "POST", body: { id: row.id } }); toast(res.message || "已运行"); await loadAutomation(); return;
    }
    if (action === "sched-delete") {
      const row = state.automation.schedules.find((x) => x.id === el.dataset.id); if (!row) return;
      const ok = await confirmDialog({ title: "删除计划任务", sub: row.name || row.id, confirmLabel: "删除", danger: true }); if (!ok) return;
      const res = await api("/api/v2/schedules/delete", { method: "POST", body: { id: row.id } }); toast(res.message || "已删除"); await loadAutomation(); return;
    }
    if (action === "sync-time") {
      const ok = await confirmDialog({ title: "同步浏览器时间", sub: "把开发板时间设置为 " + fmtTime(Math.floor(Date.now() / 1000)), confirmLabel: "同步" }); if (!ok) return;
      const res = await api("/api/v2/system/time", { method: "POST", body: { epoch: Math.floor(Date.now() / 1000) } }); toast(res.message || "时间已同步"); await loadSystem(); return;
    }
    if (action === "console-restart") {
      const ok = await confirmDialog({ title: "重启 Web 控制台", sub: "约 1 秒后重启，短暂断线后需重新登录。", confirmLabel: "重启控制台", danger: true }); if (!ok) return;
      await api("/api/v2/console/restart", { method: "POST", body: {} });
      showPower("正在重启 Web 控制台…", "等待服务重新上线后将自动刷新，请重新登录。"); waitForBoard(); return;
    }
    if (action === "reboot") {
      const ok = await confirmDialog({ title: "重启开发板", sub: "开发板会断开所有连接并重新启动，约 20–40 秒。", confirmLabel: "重启开发板", danger: true }); if (!ok) return;
      await api("/api/system/reboot", { method: "POST", body: { confirm: true } });
      showPower("开发板正在重启…", "等待设备重新上线，请不要断电。"); waitForBoard(); return;
    }
    if (action === "shutdown") {
      const ok = await confirmDialog({ title: "关闭开发板", sub: "关机后需要手动断电再上电才能重新启动。", confirmLabel: "关机", danger: true }); if (!ok) return;
      await api("/api/system/shutdown", { method: "POST", body: { confirm: true } });
      showPower("开发板正在关机…", "已发送关机指令；确认指示灯熄灭后可断开电源。要重新开机请断电后重新上电。"); return;
    }
    if (action === "token-new") { openTokenModal(); return; }
    if (action === "token-copy") {
      const elx = $("tokenReveal");
      if (navigator.clipboard && elx) { try { await navigator.clipboard.writeText(elx.value); toast("Token 已复制"); } catch (err) { elx.select(); document.execCommand("copy"); toast("请复制选中的 Token"); } }
      return;
    }
    if (action === "token-revoke") {
      const ok = await confirmDialog({ title: "吊销 API Token", sub: "使用此 Token 的集成会立即失去访问权限。", confirmLabel: "吊销", danger: true }); if (!ok) return;
      const res = await api("/api/v2/tokens/revoke", { method: "POST", body: { id: el.dataset.id } }); toast(res.message || "已吊销"); await loadSystem(); return;
    }
    if (action === "session-revoke") {
      const ok = await confirmDialog({ title: "退出该会话", sub: "该浏览器需要重新登录。", confirmLabel: "退出会话" }); if (!ok) return;
      const res = await api("/api/v2/sessions/revoke", { method: "POST", body: { id: el.dataset.id } }); toast(res.message || "已退出"); await loadSystem(); return;
    }
    if (action === "sessions-revoke-others") {
      const ok = await confirmDialog({ title: "退出其他所有会话", sub: "除当前浏览器外，所有已登录设备都需要重新登录。", confirmLabel: "全部退出", danger: true }); if (!ok) return;
      const res = await api("/api/v2/sessions/revoke", { method: "POST", body: { id: "others" } }); toast(res.message || "完成"); await loadSystem(); return;
    }
    if (action === "backup-restore") {
      const file = $("backupFile") && $("backupFile").files && $("backupFile").files[0]; if (!file) { toast("请先选择备份文件", "error"); return; }
      const ok = await confirmDialog({ title: "恢复配置备份", sub: file.name + " · " + fmtBytes(file.size), body: '<div class="pro-note warn">' + icon("bell") + "<p>将覆盖当前部分设置（Wi‑Fi、MQTT、定时任务等），无法撤销。</p></div>", confirmLabel: "恢复备份", danger: true }); if (!ok) return;
      try { const res = await uploadRaw("/api/v2/backup/restore", file); toast(res.message || "备份已恢复"); await loadSystem(); } catch (err) { toast(err.message, "error"); }
      return;
    }
    if (action === "snap-create") {
      await withBusy(el, async () => { try { const res = await api("/api/v2/snapshots/create", { method: "POST", body: {} }); toast(res.message || "快照已创建"); await loadSystem(); } catch (err) { toast(err.message, "error"); } });
      return;
    }
    if (action === "snap-restore") {
      const ok = await confirmDialog({ title: "恢复控制台快照", sub: el.dataset.name, body: '<div class="pro-note warn">' + icon("bell") + "<p>恢复会覆盖当前控制台程序文件，但不影响配置。恢复后需点击“重启控制台”生效。</p></div>", confirmLabel: "恢复", danger: true }); if (!ok) return;
      const res = await api("/api/v2/snapshots/restore", { method: "POST", body: { name: el.dataset.name } }); toast(res.message || "快照已恢复"); await loadSystem(); return;
    }
    if (action === "snap-delete") {
      const ok = await confirmDialog({ title: "删除快照", sub: el.dataset.name, confirmLabel: "删除", danger: true }); if (!ok) return;
      const res = await api("/api/v2/snapshots/delete", { method: "POST", body: { name: el.dataset.name } }); toast(res.message || "已删除"); await loadSystem(); return;
    }
    if (action === "fw-upload") {
      const file = $("fwFile") && $("fwFile").files && $("fwFile").files[0]; if (!file) { toast("请先选择固件或镜像文件", "error"); return; }
      const bar = $("fwProgress") && $("fwProgress").firstElementChild; const status = $("fwStatus");
      await withBusy(el, async () => {
        try {
          if (bar) bar.style.width = "0%";
          const res = await uploadRaw("/api/v2/firmware/upload?name=" + encodeURIComponent(file.name), file,
            (loaded, total) => { if (bar) bar.style.width = Math.round(loaded / total * 100) + "%"; if (status) status.textContent = "已上传 " + fmtBytes(loaded) + " / " + fmtBytes(total); });
          toast(res.message || "上传完成");
          await loadSystem();
        } catch (err) { toast(err.message, "error"); if (status) status.textContent = "上传失败：" + err.message; }
      }); return;
    }
    if (action === "fw-delete") {
      const ok = await confirmDialog({ title: "删除暂存文件", sub: el.dataset.name, confirmLabel: "删除", danger: true }); if (!ok) return;
      const res = await api("/api/v2/firmware/delete", { method: "POST", body: { name: el.dataset.name } }); toast(res.message || "已删除"); await loadSystem(); return;
    }
    if (action === "mqtt-test") {
      await withBusy(el, async () => { try { const res = await api("/api/v2/mqtt/test", { method: "POST", body: {} }); toast(res.message || "测试完成"); await loadSystem(); } catch (err) { toast(err.message, "error"); } });
      return;
    }
  }

  async function handleForm(form) {
    const kind = form.dataset.form;
    if (kind === "monitor") {
      await api("/api/v2/monitor/config", { method: "POST", body: { enabled: $("monEnabled").checked, temp_c: Number($("monTemp").value), memory_percent: Number($("monMem").value), load1: Number($("monLoad").value), disk_percent: Number($("monDisk").value) } });
      toast("监控阈值已保存"); await loadMonitor(); return;
    }
    if (kind === "logs") {
      state.logName = $("logSource").value; state.logLines = Number($("logLines").value); await loadMonitor(); return;
    }
    if (kind === "file-goto") {
      const path = $("filePathInput").value.trim(); if (!path) { toast("请输入目录路径", "error"); return; }
      await loadFiles(path); return;
    }
    if (kind === "hostname") {
      const res = await api("/api/v2/hostname/save", { method: "POST", body: { hostname: $("hostnameInput").value.trim() } });
      toast(res.message || "主机名已保存"); await loadNetwork(); return;
    }
    if (kind === "diag") {
      const action = $("diagAction").value;
      const payload = { action: action, host: $("diagHost").value.trim() };
      if (action === "port") payload.port = Number($("diagPort").value);
      if (action === "traceroute") payload.hops = Number($("diagHops").value);
      state.diagForm = { action: action, host: payload.host, port: Number($("diagPort").value), hops: Number($("diagHops").value) };
      state.diagResult = { action: action, host: payload.host, ok: true, output: "正在运行 " + action + " …" };
      renderNetwork();
      try { const res = await api("/api/v2/network/diag", { method: "POST", body: payload }); state.diagResult = res; }
      catch (err) { state.diagResult = { action: action, host: payload.host, ok: false, error: err.message }; }
      const box = $("diagResult"); if (box) box.innerHTML = diagResultMarkup(); else renderNetwork();
      return;
    }
    if (kind === "usb") {
      const res = await api("/api/v2/usb/save", { method: "POST", body: {
        usb_dev: $("usbDev").checked, rndis: $("usbRndis").checked, ncm: $("usbNcm").checked,
        rndis_nodhcpd: $("usbRndisNoDhcp").checked, ncm_nodhcpd: $("usbNcmNoDhcp").checked,
        rndis_prefix: $("usbRndisPrefix").value.trim(), ncm_prefix: $("usbNcmPrefix").value.trim(),
        rndis_mac: $("usbRndisMac").value.trim(), ncm_mac: $("usbNcmMac").value.trim() } });
      toast(res.message || "USB 设置已保存"); await loadNetwork(); return;
    }
    if (kind === "wifi-mode") {
      const mode = $("wifiMode").value;
      const payload = { mode: mode };
      if (mode === "ap") { payload.ssid = $("wifiApSsid").value.trim(); payload.password = $("wifiApPass").value; payload.ip_prefix = $("wifiApPrefix").value.trim(); }
      const ok = await confirmDialog({ title: "切换 Wi‑Fi 模式", sub: mode === "ap" ? "开发板将创建热点" : mode === "off" ? "将关闭 Wi‑Fi" : "将连接已保存的网络", body: '<div class="pro-note warn">' + icon("bell") + "<p>无线服务会重启；当前通过 Wi‑Fi 的连接可能短暂中断。</p></div>", confirmLabel: "继续" });
      if (!ok) return;
      const res = await api("/api/v2/wifi/mode", { method: "POST", body: payload });
      toast(res.message || "已切换"); await loadWifi(); return;
    }
    if (kind === "wifi-static") {
      const enabled = $("wifiStaticEnabled").checked;
      const res = await api("/api/v2/wifi/static", { method: "POST", body: { enabled: enabled,
        address: enabled ? $("wifiStaticAddress").value.trim() : "",
        prefix: Number($("wifiStaticPrefix").value),
        gateway: enabled ? $("wifiStaticGateway").value.trim() : "",
        dns: enabled ? $("wifiStaticDns").value.trim() : "" } });
      toast(res.message || "静态 IP 设置已保存"); await loadWifi(); return;
    }
    if (kind === "led") {
      const res = await api("/api/v2/hardware/action", { method: "POST", body: { action: "led", brightness: Number($("ledBrightness").value), trigger: $("ledTrigger").value } });
      state.hwResult = { title: "LED", message: res.message || "LED 已更新", output: "", note: "" };
      toast(res.message || "LED 已更新"); await loadHardware(); return;
    }
    if (kind === "password") {
      const current = $("pwCurrent").value, next = $("pwNew").value, again = $("pwConfirm").value;
      if (next !== again) { toast("两次输入的新密码不一致", "error"); return; }
      const res = await api("/api/v2/password", { method: "POST", body: { current_password: current, new_password: next } });
      toast(res.message || "密码已修改"); await loadSystem(); return;
    }
    if (kind === "mqtt") {
      const payload = { enabled: $("mqEnabled").checked, host: $("mqHost").value.trim(), port: Number($("mqPort").value),
        username: $("mqUser").value.trim(), password: $("mqPass").value, clear_password: $("mqClear").checked,
        prefix: $("mqPrefix").value.trim(), discovery: $("mqDiscovery").checked, discovery_prefix: $("mqDiscPrefix").value.trim(),
        interval: Number($("mqInterval").value) };
      const res = await api("/api/v2/mqtt/save", { method: "POST", body: payload });
      toast(res.message || "MQTT 设置已保存"); await loadSystem(); return;
    }
  }

  async function onSubmit(event) {
    const form = event.target.closest("form[data-form]");
    if (!form) return;
    event.preventDefault();
    const btn = form.querySelector('button[type="submit"]');
    await withBusy(btn, async () => {
      try { await handleForm(form); }
      catch (err) { toast(err.message || String(err), "error"); }
    });
  }

  async function onClick(event) {
    const nav = event.target.closest(".pro-nav .nav-item");
    if (nav && nav.dataset.tab) { showTab(nav.dataset.tab); return; }
    const subTab = event.target.closest(".pro-subtab");
    if (subTab) {
      const owner = subTab.closest(".tab-panel");
      const ownerName = owner && owner.dataset.tab;
      if (ownerName && SUBVIEWS[ownerName]) {
        state.subviews[ownerName] = subTab.dataset.subtab;
        applySubview(ownerName);
      }
      return;
    }
    const gotoTab = event.target.closest("[data-goto]");
    if (gotoTab) {
      event.preventDefault();
      if (gotoTab.dataset.subview) state.subviews[gotoTab.dataset.goto] = gotoTab.dataset.subview;
      showTab(gotoTab.dataset.goto);
      return;
    }
    const actionEl = event.target.closest("[data-action]");
    if (!actionEl) return;
    event.preventDefault();
    try { await runAction(actionEl.dataset.action, actionEl); }
    catch (err) { toast(err.message || String(err), "error"); }
  }

  function onChange(event) {
    if (event.target.id === "ledBrightness" && $("ledValue")) $("ledValue").textContent = event.target.value;
  }

  function showPower(title, text) {
    $("powerTitle").textContent = title;
    $("powerText").textContent = text;
    $("powerOverlay").hidden = false;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitForBoard() {
    await sleep(1500);
    const started = Date.now();
    let sawDown = false;
    while (Date.now() - started < 180000) {
      try {
        const res = await fetch("/api/health", { cache: "no-store" });
        if (res.ok) {
          if (sawDown) { location.reload(); return; }
        } else { sawDown = true; }
      } catch (err) { sawDown = true; }
      await sleep(2000);
    }
    $("powerText").textContent = "等待超时。请确认开发板已重新上电，然后手动刷新此页面。";
  }

  function init() {
    document.addEventListener("click", onClick);
    document.addEventListener("submit", onSubmit);
    document.addEventListener("change", onChange);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !$("proModal").hidden) {
        const btn = $("proModalActions").querySelector('[data-modal="confirm"]');
        if (btn && btn.disabled) return;
        closeModal();
      }
    });
    $("proModal").addEventListener("mousedown", (e) => { if (e.target === $("proModal")) closeModal(); });
    $("proModalActions").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-modal]");
      if (!btn) return;
      if (btn.dataset.modal === "cancel") closeModal();
      else if (btn.dataset.modal === "confirm") modalConfirmClick(btn);
    });
    $("logoutBtn").addEventListener("click", async () => {
      try { await api("/api/logout", { method: "POST", body: {} }); } catch (err) {}
      location.href = "/";
    });
    $("refreshBtn").addEventListener("click", async () => {
      const btn = $("refreshBtn");
      await withBusy(btn, async () => { try { await loadTab(state.tab); } catch (err) { toast(err.message, "error"); } });
    });
    api("/api/v2/status").then((s) => { state.status = s; updateHeader(s); }).catch(() => {});
    const hash = decodeURIComponent((location.hash || "").replace(/^#\/?/, ""));
    showTab(TABS[hash] ? hash : "overview", false);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
