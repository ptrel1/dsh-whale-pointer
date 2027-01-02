/**
 * dsh-whale-cursor — Host half.
 *
 * 把桌面上的「大肥鱼假指针」(~/.local/bin/whale-cursor) 与真鼠标注入
 * (~/.local/bin/ai-mouse) 暴露成 dsh 插件接口，供插件页（client half）使用：
 *
 *   GET  /api/whale-cursor/config          当前配置 + 可用皮肤 + 屏幕几何 + 服务状态
 *   POST /api/whale-cursor/config          校验后写回 ~/.config/whale-cursor.conf，并重启服务
 *   GET  /api/whale-cursor/screenshot      现截一张屏幕截图（写盘后返回可取图 URL）
 *   GET  /api/whale-cursor/screenshot.png  最近一次截图的 PNG 本体
 *   POST /api/whale-cursor/cursor_move     {x,y} 把真指针移到 (x,y) 并更新假指针目标
 *   POST /api/whale-cursor/click           {x?,y?,button?} 可选先移动再点击
 *
 * 安全（见 ptrelskill/cross/dsh-plugin-dev-guide.md §4）：
 *   - 本插件注册的是 webServer 的 prefix 路由。webserver 的匹配顺序是
 *     exact → 最长 prefix（packages/host/webserver/src/index.ts:319），所以
 *     /api/whale-cursor 会**绕过**宿主挂在 /api 上的 cookie 鉴权；因此每个请求
 *     都自己调 connection.admit(req) 补上同一套 Host/Origin 围栏 + cookie 校验。
 *     connection 服务取不到时 fail-closed（503），绝不"没配就免密"。
 *   - 坐标必须落在屏幕内（整数，0..宽-1 / 0..高-1）；皮肤只接受扫描出来的 id，
 *     写进 conf 的路径来自文件系统枚举，不拼用户输入。
 *   - 截图与鼠标动作都有最小间隔 + 窗口配额（限流）。
 *
 * 坐标约定：接口里的 x/y 都是**物理屏幕像素**（与截图、ai-mouse 一致）；
 * 假指针的位置文件 /tmp/whale-cursor.pos 用的是**逻辑像素**（KDE scale=1.3），
 * 由 toLogical() 换算，否则鱼会出现在错误的位置。
 */

import { spawn } from 'node:child_process'
import {
  createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

/** Cordis plugin name. */
export const name = 'whale-cursor'

/** 只依赖 webServer；connection 用 ctx.get 运行时取（缺失则 fail-closed 503，不拖垮整个插件加载）。 */
export const inject = ['webServer']

/** 路由前缀（避免宿主已有概念词：present / session / workspace ...）。 */
export const API_PREFIX = '/api/whale-cursor'

/** 版本号唯一事实源 = package.json（见 dsh-plugin-dev-guide §7.1）。 */
export const PLUGIN_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version

/** 与 core/src/main.cpp 的 Cfg 缺省值一致（仅在 conf 缺键时用于展示，不主动写盘）。 */
export const CONF_DEFAULTS = {
  ease_ms: 90,
  idle_seconds: 3,
  fade_seconds: 0.8,
  idle_opacity: 0.2,
  hide_seconds: 1800,
  frame_ms: 50,
}

/** 允许写入的数值键与取值范围（对齐 main.cpp 的语义：0 表示该功能关闭）。 */
export const NUMERIC_RULES = {
  ease_ms: { min: 10, max: 5000, integer: true },
  idle_seconds: { min: 0, max: 3600 },
  fade_seconds: { min: 0, max: 30 },
  idle_opacity: { min: 0, max: 1 },
  hide_seconds: { min: 0, max: 86400 },
  frame_ms: { min: 10, max: 5000, integer: true },
}

/**
 * 屏幕几何兜底值（本机 KDE：物理 2560x1600、scale 1.3 → 逻辑 1970x1231）。
 * kscreen-doctor 读不到时用它，并在响应里标 source='fallback'，不假装是实测值。
 */
const FALLBACK_SCREEN = {
  physical: { width: 2560, height: 1600 },
  logical: { width: 1970, height: 1231 },
  source: 'fallback',
}

/** 截图最小间隔与窗口配额：一次 spectacle 约 0.8s 且要起进程，不能刷。
 *  20270102：从 2000ms/20 放宽到 500ms/60 —— 前端「点图 = 点击并把结果重新抓一帧」，
 *  一次操作一次截图（~0.8s），2s 的最小间隔会把连续操作的补帧直接 429 掉。 */
const SCREENSHOT_MIN_INTERVAL_MS = 500
const SCREENSHOT_WINDOW_MS = 60000
const SCREENSHOT_WINDOW_MAX = 60
/** 鼠标动作的最小间隔与窗口配额。 */
const ACTION_MIN_INTERVAL_MS = 80
const ACTION_WINDOW_MS = 60000
const ACTION_WINDOW_MAX = 120

/** 保留最近几张截图（磁盘占用：一张 2560x1600 的 PNG 约 2~4MB + 预览 JPEG ~100KB）。 */
const KEEP_SHOTS = 3

/** 预览图：JPEG 宽 1280 / 质量 75（实测 2560x1600 截屏 1.77MB → 111KB，约 1/16）。
 *  默认只传预览；点「查看高清」再单独取全尺寸 PNG（浏览器缓存 no-store，按需加载）。 */
export const PREVIEW_WIDTH = 1280
export const PREVIEW_QUALITY = 75

// ---------------------------------------------------------------------------
// 路径与运行环境（全部可用环境变量覆盖，便于测试注入；默认就是本机真实路径）
// ---------------------------------------------------------------------------

/**
 * 解析所有外部路径。
 * @param env - 环境变量表（默认 process.env）。
 * @returns 路径与可执行文件位置。
 */
export function resolvePaths(env = process.env) {
  const home = env.HOME && env.HOME.length > 0 ? env.HOME : homedir()
  const dshHome = env.DSH_HOME && env.DSH_HOME.length > 0 ? env.DSH_HOME : join(home, '.dsh')
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000
  return {
    home,
    conf: env.WHALE_CURSOR_CONF || join(home, '.config', 'whale-cursor.conf'),
    skinsDir: env.WHALE_CURSOR_SKINS || join(home, '.local', 'share', 'whale-cursor', 'skins'),
    posFile: env.WHALE_CURSOR_POS || '/tmp/whale-cursor.pos',
    stateDir: join(dshHome, 'whale-cursor'),
    bin: env.WHALE_CURSOR_BIN || join(home, '.local', 'bin', 'whale-cursor'),
    aiMouse: env.WHALE_CURSOR_AI_MOUSE || join(home, '.local', 'bin', 'ai-mouse'),
    spectacle: env.WHALE_CURSOR_SPECTACLE || 'spectacle',
    magick: env.WHALE_CURSOR_MAGICK || 'magick',
    kscreenDoctor: env.WHALE_CURSOR_KSCREEN || 'kscreen-doctor',
    // 以下两个只给测试注入桩脚本用，正常情况就是系统自带的 systemctl / systemd-run。
    systemctl: env.WHALE_CURSOR_SYSTEMCTL || 'systemctl',
    systemdRun: env.WHALE_CURSOR_SYSTEMD_RUN || 'systemd-run',
    runtimeDir: env.XDG_RUNTIME_DIR || `/run/user/${uid}`,
  }
}

/** Wayland socket 名（spectacle / systemd-run 都要求 WAYLAND_DISPLAY，缺了直接失败）。 */
export function waylandDisplay(runtimeDir) {
  try {
    const hit = readdirSync(runtimeDir).filter(f => /^wayland-\d+$/.test(f)).sort()[0]
    if (hit !== undefined) return hit
  } catch {
    // 目录不存在（非图形会话）时落到缺省名，由子进程自己报错。
  }
  return 'wayland-1'
}

/** 调 systemctl / systemd-run / spectacle 时补齐的用户会话环境。 */
export function userEnv(paths) {
  return {
    ...process.env,
    XDG_RUNTIME_DIR: paths.runtimeDir,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${paths.runtimeDir}/bus`,
    WAYLAND_DISPLAY: waylandDisplay(paths.runtimeDir),
  }
}

// ---------------------------------------------------------------------------
// 子进程
// ---------------------------------------------------------------------------

/**
 * 起一个子进程并等它结束（不抛异常，统一返回 {code, stdout, stderr}）。
 * 超时后 SIGKILL，返回 code=-1 + timedOut=true，由调用方决定怎么报。
 */
export function run(command, args, options = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let done = false
    const finish = (result) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(result)
    }
    let child
    try {
      child = spawn(command, args, {
        env: options.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error), timedOut: false })
      return
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      finish({ code: -1, stdout, stderr: `${stderr}\ntimeout after ${options.timeoutMs ?? 10000}ms`, timedOut: true })
    }, options.timeoutMs ?? 10000)
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', (error) => finish({ code: -1, stdout, stderr: String(error), timedOut: false }))
    child.on('close', (code) => finish({ code: code ?? -1, stdout, stderr, timedOut: false }))
  })
}

// ---------------------------------------------------------------------------
// 配置文件：解析 / 合并写回（保留未改的键、注释与顺序）
// ---------------------------------------------------------------------------

/**
 * 解析 whale-cursor.conf（`key=value`，# 开头为注释，值里 # 之后视为行内注释）。
 * @returns 键值表（值都是去掉首尾空白的字符串）。
 */
export function parseConf(text) {
  const map = {}
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1)
    const hash = value.indexOf('#')
    if (hash >= 0 && !value.trim().startsWith('#')) value = value.slice(0, hash)
    map[key] = value.trim()
  }
  return map
}

/**
 * 把 updates 合并进 conf 原文：已存在的键**原位替换**，不存在的键追加到末尾；
 * 其它行（注释、未知键、空行）一字不改。返回新文本。
 */
export function updateConfText(text, updates) {
  const keys = Object.keys(updates)
  const lines = String(text ?? '').split('\n')
  const pending = new Set(keys)
  const out = lines.map((line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) return line
    const eq = trimmed.indexOf('=')
    if (eq < 0) return line
    const key = trimmed.slice(0, eq).trim()
    if (!pending.has(key)) return line
    pending.delete(key)
    return `${key}=${updates[key]}`
  })
  // 末尾空行去掉后再追加，避免留下双空行
  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  for (const key of keys) {
    if (pending.has(key)) out.push(`${key}=${updates[key]}`)
  }
  return `${out.join('\n')}\n`
}

/** 原子写：先写 .tmp 再 rename，避免 whale-cursor 读到半截配置。 */
export function writeTextAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
}

// ---------------------------------------------------------------------------
// 皮肤
// ---------------------------------------------------------------------------

/**
 * 扫皮肤目录：子目录（PNG 帧序列，读 skin.json 的 name/frame_ms/source）+ *.svg 静态皮肤。
 * @returns 皮肤数组，每项带 id / kind / name / frame_ms / source / path。
 */
export function listSkins(skinsDir) {
  const out = []
  let entries = []
  try {
    entries = readdirSync(skinsDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      const dir = join(skinsDir, entry.name)
      let meta = {}
      try {
        meta = JSON.parse(readFileSync(join(dir, 'skin.json'), 'utf8'))
      } catch {
        meta = {}
      }
      out.push({
        id: entry.name,
        kind: 'dir',
        name: typeof meta.name === 'string' && meta.name.length > 0 ? meta.name : entry.name,
        frame_ms: Number.isFinite(Number(meta.frame_ms)) ? Number(meta.frame_ms) : null,
        source: typeof meta.source === 'string' ? meta.source : null,
        path: dir,
      })
    } else if (entry.isFile() && entry.name.endsWith('.svg')) {
      const id = entry.name.slice(0, -4)
      out.push({
        id,
        kind: 'svg',
        name: id,
        frame_ms: null,
        source: null,
        path: join(skinsDir, entry.name),
      })
    }
  }
  return out
}

/** 把 conf 里的 skin 值（绝对路径）反查成扫描出来的皮肤 id；查不到返回 null。 */
export function skinIdOf(value, skins) {
  if (typeof value !== 'string' || value.length === 0) return null
  const hit = skins.find(s => s.path === value || basename(s.path) === value)
  return hit === undefined ? null : hit.id
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

/**
 * 校验 POST /config 的 body。
 * @param patch - 客户端提交的字段。
 * @param skins - listSkins() 的结果（皮肤只认这里的 id）。
 * @returns {ok:true, updates} 或 {ok:false, errors}；updates 的 skin 是扫描出的绝对路径。
 */
export function validateConfigPatch(patch, skins) {
  const errors = []
  const updates = {}
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, errors: ['body 必须是 JSON 对象'] }
  }
  for (const key of Object.keys(patch)) {
    if (key === 'skin') continue
    if (!(key in NUMERIC_RULES)) {
      errors.push(`未知字段: ${key}`)
      continue
    }
    const value = patch[key]
    const rule = NUMERIC_RULES[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push(`${key} 必须是数字`)
      continue
    }
    if (value < rule.min || value > rule.max) {
      errors.push(`${key} 超出范围 [${rule.min}, ${rule.max}]`)
      continue
    }
    if (rule.integer && !Number.isInteger(value)) {
      errors.push(`${key} 必须是整数`)
      continue
    }
    updates[key] = value
  }
  if ('skin' in patch) {
    const id = patch.skin
    if (typeof id !== 'string' || id.length === 0) {
      errors.push('skin 必须是非空字符串（皮肤 id）')
    } else {
      const hit = skins.find(s => s.id === id)
      if (hit === undefined) errors.push(`未知皮肤: ${id}`)
      else {
        updates.skin = hit.path
        // 与 whale-cursor-skin 一致：换皮肤时把该皮肤的 frame_ms 一起带过去
        if (hit.frame_ms !== null && !('frame_ms' in patch)) updates.frame_ms = hit.frame_ms
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors }
  if (Object.keys(updates).length === 0) return { ok: false, errors: ['没有可写的字段'] }
  return { ok: true, updates }
}

/** 坐标校验：必须是屏幕内的整数（物理像素）。 */
export function validatePoint(body, screen) {
  const errors = []
  const { width, height } = screen.physical
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, errors: ['body 必须是 JSON 对象'] }
  }
  for (const key of ['x', 'y']) {
    const value = body[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push(`${key} 必须是数字`)
      continue
    }
    if (!Number.isInteger(value)) {
      errors.push(`${key} 必须是整数`)
      continue
    }
    const limit = key === 'x' ? width : height
    if (value < 0 || value > limit - 1) {
      errors.push(`${key} 超出屏幕范围 [0, ${limit - 1}]`)
    }
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, x: body.x, y: body.y }
}

/** 物理像素 → 逻辑像素（假指针位置文件用的坐标系）。 */
export function toLogical(x, y, screen) {
  const scale = screen.physical.width / screen.logical.width
  const lx = Math.round(x / scale)
  const ly = Math.round(y / scale)
  return {
    x: Math.min(screen.logical.width - 1, Math.max(0, lx)),
    y: Math.min(screen.logical.height - 1, Math.max(0, ly)),
  }
}

// ---------------------------------------------------------------------------
// 屏幕几何 / 截图 / 位置文件
// ---------------------------------------------------------------------------

/**
 * 从 `kscreen-doctor -o` 的输出里取物理模式与逻辑几何。
 * ⚠️ kscreen-doctor 的输出带 ANSI 颜色转义（如 `Geometry: \x1b[0;0m0,0 1970x1231`），
 * 不先剥掉的话正则永远匹配不到 —— 会静默落到兜底值（本机实测踩过）。
 * 解析不到就返回 undefined（调用方回落 FALLBACK_SCREEN）。
 */
export function parseScreen(text) {
  const plain = String(text ?? '').replace(/\u001b\[[0-9;]*m/g, '')
  const mode = /(\d+)x(\d+)@[\d.]+[*!]/.exec(plain)
  const geo = /Geometry:\s*-?\d+,-?\d+\s+(\d+)x(\d+)/.exec(plain)
  if (mode === null || geo === null) return undefined
  return {
    physical: { width: Number(mode[1]), height: Number(mode[2]) },
    logical: { width: Number(geo[1]), height: Number(geo[2]) },
    source: 'kscreen-doctor',
  }
}

/** 当前屏幕几何（带兜底与来源标注）。 */
export async function screenInfo(paths) {
  const result = await run(paths.kscreenDoctor, ['-o'], { timeoutMs: 4000, env: userEnv(paths) })
  if (result.code === 0) {
    const parsed = parseScreen(result.stdout)
    if (parsed !== undefined) return parsed
  }
  return FALLBACK_SCREEN
}

/** PNG 的宽高直接读 IHDR（偏移 16/20），不引任何图像库。 */
export function pngSize(buffer) {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/** 截图目录里最近的一张（stem 带时间戳，按名倒序）；返回预览 jpg 与高清 png 两个产物。 */
export function latestShot(paths) {
  const dir = join(paths.stateDir, 'screenshots')
  let stems = []
  try {
    stems = [...new Set(readdirSync(dir)
      .filter(f => /^shot-\d+\.(jpg|png)$/.test(f))
      .map(f => f.replace(/\.(jpg|png)$/, '')))]
      .sort().reverse()
  } catch {
    return null
  }
  if (stems.length === 0) return null
  const stem = stems[0]
  const pick = ext => {
    const file = join(dir, `${stem}.${ext}`)
    try { return { file, bytes: statSync(file).size } } catch { return null }
  }
  const jpg = pick('jpg')
  const png = pick('png')
  if (jpg === null && png === null) return null
  let mtimeMs = 0
  try { mtimeMs = Math.round(statSync((jpg ?? png).file).mtimeMs) } catch { /* 刚被清理 */ }
  return { stem, jpg, png, mtimeMs }
}

function pruneShots(paths) {
  const dir = join(paths.stateDir, 'screenshots')
  try {
    const stems = [...new Set(readdirSync(dir)
      .filter(f => /^shot-\d+\.(jpg|png)$/.test(f))
      .map(f => f.replace(/\.(jpg|png)$/, '')))]
      .sort().reverse()
    for (const stale of stems.slice(KEEP_SHOTS)) {
      for (const ext of ['jpg', 'png']) {
        try { unlinkSync(join(dir, `${stale}.${ext}`)) } catch { /* 该扩展名的文件不存在 */ }
      }
    }
  } catch {
    // 清理失败不影响本次截图
  }
}

/**
 * 现截一张屏幕截图：spectacle 出全尺寸 PNG（高清），再压一张 JPEG 宽 1280 的预览。
 * 默认前端只加载预览（省 ~94% 流量）；「查看高清」时才去取 PNG。
 * @returns {ok:true, ...} 或 {ok:false, error}。
 */
export async function captureScreenshot(paths) {
  const dir = join(paths.stateDir, 'screenshots')
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch (error) {
    return { ok: false, error: `建截图目录失败: ${String(error)}` }
  }
  const startedAt = Date.now()
  const pngFile = join(dir, `shot-${startedAt}.png`)
  const result = await run(paths.spectacle, ['-b', '-n', '-f', '-o', pngFile], {
    timeoutMs: 15000,
    env: userEnv(paths),
  })
  if (result.code !== 0 || !existsSync(pngFile)) {
    return {
      ok: false,
      error: `spectacle 截图失败 (code ${result.code}): ${result.stderr.trim().slice(0, 300)}`,
    }
  }
  let buffer
  try {
    buffer = readFileSync(pngFile)
  } catch (error) {
    return { ok: false, error: `读截图失败: ${String(error)}` }
  }
  const size = pngSize(buffer)
  if (size === null) return { ok: false, error: 'spectacle 产出的不是 PNG' }

  // 预览图：JPEG 宽 1280、质量 75。转换失败就退回 PNG（功能不受影响，只是费流量）。
  const jpgFile = join(dir, `shot-${startedAt}.jpg`)
  let preview = {
    file: pngFile,
    bytes: buffer.length,
    mime: 'image/png',
    width: size.width,
    height: size.height,
    url: `${API_PREFIX}/screenshot.png?v=${startedAt}`,
  }
  try {
    const conv = await run(paths.magick, [
      pngFile, '-resize', `${PREVIEW_WIDTH}x>`, '-quality', String(PREVIEW_QUALITY), jpgFile,
    ], { timeoutMs: 10000 })
    if (conv.code === 0 && existsSync(jpgFile)) {
      const jpgBytes = statSync(jpgFile).size
      const scale = Math.min(1, PREVIEW_WIDTH / size.width)
      preview = {
        file: jpgFile,
        bytes: jpgBytes,
        mime: 'image/jpeg',
        width: Math.round(size.width * scale),
        height: Math.round(size.height * scale),
        url: `${API_PREFIX}/screenshot.jpg?v=${startedAt}`,
      }
    }
  } catch {
    // 压缩工具不可用 —— 用 PNG 预览兜底
  }

  pruneShots(paths)
  return {
    ok: true,
    file: preview.file,
    url: preview.url,
    hdUrl: `${API_PREFIX}/screenshot.png?v=${startedAt}`,
    bytes: preview.bytes,
    width: preview.width,
    height: preview.height,
    mime: preview.mime,
    fullBytes: buffer.length,
    fullWidth: size.width,
    fullHeight: size.height,
    ms: Date.now() - startedAt,
    capturedAt: new Date(startedAt).toISOString(),
    stamp: startedAt,
    name: basename(preview.file),
  }
}

/** 读假指针当前位置（逻辑坐标），没有位置文件返回 null。 */
export function readPos(paths) {
  try {
    const parts = readFileSync(paths.posFile, 'utf8').trim().split(/\s+/)
    if (parts.length < 2) return null
    const x = Number(parts[0])
    const y = Number(parts[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    return { x, y }
  } catch {
    return null
  }
}

/** 写假指针目标位置（原子替换；whale-cursor 每 16ms 读一次）。 */
export function writePos(paths, x, y) {
  const tmp = `${paths.posFile}.tmp-${process.pid}`
  writeFileSync(tmp, `${x} ${y}\n`, 'utf8')
  renameSync(tmp, paths.posFile)
}

// ---------------------------------------------------------------------------
// whale-cursor 用户服务
// ---------------------------------------------------------------------------

/** 查用户单元状态：active / inactive / absent（没装这个单元）/ unknown。 */
export async function serviceStatus(paths) {
  const env = userEnv(paths)
  const show = await run(paths.systemctl, ['--user', 'show', '-p', 'LoadState', '--value', 'whale-cursor'], {
    timeoutMs: 4000,
    env,
  })
  const loadState = show.stdout.trim()
  if (show.code !== 0) return { unit: 'whale-cursor', loadState: 'unknown', active: 'unknown' }
  if (loadState !== 'loaded') return { unit: 'whale-cursor', loadState: loadState || 'absent', active: 'inactive' }
  const active = await run(paths.systemctl, ['--user', 'is-active', 'whale-cursor'], { timeoutMs: 4000, env })
  return { unit: 'whale-cursor', loadState: 'loaded', active: active.stdout.trim() || 'inactive' }
}

/**
 * 重启 whale-cursor 用户单元（写配置后调用）。
 *
 * 三种情况：
 *   1. 单元已存在且在跑 → restart
 *   2. 单元已存在但没在跑 → start
 *   3. 单元根本不存在（本机常见：它是 systemd-run 起的临时单元，重启后就没了）
 *      → 用 systemd-run 起一个同名的临时单元（与 devices/yilong15pro/desktop-control.md 的起法一致）
 *
 * 全部走 systemctl --user，**不用 sudo**（会改属主/写进 root 的会话）。
 */
export async function restartService(paths) {
  const env = userEnv(paths)
  const status = await serviceStatus(paths)
  if (status.loadState === 'loaded') {
    const action = status.active === 'active' ? 'restart' : 'start'
    const result = await run(paths.systemctl, ['--user', action, 'whale-cursor'], { timeoutMs: 10000, env })
    return {
      action,
      ok: result.code === 0,
      detail: (result.stderr || result.stdout).trim().slice(0, 200),
      status: await serviceStatus(paths),
    }
  }
  const started = await run(paths.systemdRun, [
    '--user',
    '--unit=whale-cursor',
    '--collect',
    `--setenv=WAYLAND_DISPLAY=${waylandDisplay(paths.runtimeDir)}`,
    `--setenv=XDG_RUNTIME_DIR=${paths.runtimeDir}`,
    paths.bin,
  ], { timeoutMs: 10000, env })
  return {
    action: 'transient-start',
    ok: started.code === 0,
    detail: (started.stderr || started.stdout).trim().slice(0, 200),
    status: await serviceStatus(paths),
  }
}

// ---------------------------------------------------------------------------
// 限流
// ---------------------------------------------------------------------------

/**
 * 滑窗限流 + 最小间隔。
 * @param options - {windowMs, max, minIntervalMs, now}
 * @returns {check(): {ok:true} | {ok:false, retryAfterMs}}
 */
export function createLimiter(options) {
  const now = options.now ?? (() => Date.now())
  const hits = []
  let last = 0
  return {
    check() {
      const t = now()
      while (hits.length > 0 && t - hits[0] >= options.windowMs) hits.shift()
      if (options.minIntervalMs > 0 && last !== 0 && t - last < options.minIntervalMs) {
        return { ok: false, retryAfterMs: options.minIntervalMs - (t - last) }
      }
      if (hits.length >= options.max) {
        return { ok: false, retryAfterMs: Math.max(1, options.windowMs - (t - hits[0])) }
      }
      hits.push(t)
      last = t
      return { ok: true }
    },
  }
}

// ---------------------------------------------------------------------------
// HTTP 辅助
// ---------------------------------------------------------------------------

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(body.length),
  })
  res.end(body)
}

function sendText(res, status, text) {
  const body = Buffer.from(text, 'utf8')
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(body.length) })
  res.end(body)
}

/** 读 JSON body（只读一次，见 dsh-plugin-dev-guide §2.4），超过上限直接拒绝。 */
export function readJson(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function serviceOf(ctx, key) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(key) : undefined
  } catch {
    return undefined
  }
}

/**
 * dsh 0.3.x 的路由鉴权：webServer 已完成认证并把 peer 传进 handler，
 * 这里只判 principal —— 能移动真鼠标/截图，只允许 owner。
 * @returns undefined = 放行；403 = 非 owner。
 */
export function ownerRejection(peer) {
  return peer !== null && typeof peer === 'object' && peer.principal?.kind === 'owner' ? undefined : 403
}

/**
 * 补上宿主 /api 前缀上的那套鉴权（本插件的 prefix 路由绕过了它）。
 * 仅用于 dsh 0.2.x（webServer 不传 peer 时）。
 * @returns undefined = 放行；否则是应回给客户端的 HTTP 状态码（401/403/503）。
 */
export function authorizeRequest(ctx, req) {
  const connection = serviceOf(ctx, 'connection')
  if (connection === undefined || typeof connection.admit !== 'function') return 503
  const admission = connection.admit(req)
  if (admission !== null && typeof admission === 'object' && 'rejection' in admission) {
    return admission.rejection === 403 ? 403 : 401
  }
  return undefined
}

// ---------------------------------------------------------------------------
// 业务处理
// ---------------------------------------------------------------------------

/** 当前状态：配置值 + 皮肤 + 屏幕 + 假指针位置 + 服务状态。 */
export async function buildState(paths) {
  const conf = parseConf(readTextOrEmpty(paths.conf))
  const skins = listSkins(paths.skinsDir)
  const values = {}
  for (const key of Object.keys(NUMERIC_RULES)) {
    const raw = conf[key]
    const parsed = raw === undefined ? Number.NaN : Number(raw)
    values[key] = Number.isFinite(parsed) ? parsed : CONF_DEFAULTS[key]
  }
  return {
    ok: true,
    version: PLUGIN_VERSION,
    confPath: paths.conf,
    skinsDir: paths.skinsDir,
    values,
    skin: { id: skinIdOf(conf.skin, skins), path: conf.skin ?? null },
    skins,
    screen: await screenInfo(paths),
    pos: readPos(paths),
    service: await serviceStatus(paths),
    serverTime: new Date().toISOString(),
  }
}

function readTextOrEmpty(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/** POST /config：校验 → 原子写回（保留未改的键）→ 重启服务 → 返回新状态。 */
export async function applyConfigPatch(paths, patch) {
  const skins = listSkins(paths.skinsDir)
  const verdict = validateConfigPatch(patch, skins)
  if (!verdict.ok) return { status: 400, body: { ok: false, error: verdict.errors.join('; '), errors: verdict.errors } }
  try {
    mkdirSync(dirname(paths.conf), { recursive: true })
    const next = updateConfText(readTextOrEmpty(paths.conf), verdict.updates)
    writeTextAtomic(paths.conf, next)
  } catch (error) {
    return { status: 500, body: { ok: false, error: `写配置失败: ${String(error)}` } }
  }
  const service = await restartService(paths)
  const state = await buildState(paths)
  return { status: 200, body: { ...state, ok: true, written: verdict.updates, service } }
}

/** POST /cursor_move：真指针移到 (x,y)，假指针位置文件写逻辑坐标。 */
export async function moveCursor(paths, body) {
  const screen = await screenInfo(paths)
  const verdict = validatePoint(body, screen)
  if (!verdict.ok) return { status: 400, body: { ok: false, error: verdict.errors.join('; '), errors: verdict.errors } }
  const result = await run(paths.aiMouse, ['move', String(verdict.x), String(verdict.y)], {
    timeoutMs: 5000,
    env: userEnv(paths),
  })
  if (result.code !== 0) {
    return { status: 502, body: { ok: false, error: `ai-mouse move 失败: ${(result.stderr || result.stdout).trim().slice(0, 200)}` } }
  }
  const logical = toLogical(verdict.x, verdict.y, screen)
  try {
    writePos(paths, logical.x, logical.y)
  } catch (error) {
    return { status: 500, body: { ok: false, error: `写位置文件失败: ${String(error)}` } }
  }
  return { status: 200, body: { ok: true, x: verdict.x, y: verdict.y, logical, screen: screen.physical } }
}

/** POST /click：可选先 move，再 click/rclick/dclick。 */
export async function clickCursor(paths, body) {
  const screen = await screenInfo(paths)
  const button = body && body.button !== undefined ? body.button : 'left'
  if (!['left', 'right', 'double'].includes(button)) {
    return { status: 400, body: { ok: false, error: 'button 只能是 left / right / double' } }
  }
  let moved = null
  const hasPoint = body !== null && typeof body === 'object' && (body.x !== undefined || body.y !== undefined)
  if (hasPoint) {
    if (body.x === undefined || body.y === undefined) {
      return { status: 400, body: { ok: false, error: 'x 与 y 必须同时给出' } }
    }
    const move = await moveCursor(paths, { x: body.x, y: body.y })
    if (move.status !== 200) return move
    moved = { x: move.body.x, y: move.body.y, logical: move.body.logical }
  }
  const action = button === 'right' ? 'rclick' : button === 'double' ? 'dclick' : 'click'
  const result = await run(paths.aiMouse, [action], { timeoutMs: 5000, env: userEnv(paths) })
  if (result.code !== 0) {
    return { status: 502, body: { ok: false, error: `ai-mouse ${action} 失败: ${(result.stderr || result.stdout).trim().slice(0, 200)}` } }
  }
  return { status: 200, body: { ok: true, button, action, moved, screen: screen.physical } }
}

/** 路由表：subPath → 允许的方法（用于 405 与 404 的区分）。 */
const ROUTE_METHODS = {
  '/config': ['GET', 'POST'],
  '/screenshot': ['GET'],
  '/screenshot.jpg': ['GET'],
  '/screenshot.png': ['GET'],
  '/cursor_move': ['POST'],
  '/click': ['POST'],
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

/**
 * Cordis apply：挂 prefix 路由，所有状态都在请求时按 resolvePaths() 现算。
 * @param ctx - Cordis 插件上下文。
 */
export function apply(ctx) {
  const server = serviceOf(ctx, 'webServer')
  if (server === undefined || typeof server.register !== 'function') {
    return
  }
  // 兜底清理：启动时先扫一次截图目录（上一进程留下的多余文件）
  try { pruneShots(resolvePaths()) } catch { /* 清理失败不影响插件加载 */ }

  const limiters = {
    screenshot: createLimiter({
      windowMs: SCREENSHOT_WINDOW_MS,
      max: SCREENSHOT_WINDOW_MAX,
      minIntervalMs: SCREENSHOT_MIN_INTERVAL_MS,
    }),
    action: createLimiter({
      windowMs: ACTION_WINDOW_MS,
      max: ACTION_WINDOW_MAX,
      minIntervalMs: ACTION_MIN_INTERVAL_MS,
    }),
  }

  // 回调签名：(req, res, peer)。
  // dsh 0.3.x 起 webServer 路由自带鉴权（默认 auth='required'），并把已认证的 peer 作为第 3 参传入；
  // 0.2.x 的 webServer 不认 auth、只叫 (req,res) → peer 为 undefined，此时回退到自己调 connection.admit。
  // ⚠️ 0.3.x 里不能再调 connection.admit：admit 内部读 this.authentication 会触发 cordis 的
  //    「cannot get property "connection.authentication" without inject」——除非在 inject 里声明 connection。
  const handler = async (req, res, peer) => {
    const url = new URL(req.url ?? '/', 'http://whale-cursor.invalid')
    const subPath = url.pathname.slice(API_PREFIX.length) || '/'
    const method = (req.method || 'GET').toUpperCase()
    try {
      const rejection = peer !== undefined ? ownerRejection(peer) : authorizeRequest(ctx, req)
      if (rejection !== undefined) {
        sendJson(res, rejection, {
          ok: false,
          error: rejection === 503 ? 'connection 服务不可用（fail-closed）' : rejection === 403 ? 'forbidden' : 'unauthorized',
        })
        return
      }
      const allowed = ROUTE_METHODS[subPath]
      if (allowed === undefined) {
        sendJson(res, 404, { ok: false, error: `未知路径: ${subPath}` })
        return
      }
      if (!allowed.includes(method)) {
        sendJson(res, 405, { ok: false, error: `${subPath} 只支持 ${allowed.join(' / ')}` })
        return
      }
      const paths = resolvePaths()

      if (subPath === '/config' && method === 'GET') {
        sendJson(res, 200, await buildState(paths))
        return
      }
      if (subPath === '/config' && method === 'POST') {
        let body
        try {
          body = await readJson(req)
        } catch (error) {
          sendJson(res, 400, { ok: false, error: String(error.message ?? error) })
          return
        }
        const result = await applyConfigPatch(paths, body)
        sendJson(res, result.status, result.body)
        return
      }
      if (subPath === '/screenshot') {
        const verdict = limiters.screenshot.check()
        if (!verdict.ok) {
          sendJson(res, 429, { ok: false, error: '截图太频繁，稍后再试', retryAfterMs: verdict.retryAfterMs })
          return
        }
        const shot = await captureScreenshot(paths)
        sendJson(res, shot.ok ? 200 : 502, shot)
        return
      }
      if (subPath === '/screenshot.jpg' || subPath === '/screenshot.png') {
        const latest = latestShot(paths)
        if (latest === null) {
          sendJson(res, 404, { ok: false, error: '还没有截图，先 GET /screenshot' })
          return
        }
        // .jpg = 预览（1280 JPEG）；.png = 高清全尺寸（没有则退回另一份）
        const want = subPath === '/screenshot.jpg'
          ? (latest.jpg ?? latest.png)
          : (latest.png ?? latest.jpg)
        const mime = want === latest.png ? 'image/png' : 'image/jpeg'
        res.writeHead(200, {
          'content-type': mime,
          'cache-control': 'no-store',
          'content-length': String(want.bytes),
        })
        const stream = createReadStream(want.file)
        stream.on('error', () => { try { res.end() } catch { /* ignore */ } })
        stream.pipe(res)
        return
      }
      if (subPath === '/cursor_move') {
        const verdict = limiters.action.check()
        if (!verdict.ok) {
          sendJson(res, 429, { ok: false, error: '动作太频繁，稍后再试', retryAfterMs: verdict.retryAfterMs })
          return
        }
        let body
        try {
          body = await readJson(req)
        } catch (error) {
          sendJson(res, 400, { ok: false, error: String(error.message ?? error) })
          return
        }
        const result = await moveCursor(paths, body)
        sendJson(res, result.status, result.body)
        return
      }
      if (subPath === '/click') {
        const verdict = limiters.action.check()
        if (!verdict.ok) {
          sendJson(res, 429, { ok: false, error: '动作太频繁，稍后再试', retryAfterMs: verdict.retryAfterMs })
          return
        }
        let body
        try {
          body = await readJson(req)
        } catch (error) {
          sendJson(res, 400, { ok: false, error: String(error.message ?? error) })
          return
        }
        const result = await clickCursor(paths, body)
        sendJson(res, result.status, result.body)
        return
      }
      sendJson(res, 404, { ok: false, error: `未知路径: ${subPath}` })
    } catch (error) {
      try {
        sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      } catch {
        try { sendText(res, 500, 'internal error') } catch { /* 连接已断 */ }
      }
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => server.register({ kind: 'prefix', path: API_PREFIX, auth: 'required', handler }), 'whale-cursor: api routes')
  } else {
    server.register({ kind: 'prefix', path: API_PREFIX, auth: 'required', handler })
  }
}

export default { name, inject, apply }
