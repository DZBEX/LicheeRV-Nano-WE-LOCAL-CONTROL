# LicheeRV Nano · 本地控制台

一个为 **LicheeRV Nano WE** 打造的轻量、无外部依赖的本地 Web 控制台。
只用浏览器，就能查看开发板状态、管理网络与 Wi‑Fi、编辑文件、启停服务、执行定时任务、管理备份与固件、接入 MQTT / Home Assistant。

![Web 控制台概览](docs/screenshots/overview.png)

> 纯 Python 标准库后端 + 原生 HTML / CSS / JavaScript 前端，无需 Node.js、数据库或额外 Python 包。

## 功能

| 模块 | 能做什么 |
| --- | --- |
| 概览 | CPU、内存占用（同时标出硬件 256 MB 与 Linux 可用约 128 MB）、温度、负载、磁盘、网络接口、板载服务、快捷入口 |
| 监控 | CPU / 内存 / 温度 / 负载 / 磁盘 / 网络收发历史曲线（15 分钟 – 12 小时）、告警阈值、系统日志、进程列表与结束进程 |
| 文件 | 浏览 `/boot`、`/root`、`/opt`；查看/编辑文本、新建文件与目录、重命名、删除、上传（单文件最大 40 MiB）、下载 |
| 网络 | 接口与 IP 详情、修改主机名、USB RNDIS/NCM 网卡设置、Ping / DNS / Traceroute / TCP 端口诊断 |
| Wi‑Fi | 扫描与连接 Wi‑Fi、多组配置按优先级尝试、STA 客户端 / AP 热点 / 关闭、静态 IP、查看信号质量 |
| 外设 | 蓝牙开关 / 扫描 / 连接、用户 LED 亮度与触发器、音频播放与录音、NPU 自检、摄像头/显示屏能力检测 |
| 自动化 | 板载 `/etc/init.d` 服务启停重启、每日 / 间隔定时任务（重启服务、同步时间、重启开发板、执行本地脚本） |
| 系统 | 浏览器时间同步、重启控制台/开发板/关机、修改密码、API 令牌、登录会话管理、配置备份/恢复、程序快照、固件暂存（SHA-256）、MQTT 与 Home Assistant 自动发现 |
| REST API | 在「系统 → 访问与安全」创建只读或可控制令牌，通过 `Authorization: Bearer <token>` 调用 `/api/v2/…` |
| 经典版 | 原版简洁界面保留在 `/index.html`，可作为备用入口 |

### 界面预览

| 监控（资源趋势） | Wi‑Fi |
| --- | --- |
| ![监控](docs/screenshots/monitor-trend.png) | ![Wi-Fi](docs/screenshots/wifi.png) |

手机端同样可用：导航分两行、表格自动变为卡片、快捷入口双列，页面不会横向溢出。

<img src="docs/screenshots/mobile-monitor.png" width="300" alt="手机端监控界面">

## 测试环境

- 硬件：LicheeRV Nano WE（SG2002，256 MB RAM，70415 批次）
- 系统：Sipeed 官方 Buildroot（20261109 快照，Linux 5.10.4）
- Python 3.11.6（仅标准库）
- 浏览器：Microsoft Edge（Chromium）

关于内存：界面显示 **256 MB** 是板载硬件容量。`/proc/meminfo` 的 `MemTotal` 约 128 MB，因为 105 MiB ION、约 7.8 MiB `cvifb`、设备树外约 2 MiB 以及内核/页表等已被预留（其中 ION 留给 NPU、摄像头、视频编解码等）。这不是容量识别错误。

## 安装

### 1. 准备源码

在开发板上直接克隆（需要 `git`），或先在电脑上克隆再复制到板子：

```sh
git clone https://github.com/DZBEX/LicheeRV-Nano-WE-LOCAL-CONTROL.git
scp -r LicheeRV-Nano-WE-LOCAL-CONTROL root@10.203.210.1:/root/
ssh root@10.203.210.1
cd /root/LicheeRV-Nano-WE-LOCAL-CONTROL
```

默认 USB RNDIS 地址是 `10.203.210.1`；如果你的板子地址或 SSH 密码不同，请相应替换。

### 2. 安装 / 更新

```sh
./install.sh
```

首次安装会询问新的控制台登录密码（用户名默认 `admin`）。脚本会：

1. 将程序安装到 `/opt/rvnano-webconsole`，并保留已有的 `config.json` 与 `data/`。
2. 安装 `/etc/init.d/S90webconsole`，随后重启服务。

打开 **http://10.203.210.1:8000/**，使用刚设置的密码登录。Wi‑Fi 连接后也可以使用板子的无线 IP 访问。

### 3. 服务管理

```sh
/etc/init.d/S90webconsole status
/etc/init.d/S90webconsole restart
tail -n 50 /var/log/rvnano-webconsole.log
```

## 配置

首次安装可通过脚本创建 `config.json`：

```sh
python3 /opt/rvnano-webconsole/setup_config.py --output /opt/rvnano-webconsole/config.json
```

非交互式设置密码：

```sh
printf '%s\n' 'your-strong-password' | \
  python3 /opt/rvnano-webconsole/setup_config.py \
  --password-stdin --output /opt/rvnano-webconsole/config.json
```

主要字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `username` | `admin` | 登录名 |
| `port` | `8000` | HTTP 端口 |
| `session_hours` | `12` | 登录会话有效期（小时） |
| `iterations` | `120000` | PBKDF2-HMAC-SHA256 迭代次数 |
| `salt` / `password_hash` | 自动生成 | 随机 16 字节盐与 32 字节哈希（hex） |

修改端口等设置后执行 `/etc/init.d/S90webconsole restart`。也可以直接在「系统 → 访问与安全」里修改密码。

## REST API

登录控制台，在「系统 → 访问与安全」中创建 API 令牌（支持 `read`、`control` 权限）。例如：

```sh
curl -H "Authorization: Bearer <your-token>" http://10.203.210.1:8000/api/v2/status
```

需要认证的 `/api/v2/…` 接口都支持 Cookie 会话或 Bearer 令牌；路由定义在 `webconsole/v2api.py` 的 `dispatch()`。写操作会检查同源，令牌按权限限制为只读或可控制。

## 数据与文件位置

```text
/opt/rvnano-webconsole/
├── server.py            # HTTP 服务、认证、基础 API
├── v2api.py             # 扩展 API 与后台监控 / 定时任务 / MQTT
├── setup_config.py      # 生成密码配置
├── config.json          # 登录凭据、端口（权限 600，不提交）
├── static/              # 前端页面（pro.* 新版，app.* / index.html 经典版）
├── data/                # 设置、Wi-Fi 配置、令牌、快照（不提交）
├── scripts/             # 定时任务使用的本地脚本
└── staging/             # 固件上传暂存
```

仓库结构：

```text
.
├── install.sh
├── LICENSE
├── README.md
├── docs/screenshots/
└── webconsole/
    ├── server.py
    ├── v2api.py
    ├── setup_config.py
    ├── deploy/S90webconsole
    └── static/
```

## 安全提示

- 控制台以 root 身份运行，可改文件、重启板子、执行系统操作。**只应在可信的 USB / 局域网中使用，不要直接暴露到公网。**
- 内置服务是明文 HTTP，没有 TLS。需要远程访问时请自行用 VPN、SSH 隧道或加认证的反向代理。
- `config.json`、`data/tokens.json`、Wi‑Fi 配置和备份可能含敏感信息，已被 `.gitignore` 排除，请勿提交或分享。
- 修改 Wi‑Fi、USB Gadget、防火墙或停止 SSH 可能断开你当前的连接；固件上传仅做暂存与 SHA-256 校验，**不会自动刷写 SD 卡**。
- 监控历史采样保存在内存中，服务重启后清零。

## 已知限制

- 专为 LicheeRV Nano WE + Buildroot 5.10 镜像编写；使用 `/boot`、`/etc/init.d`、sysfs 等该环境下的路径。
- 当前 Buildroot 镜像未提供摄像头/显示设备，外设页会显示「未检测」，拍照/视频/屏幕展示不可用；NPU 自检调用板载 vendor 示例，可能需要数十秒。
- 蓝牙扫描、音频播放/录音、AP 热点、USB Gadget 设置等依赖对应硬件与驱动，切换后可能需要重启相关服务。
- 文件管理范围限定在 `/boot`、`/root`、`/opt`，适合开发板日常维护，不是通用的跨平台文件管理器。

## License

[MIT](LICENSE) © 2026 DZBEX
