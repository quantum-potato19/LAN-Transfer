# 🚀 LAN Transfer — Ultra-Fast Local File Transfer

<p align="center">
  <a href="#-lan-transfer---ultra-fast-local-file-transfer">English</a> •
  <a href="#-lan-transfer---极速局域网文件传输工具-中文说明">简体中文</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Release-v1.2.1-blue.svg" alt="Release" />
  <img src="https://img.shields.io/badge/Platform-Windows-orange.svg" alt="Platform" />
  <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License" />
</p>

<p align="center">
  <a href="https://github.com/quantum-potato19/LAN-Transfer/releases">
    <img src="https://img.shields.io/badge/Download-GitHub_Releases-blue?style=for-the-badge&logo=windows&logoColor=white" alt="Download Windows EXE" />
  </a>
</p>

**LAN Transfer** is a high-performance local area network file-sharing desktop application built with **Electron 30, React 18, TypeScript, Vite, and Tailwind CSS**. Engineered with **4-stream parallel TCP**, **one-click 5GHz Hotspot Direct-Connect**, and **4-way concurrent mobile browser chunked uploads**, it eliminates router double-hop wireless bottlenecks and enables zero-install cross-device transfers at full LAN / Wi-Fi 6 speeds.

---

## Interface Preview

| ☀️ Light Mode | 🌙 Dark Mode |
| :---: | :---: |
| ![Light Mode](docs/images/main_light.png) | ![Dark Mode](docs/images/main_dark.png) |

---

## What's New in v1.2.1

- **⚡ 5GHz Hotspot Direct-Connect**: One-click Windows 5GHz Mobile Hotspot pairing via WinRT (`NetworkOperatorTetheringManager`) to bypass router double-hop contention (boosting pure-wireless transfers from ~20 MB/s to 45 MB/s+).
- **🔀 4-Stream Parallel TCP (Protocol v2)**: Files `>= 16MB` automatically split across 4 concurrent TCP sockets with 512KB/4MB pipeline buffer tuning, async `.part` commits, and automatic pausing of background subnet scans during active transfers.
- **📱 4-Way Concurrent Mobile Uploads & HTTP Range**: Mobile web uploads `>= 8MB` run 4 concurrent chunked `PUT` streams with retry & cancellation support; downloads support HTTP `206 Partial Content` Range requests.
- **🛡️ Virtual/TUN NIC Resilience & Firewall Helper**: Automatically filters Clash/Mihomo TUN, WSL, and `vEthernet` adapters when reading Wi-Fi state or launching hotspots, plus one-click `Private + Public` firewall port allow rules.
- **🎨 Light Mode Contrast Calibration**: Fixed faint labels, amber/orange status tags, and gradient button readability in Light Mode.

---

## Key Features & Architecture

### ⚡ 1. 4-Stream Parallel Bandwidth & Industrial Reliability
- **Protocol v2 Parallel TCP Streaming**: Backward-compatible streaming protocol automatically shards files `>= 16MB` across 4 parallel TCP sockets (`512KB` read prefetch + `4MB` socket buffer), eliminating single-stream BDP/packet-loss stalls and stop-and-wait sawtooths.
- **Background Scan Suspension**: Automatically pauses the 20-second `/24` subnet scan while transfers are active so ARP/SYN probes never interrupt Wi-Fi 6 A-MPDU aggregation.
- **Adaptive HDD Write Rate-Smoothing**: Intelligent I/O backpressure queue (`48MB` fast / `16MB` slow thresholds) regulates disk flush pace on mechanical drives without collapsing the TCP window.
- **In-Flight `.part` Isolation & Atomic Rename**: Streams into pre-allocated `.part` files, asynchronously commits with `fs.promises.rename` upon completion, and purges fragments immediately on abort.
- **Single Instance & Exit Protection**: Enforces `app.requestSingleInstanceLock()` for exclusive ownership of ports `12138` / `12139` and guards against accidental closure mid-transfer.

### 📡 2. One-Click 5GHz Hotspot Direct-Connect
- **Eliminate Router Double-Hop Overhead**: Uses Windows WinRT to lock and start a 5GHz Mobile Hotspot (with optional 8-character ephemeral password or existing system credentials) and generates a scannable `WIFI:` QR code for phones and laptops.
- **Point-to-Point Invite & Auto-Rollback**: Sends encrypted/confirmed hotspot invites directly to a peer PC; the receiver records its original Wi-Fi profile, switches to the host's 5GHz hotspot, automatically rolls back within 15 seconds if connection fails, and prompts one-click restore once done.
- **Physical WLAN Priority & Fallbacks**: Ignores virtual/TUN adapters (`Mihomo`, `Clash`, `vEthernet`, `WSL`), checks `2.4GHz` vs `5GHz` band pre-launch, surfaces clean diagnostics with direct `ms-settings:network-mobilehotspot` fallback, and includes a one-click `Private + Public` firewall helper.

### 📱 3. Zero-Install Mobile Web Sharing
- **4-Way Concurrent Chunked Web Engine**: Built-in zero-dependency HTTP & SSE server (`12139`) with 4-digit PIN pairing, 4-stream parallel `PUT` chunk uploads (`/api/upload/init|chunk|complete`), and HTTP `Range` (`206`) downloads.
- **Dual-Layer Anti-Suspension Wake-Lock**: Combines W3C Screen Wake Lock API with a 1fps canvas video + silent WAV fallback so Android/iOS browsers stay awake during large uploads.
- **Live Mobile Perception Badge**: Real-time pulsing status badge inside the Web Share modal with instant desktop-to-mobile push.

### 🚀 4. Zero-Disk I/O Benchmark & Radar UI
- **4-Stream Memory Throughput Diagnostics**: Measures pure LAN bandwidth using reusable memory buffers without touching disk, identifying proxy TUN throttling or `2.4GHz` downgrades.
- **Instant Hotspot & LAN Discovery**: Combines mDNS (`bonjour-service`), ARP hotspot peer lookup, and subnet scanning for sub-second `192.168.137.x` pairing.
- **Dynamic Island & Calibrated Dual Themes**: Floating status pill with real-time speed, ETA, pause/resume/abort controls, and high-contrast Light & Dark glassmorphism themes.

---

## Download & Installation

### 📥 Download Installer
Pre-built Windows binaries are distributed via **GitHub Releases** (binary packages are excluded from Git to keep the repository lightweight):
- 🚀 [**Download Latest Windows Installer (GitHub Releases)**](https://github.com/quantum-potato19/LAN-Transfer/releases)
- 📦 [**View All Release Versions & Changelogs**](https://github.com/quantum-potato19/LAN-Transfer/releases)

### 💿 Installation Steps
1. Visit the [**GitHub Releases**](https://github.com/quantum-potato19/LAN-Transfer/releases) page and download `LAN Transfer_Setup_*.exe`.
2. Double-click `LAN Transfer_Setup_1.2.1.exe` to run the setup wizard and choose your installation directory.
3. Launch **LAN Transfer** from the desktop shortcut.
4. For pure-wireless PC-to-PC transfers, click **“⚡ Hotspot Direct”** on a peer card to bypass router double-hop slowdown; for mobile sharing, click **“Mobile Web Share”** on the sidebar.

---

## Network & Firewall Troubleshooting

If devices cannot discover each other or wireless speed plateaus around 20 MB/s, check the following:

### 1. Dual-Wireless Router Double-Hop Bottleneck (~20 MB/s)
When both PCs connect to the same router over Wi-Fi, traffic crosses the air twice (router relay half-duplex contention).
- **Fix**: Click **“⚡ Hotspot Direct”** on the target PC (prefer the host with the stronger 5GHz Wi-Fi adapter) to establish a direct `192.168.137.x` 5GHz link without router relay.

### 2. Firewall Blocking on Hotspot (`Public` Network Profile)
Windows classifies newly joined hotspots (`192.168.137.x`) as **Public** networks by default and blocks incoming discovery/transfer ports.
- **Fix**: Click **“Allow Hotspot Ports”** inside **Settings** or the **5GHz Hotspot Direct** modal (or set the network profile to **Private**).

### 3. Antivirus, Proxy TUN & Administrator Port Command
1. Add `LAN Transfer.exe` or TCP `12138,12139` / UDP `5353` to your security software whitelist (e.g., Huorong, 360, Windows Defender).
2. Bypass LAN subnets (`192.168.0.0/16`) in VPN/proxy TUN clients (Clash/Mihomo/v2ray/Sing-box).
3. Or run in Administrator `cmd`:
   ```cmd
   netsh advfirewall firewall add rule name="LAN-Transfer-Hotspot" dir=in action=allow protocol=TCP localport=12138,12139 profile=private,public
   ```

---

## Development & Build

```bash
# 1. Install dependencies
npm install

# 2. Run in development mode
npm run dev

# 3. Build Windows installer package
npm run build
```

Packaged installers will be generated under the local `release/` directory.

### 🤖 Automated GitHub Actions CI/CD
This project comes with an automated GitHub Actions CI/CD workflow (`.github/workflows/release.yml`):
- **Tag-Triggered Release**: Push any Git tag starting with `v*` (e.g. `git tag v1.2.1 && git push origin v1.2.1`) to automatically compile the app and create a GitHub Release with installer assets attached.
- **Manual Trigger**: Open your repository on GitHub -> go to the **Actions** tab -> select **"Build & Release Windows Installer"** -> click **"Run workflow"** to build on demand.

---
---

# 🚀 LAN Transfer - 极速局域网文件传输工具 (中文说明)

**LAN Transfer** 是一款基于 **Electron 30 + React 18 + TypeScript + Vite + Tailwind CSS** 构建的高性能局域网文件传输工具。内置 **4 路并发 TCP 引擎**、**Windows 一键 5GHz 热点直连** 与 **手机免装 APP 4 路分片互传**，彻底绕过路由器双跳无线损耗，实现零配置、多端全平台高速直传。

---

## v1.2.1 核心更新亮点

- **⚡ 一键 5GHz 热点直连加速**：基于 Windows WinRT 原生调度 5GHz 移动热点，绕过路由器无线双跳竞争，纯无线场景实测速率从 ~20 MB/s 跃升至 **45 MB/s+**。
- **🔀 4 路并发分片 TCP（Protocol v2）**：`>= 16MB` 大文件自动切分 4 路并发流并行传输（`512KB` 读流 + `4MB` Socket 缓冲调优），传输期间自动暂停后台全网段扫描，消除单流锯齿与空口抢占。
- **📱 手机网页端 4 路并发分片上传 & 断点范围下载**：手机上传 `>= 8MB` 文件自动启用 4 路并发 `PUT` 分片（带重试与实时中止同步），下载支持 HTTP `206` `Range` 分段读取。
- **🛡️ 代理 TUN/虚拟网卡抗干扰与一键防火墙放行**：自动过滤 `Mihomo`/`Clash`/`vEthernet`/`WSL` 等虚拟网卡干扰，内置 `专用 + 公用网络` 端口一键放行与系统热点设置直达兜底。
- **🎨 浅色主题全量对比度校准**：修复浅色模式下标签文字发淡、警告提示字色过浅及渐变按钮反色等问题。

---

## 核心功能与架构亮点

### ⚡ 1. 4 路并发传输与工业级可靠性保障
- **Protocol v2 多流并发 TCP**：向后兼容旧版协议，大文件自动 4 路并行分片落盘（预分配 `.part` 并立即释放预分配句柄，避免 Windows `EBUSY`），小文件流水线连续发送，完成时异步 `fs.promises.rename` 原子提交。
- **传输期智能静默扫描**：数据收发活跃时自动挂起 20 秒一次的 `/24` 端口扫描，防止 ARP/SYN 探测打断 Wi-Fi 6 连续突发。
- **机械硬盘 (HDD) 自适应写入平滑队列**：`48MB` / `16MB` 动态背压队列平滑磁盘写入节奏，防止 OS 脏页饱和与界面卡顿，同时避免误触零窗口降速。
- **单实例互斥锁与安全退出拦截**：`app.requestSingleInstanceLock()` 独占 `12138` / `12139` 端口，传输过程中拦截误关窗口并弹出双重确认。

### 📡 2. 5GHz 热点点对点直连组网
- **一键建链与凭证自动下发**：自动检测物理无线网卡频段并尝试锁定 `5GHz`，支持沿用系统自定义热点密码或生成一次性 8 位随机密码；同时生成 `WIFI:` 标准二维码供手机及新增设备扫码直连。
- **从机双确认自动切网与 15 秒回滚**：对端 PC 弹出接收邀请，确认后先备份当前 Wi-Fi 名称再切换至宿主热点；15 秒内未获取 `192.168.137.x` 自动回滚原网络，传完自动弹出“一键切回原 Wi-Fi”并清理临时配置。
- **三重兜底防踩坑**：自动过滤虚拟/TUN 网卡、启动失败或回退 `2.4GHz` 时提供系统热点设置直达入口、内置一键放行公用网络防火墙按钮。

### 📱 3. 手机端免安装 APP 极速扫码互传
- **分片并发网页共享引擎**：内置零依赖 HTTP / SSE 服务（`12139`），4 位 PIN 码安全隔离，手机 Safari / Chrome 扫码即可 4 路并发分片上传或高速下载，并支持电脑中转手机互传。
- **双重屏幕保活与防后台休眠**：W3C Screen Wake Lock API + 1fps 内存微视频 + 静音 WAV 循环兜底，防止手机切后台或息屏中断传输。

### 🚀 4. 零磁盘 I/O 测速与现代美学交互
- **4 流纯内存通道测速**：Buffer 内存复用直接测出物理局域网瓶颈，智能提示代理 TUN 劫持或 2.4GHz 频段降级。
- **秒级热点感知雷达**：结合 mDNS、ARP 热点表快查与子网扫描，接入 `192.168.137.x` 后秒级发现宿主；配合灵动岛实时悬浮控制与校准后的白天/黑夜毛玻璃双主题。

---

## 快速下载与安装

### 📥 安装包下载
为避免大体积二进制文件污染 Git 仓库历史，安装包现已统一托管至 **GitHub Releases**：
- 🚀 [**前往 GitHub Releases 下载最新 Windows 安装包**](https://github.com/quantum-potato19/LAN-Transfer/releases)
- 📦 [**查看历史全部版本与更新日志**](https://github.com/quantum-potato19/LAN-Transfer/releases)

### 💿 安装指南
1. 点击上方链接前往 [**GitHub Releases**](https://github.com/quantum-potato19/LAN-Transfer/releases) 页面下载最新发布的安装程序（`LAN Transfer_Setup_*.exe`）。
2. 双击运行 `LAN Transfer_Setup_1.2.1.exe` 安装程序，按提示完成安装。
3. 两台设备纯无线互传若被路由器拖慢，可在雷达页点击目标设备卡片上的 **“⚡ 热点直连加速”**；如需与手机互传，点击侧边栏 **“手机扫码互传”** 扫码即可。

---

## 局域网排查指南

若两台设备无法扫描到对方或纯无线速度偏低，请按顺序检查：
1. **双无线经路由器中转瓶颈（~20 MB/s）**：两台电脑同时连路由器 Wi-Fi 会产生双跳半双工竞争，建议直接使用软件内置的 **“⚡ 热点直连加速”** 建立 `192.168.137.x` 5GHz 直连通道。
2. **连入热点后被“公用网络”防火墙拦截**：在软件 **系统设置** 或 **5GHz 热点直连** 弹窗中点击一次 **“一键放行端口”**（放行 `12138`/`12139` 与 `5353` 端口）。
3. **关闭梯子/代理的本地回环或局域网接管**：Clash / Mihomo / v2ray / Sing-box 开启 TUN 模式时请绕过 `192.168.0.0/16` 局域网网段，避免影响热点创建或测速上限。

---

## 开发者与编译打包

```bash
# 安装依赖
npm install

# 本地热更新调试
npm run dev

# 编译打包出 Windows 安装包
npm run build
```

打包生成文件位于本地 `release/` 目录。

### 🤖 GitHub Actions 自动化云端打包发布
项目已集成 GitHub Actions 自动化流水线（位于 `.github/workflows/release.yml`）：
- **推送 Tag 自动打包发布**：本地执行 `git tag v1.2.1 && git push origin v1.2.1`，GitHub 云端虚拟机会自动编译前端、打包 Electron 安装包并创建 GitHub Release 发布附件。
- **手动一键触发**：在 GitHub 仓库页面点击 **Actions** -> 选择 **"Build & Release Windows Installer"** -> 点击 **"Run workflow"** 即可随时手动打包。
