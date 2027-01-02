#!/usr/bin/env node
/**
 * dsh-whale-cursor 测试网（node test/run.mjs，零依赖）。
 *
 * 三层（见 ptrelskill/cross/dsh-plugin-dev-guide.md §6）：
 *   1. 纯函数单测：conf 解析/合并写回、校验、皮肤扫描、坐标换算、限流器
 *   2. 守卫变异测试（§4.5「注入缺陷必 FAIL」）：把 lib/index.js 复制一份并
 *      故意破坏某条守卫，断言**坏版本确实 FAIL、好版本确实 PASS**
 *   3. e2e：桩 ctx + 桩外部命令（spectacle / ai-mouse / ksystemctl …）+
 *      独立端口 3199（绝不碰 3080/3081/3082）
 *
 * 所有外部命令都用桩脚本，不真的截图、不动真鼠标、不重启服务。
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
  chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_DIR = dirname(HERE)
const SRC_INDEX = join(PKG_DIR, 'lib', 'index.js')
const PORT = Number(process.env.WHALE_CURSOR_TEST_PORT || 3199)
/** 动作接口最小间隔 80ms（ACTION_MIN_INTERVAL_MS），连续调用之间等一下；不是时间逻辑，只是避开限流。 */
const pause = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))

const results = []
function test(name, fn) {
  return { name, fn }
}

async function runAll(tests) {
  let failed = 0
  for (const item of tests) {
    try {
      await item.fn()
      results.push(`  PASS  ${item.name}`)
    } catch (error) {
      failed += 1
      results.push(`  FAIL  ${item.name}\n        ${String(error?.message ?? error).split('\n').join('\n        ')}`)
    }
    console.log(results[results.length - 1])   // 逐条打印，卡住时能看出卡在哪
  }
  console.log(`\n${results.length - failed}/${results.length} 通过`)
  return failed
}

// ---------------------------------------------------------------------------
// 测试夹具
// ---------------------------------------------------------------------------

/** 造一张「够 pngSize() 解析」的 PNG：签名 + IHDR。 */
function fakePng(width, height) {
  const buf = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf[24] = 8; buf[25] = 6
  return buf
}

function writeExec(file, text) {
  writeFileSync(file, text, 'utf8')
  chmodSync(file, 0o755)
}

/** 搭一套临时环境（conf / skins / 桩脚本 / 日志），返回路径与清理函数。 */
function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'whale-cursor-test-'))
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh')
  const bin = join(root, 'bin')
  const log = join(root, 'calls.log')
  const skinsDir = join(home, '.local', 'share', 'whale-cursor', 'skins')
  mkdirSync(join(skinsDir, 'winter'), { recursive: true })
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(home, '.config'), { recursive: true })
  writeFileSync(join(skinsDir, 'winter', 'skin.json'), JSON.stringify({ name: '冬装大肥鱼', frame_ms: 50, source: 'test' }))
  writeFileSync(join(skinsDir, 'chubby.svg'), '<svg viewBox="0 0 1 1"></svg>')
  const conf = join(home, '.config', 'whale-cursor.conf')
  writeFileSync(conf, [
    '# 大肥鱼指针配置',
    'ease_ms=90',
    'idle_seconds=3.0',
    'custom_unknown=keepme',
    'skin=' + join(skinsDir, 'chubby.svg'),
    '',
  ].join('\n'))
  const pos = join(root, 'whale-cursor.pos')

  writeExec(join(bin, 'ai-mouse'), `#!/bin/sh\necho "ai-mouse $@" >> "${log}"\nexit 0\n`)
  writeExec(join(bin, 'spectacle'), [
    '#!/bin/sh',
    'out=""',
    'while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done',
    `echo "spectacle $out" >> "${log}"`,
    `cp "${join(root, 'shot.png')}" "$out"`,
    'exit 0',
  ].join('\n'))
  writeExec(join(bin, 'magick'), [
    '#!/bin/sh',
    `echo "magick $@" >> "${log}"`,
    // 最后一个参数是输出文件；写一个 1x1 的假 JPEG（非空即可）
    'out=""',
    'for a in "$@"; do out="$a"; done',
    'printf "\\377\\330\\377\\340\\000\\020JFIF\\000\\001\\001\\000\\000\\001\\000\\001\\000\\000\\377\\331" > "$out"',
    'exit 0',
  ].join('\n'))
  writeExec(join(bin, 'kscreen-doctor'), [
    '#!/bin/sh',
    'printf "Output: 1 eDP-2\\n"',
    'printf "\\tModes: 1:2560x1600@240.00*!  2:1920x1080@60.00\\n"',
    'printf "\\tGeometry: 0,0 1970x1231\\n"',
    'printf "\\tScale: 1.3\\n"',
    'exit 0',
  ].join('\n'))
  writeExec(join(bin, 'systemctl'), [
    '#!/bin/sh',
    `echo "systemctl $@" >> "${log}"`,
    'if [ "$2" = "show" ]; then echo "not-found"; exit 1; fi',
    'if [ "$2" = "is-active" ]; then echo "inactive"; exit 3; fi',
    'exit 0',
  ].join('\n'))
  writeExec(join(bin, 'systemd-run'), `#!/bin/sh\necho "systemd-run $@" >> "${log}"\nexit 0\n`)
  writeFileSync(join(root, 'shot.png'), fakePng(2560, 1600))

  const env = {
    HOME: home,
    DSH_HOME: dshHome,
    XDG_RUNTIME_DIR: join(root, 'runtime'),
    WHALE_CURSOR_CONF: conf,
    WHALE_CURSOR_SKINS: skinsDir,
    WHALE_CURSOR_POS: pos,
    WHALE_CURSOR_BIN: join(bin, 'whale-cursor'),
    WHALE_CURSOR_AI_MOUSE: join(bin, 'ai-mouse'),
    WHALE_CURSOR_SPECTACLE: join(bin, 'spectacle'),
    WHALE_CURSOR_MAGICK: join(bin, 'magick'),
    WHALE_CURSOR_KSCREEN: join(bin, 'kscreen-doctor'),
    WHALE_CURSOR_SYSTEMCTL: join(bin, 'systemctl'),
    WHALE_CURSOR_SYSTEMD_RUN: join(bin, 'systemd-run'),
  }
  mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true })
  writeFileSync(join(env.XDG_RUNTIME_DIR, 'wayland-1'), '')
  const saved = {}
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key]
    process.env[key] = env[key]
  }
  return {
    root, conf, skinsDir, pos, log, env,
    readLog: () => { try { return readFileSync(log, 'utf8') } catch { return '' } },
    cleanup: () => {
      for (const key of Object.keys(env)) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
      rmSync(root, { recursive: true, force: true })
    },
  }
}

// ---------------------------------------------------------------------------
// 1. 纯函数单测
// ---------------------------------------------------------------------------

const unitTests = [
  test('parseConf 读键值、跳过注释与行内注释', async () => {
    const mod = await import(pathToFileURL(SRC_INDEX).href)
    const map = mod.parseConf('# c\nease_ms=90\nidle_seconds=3.0  # 行内\nskin=/a/b/c\n\nbadline\n')
    assert.deepEqual(map, { ease_ms: '90', idle_seconds: '3.0', skin: '/a/b/c' })
  }),

  test('updateConfText 只改目标键，保留注释/未知键/顺序', async () => {
    const mod = await import(pathToFileURL(SRC_INDEX).href)
    const before = '# 注释\nease_ms=90\ncustom_unknown=keepme\nidle_seconds=3.0\n'
    const after = mod.updateConfText(before, { ease_ms: 150, hide_seconds: 60 })
    assert.equal(after, '# 注释\nease_ms=150\ncustom_unknown=keepme\nidle_seconds=3.0\nhide_seconds=60\n')
  }),

  test('listSkins 扫目录皮肤（读 skin.json）与 svg', async () => {
    const mod = await import(pathToFileURL(SRC_INDEX).href)
    const fx = makeFixture()
    try {
      const skins = mod.listSkins(fx.skinsDir)
      assert.deepEqual(skins.map(s => s.id), ['chubby', 'winter'])
      const winter = skins.find(s => s.id === 'winter')
      assert.equal(winter.kind, 'dir')
      assert.equal(winter.name, '冬装大肥鱼')
      assert.equal(winter.frame_ms, 50)
      assert.equal(winter.path, join(fx.skinsDir, 'winter'))
    } finally {
      fx.cleanup()
    }
  }),

  test('parseScreen 取物理模式与逻辑几何', async () => {
    const mod = await import(pathToFileURL(SRC_INDEX).href)
    const screen = mod.parseScreen('\tModes: 1:2560x1600@240.00*! 2:1920x1080@60.00\n\tGeometry: 0,0 1970x1231\n\tScale: 1.3\n')
    assert.deepEqual(screen, {
      physical: { width: 2560, height: 1600 },
      logical: { width: 1970, height: 1231 },
      source: 'kscreen-doctor',
    })
    assert.equal(mod.parseScreen('garbage'), undefined)
    // 本机真实输出带 ANSI 颜色转义，必须剥掉再解析（否则静默落回 fallback）
    const ansi = '\u001b[01;32mOutput: \u001b[0;0m1 eDP-2\n'
      + '\tModes: 1:\u001b[01;32m2560x1600@240.00*\u001b[0;0m!  2:1920x1080@60.00\n'
      + '\t\u001b[01;33mGeometry: \u001b[0;0m0,0 1970x1231\n'
    assert.deepEqual(mod.parseScreen(ansi), {
      physical: { width: 2560, height: 1600 },
      logical: { width: 1970, height: 1231 },
      source: 'kscreen-doctor',
    })
  }),

  test('toLogical 按 scale 换算（1300,650 → 1000,500）', async () => {
    const mod = await import(pathToFileURL(SRC_INDEX).href)
    const screen = { physical: { width: 2560, height: 1600 }, logical: { width: 1970, height: 1231 } }
    assert.deepEqual(mod.toLogical(1300, 650, screen), { x: 1000, y: 500 })
    assert.deepEqual(mod.toLogical(0, 0, screen), { x: 0, y: 0 })
    assert.deepEqual(mod.toLogical(2559, 1599, screen), { x: 1969, y: 1230 })
  }),

  test('validateConfigPatch 接受合法值、拒绝越界/未知字段/未知皮肤', async () => {
    const mod = await import(pathToFileURL(SRC_INDEX).href)
    const fx = makeFixture()
    try {
      const skins = mod.listSkins(fx.skinsDir)
      assert.equal(mod.validateConfigPatch({ ease_ms: 120, skin: 'winter' }, skins).ok, true)
      const bad = mod.validateConfigPatch({ ease_ms: 99999 }, skins)
      assert.equal(bad.ok, false)
      assert.equal(mod.validateConfigPatch({ nope: 1 }, skins).ok, false)
      assert.equal(mod.validateConfigPatch({ skin: '../../etc/passwd' }, skins).ok, false)
      assert.equal(mod.validateConfigPatch({ ease_ms: '90' }, skins).ok, false)
      assert.equal(mod.validateConfigPatch(null, skins).ok, false)
    } finally {
      fx.cleanup()
    }
  }),

  test('validatePoint 拒绝越界 / 非整数 / 非数字', async () => {
    const mod = await import(pathToFileURL(SRC_INDEX).href)
    const screen = { physical: { width: 2560, height: 1600 } }
    assert.equal(mod.validatePoint({ x: 0, y: 0 }, screen).ok, true)
    assert.equal(mod.validatePoint({ x: 2559, y: 1599 }, screen).ok, true)
    assert.equal(mod.validatePoint({ x: 2560, y: 0 }, screen).ok, false)
    assert.equal(mod.validatePoint({ x: -1, y: 0 }, screen).ok, false)
    assert.equal(mod.validatePoint({ x: 1.5, y: 0 }, screen).ok, false)
    assert.equal(mod.validatePoint({ x: '10', y: 10 }, screen).ok, false)
  }),

  test('createLimiter：最小间隔 + 窗口配额', async () => {
    const mod = await import(pathToFileURL(SRC_INDEX).href)
    let t = 1000
    const limiter = mod.createLimiter({ windowMs: 60000, max: 3, minIntervalMs: 2000, now: () => t })
    assert.equal(limiter.check().ok, true)
    assert.equal(limiter.check().ok, false)          // 2000ms 内
    t += 2000
    assert.equal(limiter.check().ok, true)
    t += 2000
    assert.equal(limiter.check().ok, true)
    t += 2000
    assert.equal(limiter.check().ok, false)          // 配额满（3 次）
    t += 60000
    assert.equal(limiter.check().ok, true)           // 窗口滑过
  }),

  test('版本号与 package.json 一致（单一事实源）', async () => {
    const mod = await import(pathToFileURL(SRC_INDEX).href)
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'))
    assert.equal(mod.PLUGIN_VERSION, pkg.version)
  }),
]

// ---------------------------------------------------------------------------
// 2. 守卫变异测试：注入缺陷必 FAIL
// ---------------------------------------------------------------------------

/** 把 lib/index.js 复制到一个带 package.json 的临时包目录里，并替换掉一处源码。 */
function mutatedModule(tag, from, to) {
  const dir = mkdtempSync(join(tmpdir(), `whale-mutant-${tag}-`))
  mkdirSync(join(dir, 'lib'), { recursive: true })
  copyFileSync(join(PKG_DIR, 'package.json'), join(dir, 'package.json'))
  const src = readFileSync(SRC_INDEX, 'utf8')
  assert.ok(src.includes(from), `变异锚点在源码里找不到（${tag}）：${from}`)
  writeFileSync(join(dir, 'lib', 'index.js'), src.replace(from, to))
  return {
    url: pathToFileURL(join(dir, 'lib', 'index.js')).href,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

const guardTests = [
  test('守卫·数值范围：去掉 range 判断 ⇒ 坏版本放行（必须 FAIL）', async () => {
    const good = await import(pathToFileURL(SRC_INDEX).href)
    const fx = makeFixture()
    const mutant = mutatedModule('range',
      'if (value < rule.min || value > rule.max) {',
      'if (false) {')
    try {
      const skins = good.listSkins(fx.skinsDir)
      // 好版本：拒绝越界
      assert.equal(good.validateConfigPatch({ ease_ms: 99999 }, skins).ok, false)
      // 坏版本：放行（= 守卫真的在起作用）
      const bad = await import(mutant.url)
      assert.equal(bad.validateConfigPatch({ ease_ms: 99999 }, skins).ok, true)
    } finally {
      mutant.cleanup()
      fx.cleanup()
    }
  }),

  test('守卫·皮肤白名单：去掉 id 校验 ⇒ 坏版本接受任意 id（必须 FAIL）', async () => {
    const good = await import(pathToFileURL(SRC_INDEX).href)
    const fx = makeFixture()
    const mutant = mutatedModule('skin',
      '      const hit = skins.find(s => s.id === id)\n      if (hit === undefined) errors.push(`未知皮肤: ${id}`)',
      '      const hit = skins.find(s => s.id === id) ?? { id, path: "/tmp/" + id, frame_ms: null }\n      if (false) errors.push(`未知皮肤: ${id}`)')
    try {
      const skins = good.listSkins(fx.skinsDir)
      assert.equal(good.validateConfigPatch({ skin: '../../etc/passwd' }, skins).ok, false)
      const bad = await import(mutant.url)
      assert.equal(bad.validateConfigPatch({ skin: '../../etc/passwd' }, skins).ok, true)
    } finally {
      mutant.cleanup()
      fx.cleanup()
    }
  }),

  test('守卫·fail-closed：connection 缺失时改成放行（必须 FAIL）', async () => {
    const good = await import(pathToFileURL(SRC_INDEX).href)
    const mutant = mutatedModule('auth',
      '  if (connection === undefined || typeof connection.admit !== \'function\') return 503',
      '  if (connection === undefined || typeof connection.admit !== \'function\') return undefined')
    try {
      const ctx = { get: () => undefined }
      assert.equal(good.authorizeRequest(ctx, { headers: {} }), 503)
      const bad = await import(mutant.url)
      assert.equal(bad.authorizeRequest(ctx, { headers: {} }), undefined)
    } finally {
      mutant.cleanup()
    }
  }),

  test('守卫·peer owner：去掉 kind 判断 ⇒ 坏版本放行 share-viewer（必须 FAIL）', async () => {
    const good = await import(pathToFileURL(SRC_INDEX).href)
    const mutant = mutatedModule('peer',
      "return peer !== null && typeof peer === 'object' && peer.principal?.kind === 'owner' ? undefined : 403",
      'return undefined')
    try {
      assert.equal(good.ownerRejection({ principal: { kind: 'owner' } }), undefined)
      assert.equal(good.ownerRejection({ principal: { kind: 'share-viewer' } }), 403)
      const bad = await import(mutant.url)
      assert.equal(bad.ownerRejection({ principal: { kind: 'share-viewer' } }), undefined)
    } finally {
      mutant.cleanup()
    }
  }),

  test('守卫·限流最小间隔：去掉判断 ⇒ 坏版本放行第二次（必须 FAIL）', async () => {
    const good = await import(pathToFileURL(SRC_INDEX).href)
    const mutant = mutatedModule('limit',
      '      if (options.minIntervalMs > 0 && last !== 0 && t - last < options.minIntervalMs) {',
      '      if (false) {')
    try {
      const now = () => 5000
      const a = good.createLimiter({ windowMs: 60000, max: 10, minIntervalMs: 2000, now })
      assert.equal(a.check().ok, true)
      assert.equal(a.check().ok, false)
      const bad = await import(mutant.url)
      const b = bad.createLimiter({ windowMs: 60000, max: 10, minIntervalMs: 2000, now })
      assert.equal(b.check().ok, true)
      assert.equal(b.check().ok, true)
    } finally {
      mutant.cleanup()
    }
  }),
]

// ---------------------------------------------------------------------------
// 3. e2e：桩 ctx + 独立端口 3199
// ---------------------------------------------------------------------------

async function e2e() {
  const mod = await import(pathToFileURL(SRC_INDEX).href)
  const fx = makeFixture()
  const routes = []
  const ctx = {
    get: (key) => {
      if (key === 'connection') {
        return { admit: (req) => (req.headers['x-test-auth'] === 'yes' ? { peer: {} } : { rejection: 401 }) }
      }
      if (key === 'webServer') return ctx.webServer
      return undefined
    },
    effect: (fn) => { fn() },
    webServer: {
      register: (route) => { routes.push(route); return () => {} },
    },
  }
  mod.apply(ctx)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, mod.API_PREFIX)
  const handler = routes[0].handler

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    if (!url.pathname.startsWith(mod.API_PREFIX)) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    // 模拟 dsh 0.3.x：webServer 已鉴权，把 peer 作为第 3 参传进来（用请求头控制 principal.kind）
    const peerKind = req.headers['x-test-peer']
    const peer = peerKind ? { principal: { kind: peerKind } } : undefined
    Promise.resolve(handler(req, res, peer)).catch((error) => {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(String(error))
    })
  })
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${PORT}/api/whale-cursor`

  async function call(path, options = {}) {
    const headers = { ...(options.headers ?? {}) }
    if (options.auth !== false) headers['x-test-auth'] = 'yes'
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
    const type = res.headers.get('content-type') ?? ''
    const payload = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer())
    return { status: res.status, payload, type }
  }

  const cases = []
  try {
    // 鉴权
    cases.push(await (async () => {
      const r = await call('/config', { auth: false })
      assert.equal(r.status, 401)
      assert.equal(r.payload.ok, false)
      return 'e2e · 无 cookie/围栏 → 401'
    })())

    // 0.3.x peer 鉴权：只允许 owner
    cases.push(await (async () => {
      const viewer = await call('/config', { headers: { 'x-test-peer': 'share-viewer' } })
      assert.equal(viewer.status, 403)
      const owner = await call('/config', { headers: { 'x-test-peer': 'owner' } })
      assert.equal(owner.status, 200)
      return 'e2e · peer 非 owner → 403；owner → 200'
    })())

    // GET config
    cases.push(await (async () => {
      const r = await call('/config')
      assert.equal(r.status, 200)
      assert.equal(r.payload.values.ease_ms, 90)
      assert.deepEqual(r.payload.skins.map(s => s.id), ['chubby', 'winter'])
      assert.equal(r.payload.skin.id, 'chubby')
      assert.deepEqual(r.payload.screen.physical, { width: 2560, height: 1600 })
      assert.equal(r.payload.screen.logical.width, 1970)
      assert.equal(r.payload.pos, null)
      return 'e2e · GET /config 返回配置+皮肤+屏幕'
    })())

    // POST config 合法
    cases.push(await (async () => {
      const r = await call('/config', { method: 'POST', body: { ease_ms: 150, idle_opacity: 0.35, skin: 'winter' } })
      assert.equal(r.status, 200, JSON.stringify(r.payload))
      const conf = readFileSync(fx.conf, 'utf8')
      assert.match(conf, /^ease_ms=150$/m)
      assert.match(conf, /^idle_opacity=0\.35$/m)
      assert.match(conf, /^frame_ms=50$/m)
      assert.ok(conf.includes('skin=' + join(fx.skinsDir, 'winter')))
      assert.match(conf, /^custom_unknown=keepme$/m)      // 未改的键保留
      assert.ok(conf.startsWith('# 大肥鱼指针配置'))        // 注释保留
      assert.equal(r.payload.service.action, 'transient-start')
      assert.match(fx.readLog(), /systemd-run --user --unit=whale-cursor/)  // 走 systemctl --user，不用 sudo
      assert.ok(!/sudo/.test(fx.readLog()))
      return 'e2e · POST /config 写回并保留未知键 + 重启服务'
    })())

    // POST config 非法
    cases.push(await (async () => {
      const before = readFileSync(fx.conf, 'utf8')
      const r = await call('/config', { method: 'POST', body: { ease_ms: 99999 } })
      assert.equal(r.status, 400)
      assert.equal(readFileSync(fx.conf, 'utf8'), before)
      const r2 = await call('/config', { method: 'POST', body: { skin: '../winter' } })
      assert.equal(r2.status, 400)
      return 'e2e · POST /config 越界/未知皮肤 → 400 且不写盘'
    })())

    // 截图：默认返回压缩预览（JPEG 1280 宽）+ 高清 PNG 按需
    cases.push(await (async () => {
      const r = await call('/screenshot')
      assert.equal(r.status, 200, JSON.stringify(r.payload))
      assert.equal(r.payload.width, 1280)          // 预览 JPEG 宽 1280（原图 2560）
      assert.equal(r.payload.height, 800)
      assert.equal(r.payload.fullWidth, 2560)
      assert.equal(r.payload.fullHeight, 1600)
      assert.equal(r.payload.mime, 'image/jpeg')
      // 走 magick 压了一张预览，msg 里要有 -resize 1280x> -quality 75
      assert.match(fx.readLog(), /magick .*-resize 1280x> -quality 75 /)
      assert.ok(r.payload.url.startsWith('/api/whale-cursor/screenshot.jpg'))
      assert.ok(r.payload.hdUrl.startsWith('/api/whale-cursor/screenshot.png'))
      const again = await call('/screenshot')
      assert.equal(again.status, 429)
      assert.ok(again.payload.retryAfterMs > 0)
      const jpg = await call('/screenshot.jpg')
      assert.equal(jpg.status, 200)
      assert.equal(jpg.type, 'image/jpeg')
      assert.ok(jpg.payload.length > 0)
      const png = await call('/screenshot.png')
      assert.equal(png.status, 200)
      assert.equal(png.type, 'image/png')
      assert.equal(png.payload.length, 33)
      return 'e2e · GET /screenshot 现截 + 预览 JPEG(1280) + 限流 429 + .jpg 预览 / .png 高清 取图'
    })())

    // cursor_move
    cases.push(await (async () => {
      const r = await call('/cursor_move', { method: 'POST', body: { x: 1300, y: 650 } })
      assert.equal(r.status, 200, JSON.stringify(r.payload))
      assert.deepEqual(r.payload.logical, { x: 1000, y: 500 })
      assert.equal(readFileSync(fx.pos, 'utf8').trim(), '1000 500')
      assert.match(fx.readLog(), /ai-mouse move 1300 650/)
      await pause()
      const bad = await call('/cursor_move', { method: 'POST', body: { x: 99999, y: 0 } })
      assert.equal(bad.status, 400)
      await pause()
      const badType = await call('/cursor_move', { method: 'POST', body: { x: '10', y: 10 } })
      assert.equal(badType.status, 400)
      return 'e2e · POST /cursor_move 移动真指针 + 写逻辑坐标 + 越界 400'
    })())

    // click
    cases.push(await (async () => {
      await pause()
      const r = await call('/click', { method: 'POST', body: { x: 260, y: 130, button: 'right' } })
      assert.equal(r.status, 200, JSON.stringify(r.payload))
      assert.match(fx.readLog(), /ai-mouse rclick/)
      assert.equal(readFileSync(fx.pos, 'utf8').trim(), '200 100')
      await pause()
      const bad = await call('/click', { method: 'POST', body: { button: 'middle' } })
      assert.equal(bad.status, 400)
      await pause()
      const onlyX = await call('/click', { method: 'POST', body: { x: 10 } })
      assert.equal(onlyX.status, 400)
      return 'e2e · POST /click（可选先移动）+ 非法 button 400'
    })())

    // 路由边界
    cases.push(await (async () => {
      assert.equal((await call('/nope')).status, 404)
      assert.equal((await call('/cursor_move')).status, 405)
      assert.equal((await call('/config', { method: 'PUT', body: {} })).status, 405)
      const badJson = await fetch(base + '/config', {
        method: 'POST',
        headers: { 'x-test-auth': 'yes', 'content-type': 'application/json' },
        body: '{not json',
      })
      assert.equal(badJson.status, 400)
      return 'e2e · 未知路径 404 / 方法不对 405 / 坏 JSON 400'
    })())
  } finally {
    // fetch（undici）会复用 keep-alive 连接，不主动断开的话 server.close() 会一直等
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    fx.cleanup()
  }
  return cases
}

// ---------------------------------------------------------------------------
// 静态断言（代码在不在对的位置）
// ---------------------------------------------------------------------------

const staticTests = [
  test('静态：package.json 声明 main / exports[./client] / dsh.bundle / dsh.client', async () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'))
    assert.equal(pkg.main, './lib/index.js')
    assert.equal(pkg.exports['./client'], './lib/client.js')
    assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
    assert.equal(pkg.dsh.client.platform, 'web')
    assert.ok(readFileSync(join(PKG_DIR, 'cordis.patch.yml'), 'utf8').includes('name: dsh-whale-cursor'))
  }),

  test('静态：client.js 注册 plugins.bundle.config 且用 key=dsh-whale-cursor', async () => {
    const src = readFileSync(join(PKG_DIR, 'lib', 'client.js'), 'utf8')
    assert.ok(src.includes("'plugins.bundle.config'"))
    assert.ok(src.includes("key: 'dsh-whale-cursor'"))
    // 会话顶部标签页（conversation.view）—— ITR 看板/会话瘦身同款插槽
    assert.ok(src.includes("'conversation.view'"))
    assert.ok(src.includes("id: 'whale-cursor'"))
    assert.ok(src.includes('__ModuleLoader__'))
    // 轮询纪律：间隔必须 >= 30s
    const m = /AUTO_REFRESH_MS = (\d+)/.exec(src)
    assert.ok(m !== null && Number(m[1]) >= 30000, 'AUTO_REFRESH_MS 必须 >= 30000')
    // 「点图 → 点击 → 立刻重抓一帧」：输入后马上能看到结果（远程控制的基础）
    assert.ok(src.includes('return capture(true)'), 'clickAt 成功后要调 capture(true) 重抓一帧')
    // ⚠️ 点击坐标必须用全尺寸（fullWidth/fullHeight），不能用预览的 shot.width（1280→会偏一半）
    assert.ok(src.includes('var fullW = shot.fullWidth || shot.width'), 'clickAt 必须按 fullWidth 换算')
  }),

  test('静态：host 路由自己补鉴权（不依赖 /api 前缀的 cookie 校验）', async () => {
    const src = readFileSync(SRC_INDEX, 'utf8')
    assert.ok(src.includes('authorizeRequest(ctx, req)'))
    assert.ok(src.includes("kind: 'prefix'"))
    // 不用 sudo：任何子进程调用都不得以 sudo 起头
    assert.ok(!/run\(\s*['"]sudo['"]/.test(src), 'host 代码不得用 sudo 起子进程')
  }),
]

// ---------------------------------------------------------------------------

let e2eCases = []
const failed = await runAll([
  ...unitTests,
  ...guardTests,
  ...staticTests,
  test(`e2e（独立端口 ${PORT}）`, async () => { e2eCases = await e2e() }),
])
if (e2eCases.length > 0) {
  console.log('\ne2e 断言：')
  for (const line of e2eCases) console.log('  PASS  ' + line)
}
// 不用 process.exit()：管道里 stdout 是异步的，直接退出会丢输出（假绿/无输出）
process.exitCode = failed === 0 ? 0 : 1
