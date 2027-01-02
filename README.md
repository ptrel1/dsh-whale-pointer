# dsh-whale-cursor · 大肥鱼指针

> **AI 自己的鼠标** —— 一条蓝色大肥鱼（DeepSeek 鲸鱼），飘在桌面最上层告诉你"我在看哪儿"。
> 跨平台核心 + dsh 插件外壳；皮肤可换。

---

## 一、开发状态（2026-12-26）

| 模块 | 状态 | 说明 |
|---|---|---|
| `core/` Linux 假指针（layer-shell 覆盖层） | ✅ **可用** | KDE Plasma 6 / Wayland 实测通过 |
| `core/skins/chubby.svg` 大肥鱼默认皮肤 | ✅ | 静态 SVG |
| `core/skins/winter/` 冬装大肥鱼动画皮肤 | ✅ | **51 帧 × 50ms**（来自 B 站 UP 4evergr8 的分享包，详见「皮肤与来源」） |
| `core/skins/mint/` 薄荷小鲸鱼动画皮肤 | ✅ | **12 帧 × 200ms**（来自 `nibushiyigeren123-bot/DeepSeek-mint-cursors`，详见「皮肤与来源」） |
| `core/skins/bigfatfish/` 大肥鱼全动态皮肤 | ✅ | **23 帧 × 100ms**（来自 B 站 UP 4evergr8《完全免费，大肥鱼全动态鼠标指针》，详见「皮肤与来源」） |
| `core/mouse/ai-mouse` 真鼠标注入（uinput） | ✅ **Linux 可用** | 绝对坐标；`/dev/uinput` 需有本人 ACL/权限 |
| 缓动 / 长静置渐隐 | ✅ | 见下"配置" |
| `core/preview/` 操作预览服务（MJPEG，:5018） | ⏳ **未做** | 只是占位 |
| `dsh/` dsh 插件（配置页 + 屏幕截图预览 + 工具） | ✅ **可用（dsh3 验证 2027-01-01 · dsh1 已装 2027-01-02）** | 见「dsh 插件」：配置页中间=屏幕截图；`/api/whale-cursor/*` 5 个接口 |
| **macOS** 假指针 | ⏳ **未做** | 计划：NSWindow / 悬浮层 + CGEvent 指针（详见「跨平台：macOS」） |
| **macOS 系统光标** | ✅ **可行（第三方工具）** | 用 Mousecape-swiftUI 导入 `.ani`，见「跨平台：macOS」 |
| **Windows** | ⏳ **未做** | 计划：分层窗口 WS_EX_LAYERED + SendInput |
| AT-SPI / 无障碍定位 | ⏳ 未做 | 见路线图（按元素名调 action，不出指针） |

**目前的形态**：Arch / KDE Wayland 上跑通（实测机：KDE Plasma 6 + Wayland）。
**只验证过 Linux + KDE Wayland**，其它环境没测。

---

## 二、是什么

```
core/src/main.cpp    Qt6 Widgets + Qt6Svg + LayerShellQt
  └─ 全屏透明 layer-shell 覆盖层（LayerOverlay）
       └─ 在里面按坐标画 SVG 皮肤（默认 48×48 大肥鱼）
            ├─ 目标坐标来自 /tmp/whale-cursor.pos（逻辑像素）
            ├─ 指数缓动（不瞬移）
            └─ 静置 >idle_seconds → 渐隐到 idle_opacity；>hide_seconds → 完全隐藏(0)
```

- **不碰你的真指针**：这是覆盖层，不是系统光标
- **点击穿透**：`Qt::WindowTransparentForInput` + `WA_TransparentForMouseEvents`（实测右键网页菜单正常弹出）
- **不抢焦点**：`setKeyboardInteractivity(None)` + `WA_ShowWithoutActivating`

> 真正"点东西"有两路：
> - `core/mouse/ai-mouse` —— uinput 注入真指针（绝对坐标，免 sudo，需 `/dev/uinput` ACL）
> - AT-SPI `doAction`（未做）

---

## 三、目录

```
dsh-whale-cursor/
├─ core/
│  ├─ src/main.cpp          # 假指针本体（Linux / Qt6 + layer-shell）
│  ├─ skins/chubby.svg      # 默认皮肤：大肥鱼（静态 SVG）
│  ├─ skins/winter/         # 冬装大肥鱼 · 51 帧动画皮肤（*.png）
│  ├─ skins/mint/           # 薄荷小鲸鱼 · 12 帧动画皮肤（*.png）
│  ├─ skins/bigfatfish/     # 大肥鱼（抱臂款）· 23 帧动画皮肤（*.png）
│  ├─ mouse/ai-mouse        # uinput 真鼠标（python-evdev）
│  └─ preview/              # ⏳ 操作预览服务（占位，未实现）
├─ dsh/                     # ✅ dsh 插件（lib/index.js 宿主 · lib/client.js 插件页 · test/）
└─ README.md
```

---

## 四、依赖（Linux / KDE Wayland）

| 依赖 | 用途 | Arch 包 |
|---|---|---|
| Qt6 Widgets / Gui / Core | 窗口 + 绘制 | `qt6-base` |
| Qt6 SVG | 渲染皮肤 SVG | `qt6-svg` |
| LayerShellQt | wlr-layer-shell 接入 | `layer-shell-qt` |
| g++ / pkg-config | 编译 | `g++` `pkgconf` |
| python-evdev（`ai-mouse` 用） | uinput 注入 | `python-evdev` |

系统：KDE Plasma 6 · Wayland（需要合成器支持 `zwlr_layer_shell_v1`）。

---

## 五、编译 / 安装 / 运行

```bash
# 1) 编译
g++ -O2 -fPIC core/src/main.cpp -o ~/.local/bin/whale-cursor \
    $(pkg-config --cflags --libs Qt6Widgets Qt6Svg) -lLayerShellQtInterface

# 2) 装皮肤
mkdir -p ~/.local/share/whale-cursor/skins
cp -r core/skins/* ~/.local/share/whale-cursor/skins/   # chubby.svg + winter/ 一起装

# 3) 配置（可选）
cat > ~/.config/whale-cursor.conf <<'CONF'
ease_ms=90          # 缓动时间常数（毫秒，越大越"肉"）
idle_seconds=3.0    # 多久不动开始渐隐
fade_seconds=0.8    # 渐隐/复显过渡时长
idle_opacity=0.20   # 静置时的不透明度（0.0~1.0）
# skin=/path/to/other.svg   # 换皮肤（不写 = ~/.local/share/whale-cursor/skins/chubby.svg）
CONF

# 4) 可选：换成冬装动画皮肤
cat >> ~/.config/whale-cursor.conf <<'CONF'
skin=~/.local/share/whale-cursor/skins/winter
frame_ms=50      # winter; mint 用 200
CONF

# 5) 运行（用用户 systemd 起，别让它挂在自己 shell 上）
systemd-run --user --unit=whale-cursor --collect \
  --setenv=WAYLAND_DISPLAY=wayland-1 \
  --setenv=XDG_RUNTIME_DIR=/run/user/$(id -u) \
  --setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus \
  ~/.local/bin/whale-cursor

# 5) 移动它：改目标坐标（逻辑像素）
echo "800 500" > /tmp/whale-cursor.pos
```

**注意（踩过的坑）**：

- ⚠️ **坐标是逻辑像素**：屏幕 `scale=1.25` 时，物理像素 = 逻辑 × 1.25
- ⚠️ **`LayerShellQt::Window::setMargins` 在 show 之后不生效** → 所以不是"移动窗口"，而是**全屏层 + 内部重绘**（`update()`）
- ⚠️ 全屏层必须 `WindowTransparentForInput`，否则会挡死点击

---

## 六、配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `ease_ms` | `90` | 缓动时间常数（指数平滑） |
| `idle_seconds` | `3.0` | 多久不动开始渐隐 |
| `fade_seconds` | `0.8` | 渐隐/复显过渡时长 |
| `idle_opacity` | `0.20` | 静置时的不透明度 |
| `hide_seconds` | `1800` | 多久不动**完全隐藏**（不透明度 0）；`0` = 不隐藏 |
| `skin` | `~/.local/share/whale-cursor/skins/chubby.svg` | 皮肤：`.svg` 文件 或 **目录**（`*.png` 帧序列=动画） |
| `frame_ms` | `50` | 动图皮肤：每帧时长（毫秒） |

---

## 皮肤与来源（skins）

| 皮肤 | 文件 | 类型 | 来源 / 许可 |
|---|---|---|---|
| **`chubby`**（默认） | `core/skins/chubby.svg` | 静态 SVG（48×48） | 本项目自绘 |
| **`bigfatfish`** | `core/skins/bigfatfish/frame_000.png … frame_022.png` | **23 帧动态**（32px 源帧 ×3 放大到 96px，100ms/帧） | B 站 UP **4evergr8** 视频《完全免费，大肥鱼全动态鼠标指针》（[BV1WypJ6WExu](https://www.bilibili.com/video/BV1WypJ6WExu)）→ `大肥鱼.zip` → `BigFatFish/pointer.ani`（install.inf 里 `Arrow=pointer.ani`）。<br>**版权归原作者所有**，仅个人学习/使用 |
| **`mint`** | `core/skins/mint/frame_000.png … frame_011.png` | **12 帧动态**（96px 源帧，200ms/帧） | GitHub **`nibushiyigeren123-bot/DeepSeek-mint-cursors`** v1.4.0（[B站 BV1fBpn6jEVb](https://www.bilibili.com/video/BV1fBpn6jEVb)）→ `cursors/deepseek/96/Arrow.ani` 逐帧导出。<br>该仓库 `ASSET_LICENSE.md` 为「大肥鱼项目署名许可 1.0」：**作者 YunYueSama · https://github.com/YunYueSama/codex-deepseek-pet**（仅个人学习/使用） |
| **`winter`** | `core/skins/winter/frame_000.png … frame_050.png` | **51 帧动态**（96px 源帧，50ms/帧） | B 站 UP **4evergr8** 视频《完全免费 冬装大肥鱼动态鼠标指针》（[BV1zgnz6hEMN](https://www.bilibili.com/video/BV1zgnz6hEMN)）的分享包 `大肥鱼_冬装.zip` → 取「正常选择.ani」逐帧导出。<br>**版权归原作者所有**，本项目仅作个人学习/使用；如原作者要求可随时移除。 |

**皮肤格式**：

- `.svg` 文件 → 静态皮肤（`QSvgRenderer` 画 48×48）
- **目录**（里含 `*.png`，按文件名排序）→ 动图皮肤，按 `frame_ms` 逐帧循环

**换皮肤** —— 用自带的小工具（会读 `skin.json` 的 `frame_ms` 并重启服务）：

```bash
whale-cursor-skin            # 列出皮肤（当前 + 可用）
whale-cursor-skin winter     # 切到冬装大肥鱼
whale-cursor-skin bigfatfish # 切回大肥鱼·抱臂
whale-cursor-skin chubby     # 静态 SVG
```

等价的手工写法（`~/.config/whale-cursor.conf`）：

```ini
skin=~/.local/share/whale-cursor/skins/winter
frame_ms=50
```

（工具在 `tools/whale-cursor-skin`，装到 `~/.local/bin/`；每套皮肤目录里有个 `skin.json`：`name` / `frame_ms` / `source`）

> 说明：`winter` 用的是 96px 源帧，画的时候缩到 48 逻辑像素（在 1.25 缩放下更清晰）。

---

## 跨平台：macOS

### 系统光标（可以，靠第三方工具）

macOS **原生不支持**换光标主题（「系统设置 → 辅助功能 → 显示 → 光标」只能调大小/描边）。
用开源的 **[Mousecape-swiftUI](https://github.com/sdmj76/Mousecape-swiftUI)**（macOS 14+，Intel + Apple Silicon 通用）：

1. 下载 [最新 release](https://github.com/sdmj76/Mousecape-swiftUI/releases/latest) → 解压 → 拖进「应用程序」
2. 首次运行授权：**系统设置 → 隐私与安全性 → 辅助功能**（完全磁盘访问）
3. 把 Windows 光标包里的 **`.ani` / `.cur` 拖进 Mousecape**（它支持一键转换、映射 85% 的 macOS 光标类型）
   - `大肥鱼_冬装.zip` → `大肥鱼_冬装/正常选择.ani` 等 12 个
   - `大肥鱼.zip` → `BigFatFish/pointer.ani` 等 11 个（`install.inf` 里 `Arrow=pointer.ani`）
4. 选中主题 → **应用** → 在设置里打开**开机自动应用**

> 注意：`BigFatFish` 的源是 32px（放大到 32–64pt 可能略糊），`冬装` 那份是 96px 更清楚。
> 备选：CursorSkin（<https://github.com/chasee9527-cell/cursor-skin>，跨平台 15 态皮肤引擎）。

⚠️ **实测坑（macOS）**：如果在「辅助功能 → 显示 → 指针」里自定义过指针颜色（`com.apple.universalaccess` 的 `cursorIsCustomized=1`），
主题只会对 Dock 等少数区域生效（桌面不变）→ 先「重设颜色」（或 `defaults delete com.apple.universalaccess cursorOutline cursorFill cursorIsCustomized` + `killall cfprefsd`）再重新 apply。

**无 GUI 时用命令行**（`Mousecape.app/Contents/MacOS/mousecloak`）：

```bash
mousecloak apply <xxx.cape>     # 应用
mousecloak reset                # 还原系统光标
mousecloak export <xxx.cape> -o dir   # cape → PNG sprite sheet（每 cursor 2 张：64 宽 2x / 32 宽 1x）
mousecloak create <dir> -o x.cape     # 目录 → cape（交互式；⚠️ 实测有 bug：只写出 1 个 cursor）
```

⚠️ `mousecloak create` 有 bug（`.cape` 里只剩 1 个 cursor）→ 我们用 Python + `plistlib` 直接拼的 `.cape`：
顶层 `CapeName/Identifier/HiDPI/Animate/Cursors`，每个 cursor = `HotSpotX/HotSpotY/FrameCount/FrameDuration/PointsWide/PointsHigh/Representations`，
其中 `Representations = [2x sprite-sheet PNG bytes, 1x sprite-sheet PNG bytes]`（竖向拼帧）。

### 假指针（whale-cursor）

⚠️ **还没做**。要做的话 macOS 端对应的是：`NSWindow`（`level = .screenSaver` + 忽略鼠标事件）+ `CGEvent` 读/造指针位置。

---

## 七、路线图（待办）

- [ ] **预览服务** `core/preview/`：`127.0.0.1:5018` → `/` 预览页、`/stream` MJPEG、`/state`；截屏走 `org.kde.KWin.ScreenShot2`（内存 BGRA→JPEG，不落盘）
- [x] **多皮肤**：`chubby.svg`（静态）+ `winter/`（51 帧动画）→ 下一步做「配置页选择」
- [x] **dsh 插件** `dsh/`：`dsh-whale-cursor` —— 配置页（ease/idle/opacity/hide_seconds/skin）+ **屏幕截图预览（插件页中间）** + 工具（cursor_move / screenshot / click）
- [ ] **AT-SPI 元素定位**（"按名字点按钮"，零指针）
- [ ] **macOS 支持**：悬浮层窗口（NSWindow level）+ CGEvent
- [ ] **Windows 支持**：分层窗口（`WS_EX_LAYERED|WS_EX_TRANSPARENT`）+ `SendInput`


---

## dsh 插件（`dsh/` · `dsh-whale-cursor` 0.1.0）

`dsh/` 是一个标准 DSH bundle 插件（`package.json` 的 `dsh.bundle.patch` → `cordis.patch.yml`）。
前端 `lib/client.js` 注册**两处**（同一个面板）：
- `conversation.view` → 会话顶部标签栏的 **「大肥鱼」** 标签（`id:'whale-cursor'`, `order:70`，排在「ITR 看板」「会话瘦身」之后）
- `plugins.bundle.config`（`key:'dsh-whale-cursor'`）→ 插件详情页的配置块

面板长这样：

```
┌──────────────────────────────────────────────┐
│  屏幕截图预览（大图，居中）                    │  ← 点图 = 把鼠标移过去
│  [刷新截图]  [x] 自动刷新(30s)  12:00:01 2560×1600 │
├──────────────────────────────────────────────┤
│  缓动 ease_ms / 静止渐隐 idle_seconds / …      │
│  皮肤下拉 + [保存]                             │
└──────────────────────────────────────────────┘
```

### 接口（host 侧，`lib/index.js`，前缀 `/api/whale-cursor`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/config` | 当前配置 + 皮肤列表（读 `skin.json`）+ 屏幕几何 |
| POST | `/config` | 校验 → 写回 `~/.config/whale-cursor.conf`（保留未知键）→ 重启 `whale-cursor`（user systemd） |
| GET | `/screenshot` | 现截一张（`spectacle`）→ 生成**预览 JPEG（1280 宽 q75，约 110KB）** + **高清 PNG（全尺寸，约 1.8MB）** → 返回 `url`/`hdUrl`/宽高/字节。⚠️ 点图（`/click`）后前端会**立刻再抓一帧**（`capture(true)`，约 1s 看到结果），所以限流从 2000ms/20 放宽到 **500ms/60** |
| GET | `/screenshot.jpg` | 最近一张**预览** JPEG（默认前端只取它） |
| GET | `/screenshot.png` | 最近一张**高清** PNG（点「查看高清」才取） |
| POST | `/cursor_move` `{x,y}` | `ai-mouse move` + 写 `/tmp/whale-cursor.pos`（逻辑坐标） |
| POST | `/click` `{x?,y?,button?}` | 可选先 move → `ai-mouse click/rclick/dclick` |

安全：每个请求自己校验 host 侧鉴权（该前缀会绕过宿主 `/api` 的 cookie 校验，插件内 fail-closed）；x/y 限屏幕内；限流（最小间隔 + 窗口配额）。

### 磁盘与自动清理

- 每张截图 = 一组 `shot-<ts>.jpg`（预览）+ `shot-<ts>.png`（高清）；只保留最近 **3 组**（`KEEP_SHOTS`）
- 清理时机：**每次截图后** + **插件加载（apply）时** 各扫一次，旧的一组两个文件一起删
- 随手可用 `du -sh ~/.dsh/whale-cursor/screenshots` 看占用（最多约 3×2MB）

### 安装 / 验证

```bash
# dsh3 测试实例（数据 ~/.dsh-test）
dsh plugin --profile web add /main/app/github/dsh-whale-pointer/dsh
# 起 dsh3 → 打开插件页 → 看到中间截图 + 配置表单
```

- 测试：`cd dsh && npm test` → **18/18**（含 5 条「注入缺陷必 FAIL」守卫 + 独立端口 3199 的 e2e）

### 版本兼容（dsh 0.2.x / 0.3.x）

| 宿主 | 鉴权方式 |
|---|---|
| 0.2.x（dsh3 测试实例） | webServer 不传 peer → 插件自己调 `connection.admit(req)`（缺失 fail-closed 503） |
| 0.3.x（dsh1） | webServer 路由自带鉴权并传 `handler(req, res, peer)` → 插件只判 `peer.principal.kind === 'owner'` |

⚠️ 0.3.x 里**不能**再调 `connection.admit()`：它内部读 `this.authentication` 会触发 cordis 的
`cannot get property "connection.authentication" without inject`（除非在 inject 里声明 connection）。
- ⚠️ 本机 dsh3（node，3082）与 **dsh3-go** 抢 3082 → 验证时用 `--port 3190` 临时起（`DSH_HOME=~/.dsh-test`）。
- dsh1 的正式安装/重启要另行确认（重启 dsh-web 会切断当前会话）。

---

## 八、相关

- 设计/踩坑记录：本文 §五「注意」
- 上游相关：`whale-cursor` 概念来自 DeepSeek 鲸鱼（"大肥鱼"）
