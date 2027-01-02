/**
 * dsh-whale-cursor — browser half（插件页）。
 *
 * 通过 `plugins.bundle.config`（key = 包名 dsh-whale-cursor）注册到插件详情页：
 *
 *   ┌──────────────────────────────────────────────┐
 *   │  屏幕截图预览（大图，居中）                    │  ← 点图 = 把鼠标移过去
 *   │  [刷新截图]  [x] 自动刷新(30s)  12:00:01 2560×1600 │
 *   ├──────────────────────────────────────────────┤
 *   │  缓动 ease_ms / 静止渐隐 idle_seconds / …      │
 *   │  皮肤下拉 + [保存]                             │
 *   └──────────────────────────────────────────────┘
 *
 * 刷新策略（见 ptrelskill/cross/dsh-plugin-dev-guide.md §3.4「轮询是隧道杀手」）：
 *   - 自动刷新 30 秒一次，且只在 `document.visibilityState === 'visible'` 时发请求；
 *   - 用 setTimeout 链而不是 setInterval，避免请求堆积；
 *   - 组件卸载（离开插件页）即停。
 *
 * 样式遵守 §3.3：只消费宿主 CSS 变量（--dsw-alias-*），不设页面级背景。
 */

(function () {
  'use strict'

  window.__ModuleLoader__.load({
    id: 'dsh-whale-cursor',
    factory: function (require) {
      var module = { exports: {} }
      var exports = module.exports
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

      var React = require('react')
      var h = React.createElement
      var useState = React.useState
      var useEffect = React.useEffect
      var useRef = React.useRef

      var API = '/api/whale-cursor'
      var AUTO_REFRESH_MS = 30000
      var CSS_ID = 'dsh-whale-cursor-styles'

      var CSS_TEXT = [
        '.wc-root { box-sizing: border-box; display: flex; flex-direction: column; gap: 16px; font-size: 13px; width: 100%; max-width: 1180px; margin: 0 auto; padding: 12px 20px 20px; min-width: 0; }',
        '.wc-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
        '.wc-title { font-size: 14px; font-weight: 600; }',
        '.wc-muted { font-size: 12px; opacity: .68; margin: 0; }',
        '.wc-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }',
        // 截图预览：页面中间的大图（点图移动鼠标）
        '.wc-shot-wrap { display: flex; flex-direction: column; align-items: center; gap: 8px; }',
        '.wc-shot-box { width: 100%; display: flex; justify-content: center; }',
        '.wc-shot-box-hd { display: block; overflow: auto; max-height: 78vh; border-radius: 12px; }',
        '.wc-shot { display: block; width: 100%; max-width: 100%; height: auto; border-radius: 12px;',
        '  border: 1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.25)); cursor: crosshair; }',
        '.wc-shot-hd { width: auto; max-width: none; border-radius: 0; }',
        '.wc-shot-empty { width: 100%; min-height: 220px; display: grid; place-items: center; border-radius: 12px;',
        '  border: 1px dashed var(--dsw-alias-border-subtle, rgba(127,127,127,.35));',
        '  color: var(--dsw-alias-label-tertiary, #888); font-size: 12px; }',
        '.wc-shot-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: center; }',
        '.wc-btn { cursor: pointer; border-radius: 8px; padding: 5px 12px; font-size: 13px; color: inherit;',
        '  border: 1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.3)); background: transparent; }',
        '.wc-btn:hover:not(:disabled) { background: var(--dsw-alias-fill-secondary, rgba(127,127,127,.1)); }',
        '.wc-btn:disabled { opacity: .5; cursor: default; }',
        '.wc-btn-primary { border-color: var(--dsw-alias-state-business-primary, #4d6bfe);',
        '  background: var(--dsw-alias-state-business-primary, #4d6bfe); color: #fff; }',
        '.wc-check { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; opacity: .8; cursor: pointer; }',
        // 配置表单
        '.wc-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }',
        '.wc-field { display: flex; flex-direction: column; gap: 4px; }',
        '.wc-field label { font-size: 12px; opacity: .7; }',
        '.wc-input { border-radius: 8px; padding: 5px 8px; font-size: 13px; color: inherit; font-variant-numeric: tabular-nums;',
        '  border: 1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.3));',
        '  background: var(--dsw-alias-fill-secondary, rgba(127,127,127,.06)); }',
        '.wc-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }',
        '.wc-msg { margin: 0; font-size: 12px; }',
        '.wc-msg-err { color: var(--dsw-alias-error, #e5484d); }',
        '.wc-msg-ok { color: var(--dsw-alias-success, #30a46c); }',
      ].join('\n')

      function injectStyles() {
        if (document.querySelector('style[data-plugin-css="' + CSS_ID + '"]')) return
        var tag = document.createElement('style')
        tag.setAttribute('data-plugin-css', CSS_ID)
        tag.textContent = CSS_TEXT
        document.head.appendChild(tag)
      }

      function request(path, options) {
        var opts = options || {}
        return fetch(API + path, {
          method: opts.method || 'GET',
          credentials: 'same-origin',
          headers: opts.body === undefined ? undefined : { 'content-type': 'application/json' },
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        }).then(function (res) {
          return res.json().catch(function () { return { ok: false, error: 'HTTP ' + res.status } })
            .then(function (json) {
              if (!res.ok || json.ok !== true) {
                throw new Error((json && json.error) || ('HTTP ' + res.status))
              }
              return json
            })
        })
      }

      function clock(iso) {
        if (!iso) return '—'
        try {
          var d = new Date(iso)
          function p(n) { return n < 10 ? '0' + n : String(n) }
          return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
        } catch (e) { return '—' }
      }

      var NUMERIC_FIELDS = [
        { key: 'ease_ms', label: '缓动 ease_ms（毫秒，越大越肉）', step: 1, min: 10, max: 5000 },
        { key: 'idle_seconds', label: '静止渐隐 idle_seconds（秒）', step: 0.1, min: 0, max: 3600 },
        { key: 'fade_seconds', label: '渐隐过渡 fade_seconds（秒）', step: 0.1, min: 0, max: 30 },
        { key: 'idle_opacity', label: '静止不透明度 idle_opacity（0~1）', step: 0.05, min: 0, max: 1 },
        { key: 'hide_seconds', label: '长静止隐藏 hide_seconds（秒，0=不隐藏）', step: 1, min: 0, max: 86400 },
      ]

      function WhaleCursorPanel() {
        var stateHook = useState(null)
        var state = stateHook[0]
        var setState = stateHook[1]
        var draftHook = useState(null)
        var draft = draftHook[0]
        var setDraft = draftHook[1]
        var shotHook = useState(null)
        var shot = shotHook[0]
        var setShot = shotHook[1]
        var msgHook = useState(null)
        var msg = msgHook[0]
        var setMsg = msgHook[1]
        var busyHook = useState('')
        var busy = busyHook[0]
        var setBusy = busyHook[1]
        var autoHook = useState(true)
        var auto = autoHook[0]
        var setAuto = autoHook[1]
        var hdHook = useState(false)
        var hd = hdHook[0]
        var setHd = hdHook[1]
        var alive = useRef(true)
        var autoRef = useRef(true)
        autoRef.current = auto
        var hdRef = useRef(false)
        hdRef.current = hd

        function fail(error) {
          setMsg({ kind: 'err', text: String((error && error.message) || error) })
        }

        function loadState() {
          return request('/config').then(function (json) {
            if (!alive.current) return
            setState(json)
            setDraft(function (prev) {
              if (prev !== null) return prev
              var next = {}
              NUMERIC_FIELDS.forEach(function (f) { next[f.key] = json.values[f.key] })
              next.skin = json.skin && json.skin.id ? json.skin.id : ''
              return next
            })
          }).catch(fail)
        }

        // quiet=true：操作后补帧用——不清提示、失败也不盖掉「已点击」的成功提示
        function capture(quiet) {
          setBusy('shot')
          return request('/screenshot').then(function (json) {
            if (!alive.current) return
            setShot(json)
            setHd(false)
            if (quiet !== true) setMsg(null)
          }).catch(function (error) {
            if (quiet !== true) fail(error)
          }).then(function () {
            if (alive.current) setBusy('')
          })
        }

        function save() {
          if (draft === null) return
          var patch = {}
          for (var i = 0; i < NUMERIC_FIELDS.length; i++) {
            var f = NUMERIC_FIELDS[i]
            var value = Number(draft[f.key])
            if (!isFinite(value)) {
              setMsg({ kind: 'err', text: f.key + ' 不是数字' })
              return
            }
            patch[f.key] = value
          }
          if (draft.skin) patch.skin = draft.skin
          setBusy('save')
          request('/config', { method: 'POST', body: patch }).then(function (json) {
            if (!alive.current) return
            setState(json)
            setDraft(null)
            var svc = json.service || {}
            var okText = '已保存' + (svc.ok ? '（whale-cursor: ' + svc.action + '）' : '（whale-cursor 重启失败: ' + (svc.detail || '未知') + '）')
            setMsg({ kind: svc.ok ? 'ok' : 'err', text: okText })
            return loadState()
          }).catch(fail).then(function () {
            if (alive.current) setBusy('')
          })
        }

        function clickAt(ev) {
          if (!shot || !shot.width) return
          var rect = ev.currentTarget.getBoundingClientRect()
          var rx = (ev.clientX - rect.left) / rect.width
          var ry = (ev.clientY - rect.top) / rect.height
          // ⚠️ shot.width 是预览图宽（1280）；点击坐标必须按全尺寸算（fullWidth=2560 物理像素）
          var fullW = shot.fullWidth || shot.width
          var fullH = shot.fullHeight || shot.height
          var x = Math.round(rx * fullW)
          var y = Math.round(ry * fullH)
          setBusy('click')
          request('/click', { method: 'POST', body: { x: x, y: y, button: 'left' } }).then(function (json) {
            if (!alive.current) return
            setMsg({ kind: 'ok', text: '已把鼠标移到 ' + json.moved.x + ',' + json.moved.y + ' 并左键单击' })
            // 操作后立刻重抓一帧（点完马上看到结果，不用等 30s 自动刷新）
            return capture(true)
          }).catch(fail).then(function () {
            if (alive.current) setBusy('')
          })
        }

        // 首次进入：读配置 + 截一张图
        useEffect(function () {
          alive.current = true
          loadState()
          capture()
          return function () { alive.current = false }
        }, [])

        // 低频自动刷新（30s；页面不可见时跳过；卸载即停）
        useEffect(function () {
          var timer = null
          function tick() {
            // 高清图开着时不自动刷（高清 PNG 1.8MB，30s 一刷等于没省流量）
            if (autoRef.current && !hdRef.current) {
              if (typeof document === 'undefined' || document.visibilityState === 'visible') {
                capture()
              }
            }
            timer = setTimeout(tick, AUTO_REFRESH_MS)
          }
          timer = setTimeout(tick, AUTO_REFRESH_MS)
          return function () { if (timer !== null) clearTimeout(timer) }
        }, [])

        if (state === null && msg === null) {
          return h('div', { className: 'wc-root' }, h('p', { className: 'wc-muted' }, '正在读取大肥鱼指针配置…'))
        }

        var service = (state && state.service) || {}
        var serviceActive = service.active === 'active'
        var skins = (state && state.skins) || []
        var screen = state && state.screen ? state.screen : null
        var currentSkinId = state && state.skin ? state.skin.id : null
        var unknownSkin = currentSkinId === null && state && state.skin && state.skin.path

        return h('div', { className: 'wc-root' },
          h('div', { className: 'wc-head' },
            h('span', { className: 'wc-title' }, '大肥鱼指针'),
            h('span', {
              className: 'wc-dot',
              style: { background: serviceActive
                ? 'var(--dsw-alias-success, #30a46c)'
                : 'var(--dsw-alias-label-tertiary, #888)' },
            }),
            h('span', { className: 'wc-muted' },
              'whale-cursor 服务: ' + (service.active || 'unknown') +
              (state && state.version ? ' · 插件 v' + state.version : '')),
            h('button', {
              type: 'button',
              className: 'wc-btn',
              style: { marginLeft: 'auto' },
              disabled: busy !== '',
              onClick: function () { loadState() },
            }, '重新读取')),
          // 中间：屏幕截图预览
          h('div', { className: 'wc-shot-wrap' },
            shot
              ? h('div', { className: 'wc-shot-box' + (hd ? ' wc-shot-box-hd' : '') },
                  h('img', {
                    className: 'wc-shot' + (hd ? ' wc-shot-hd' : ''),
                    src: hd && shot.hdUrl ? shot.hdUrl : shot.url,
                    alt: hd ? '高清截图（可滚动查看细节，点击可移动鼠标）' : '当前屏幕截图（点击可移动鼠标）',
                    title: '点击图片 = 把鼠标移到该位置并左键单击',
                    onClick: clickAt,
                  }))
              : h('div', { className: 'wc-shot-empty' },
                  busy === 'shot' ? '正在截图…' : '还没有截图（点下面「刷新截图」）'),
            h('div', { className: 'wc-shot-bar' },
              h('button', {
                type: 'button',
                className: 'wc-btn',
                disabled: busy === 'shot',
                onClick: function () { capture() },
              }, busy === 'shot' ? '截图…' : '刷新截图'),
              shot && shot.hdUrl
                ? h('button', {
                    type: 'button',
                    className: 'wc-btn',
                    disabled: busy === 'shot',
                    onClick: function () { setHd(!hd) },
                  }, hd ? '看压缩预览' : '查看高清')
                : null,
              h('label', { className: 'wc-check' },
                h('input', {
                  type: 'checkbox',
                  checked: auto,
                  onChange: function (ev) { setAuto(ev.target.checked) },
                }),
                '自动刷新 30s'),
              h('span', { className: 'wc-muted' },
                shot
                  ? '截于 ' + clock(shot.capturedAt) + ' · ' +
                    (hd && shot.fullWidth
                      ? '高清 ' + shot.fullWidth + '×' + shot.fullHeight + ' · ' + Math.round((shot.fullBytes || shot.bytes) / 1024) + ' KB'
                      : '预览 ' + shot.width + '×' + shot.height + ' · ' + Math.round(shot.bytes / 1024) + ' KB') +
                    ' · 耗时 ' + shot.ms + ' ms'
                  : '截图由 spectacle 现场抓取（约 0.8s）'))),
          // 配置表单
          draft === null
            ? null
            : h('div', { className: 'wc-form' },
                NUMERIC_FIELDS.map(function (f) {
                  return h('div', { className: 'wc-field', key: f.key },
                    h('label', { htmlFor: 'wc-' + f.key }, f.label),
                    h('input', {
                      id: 'wc-' + f.key,
                      className: 'wc-input',
                      type: 'number',
                      step: f.step,
                      min: f.min,
                      max: f.max,
                      value: draft[f.key] === undefined ? '' : String(draft[f.key]),
                      onChange: function (ev) {
                        var next = Object.assign({}, draft)
                        next[f.key] = ev.target.value === '' ? '' : Number(ev.target.value)
                        setDraft(next)
                      },
                    }))
                }),
                h('div', { className: 'wc-field' },
                  h('label', { htmlFor: 'wc-skin' }, '皮肤 skin'),
                  h('select', {
                    id: 'wc-skin',
                    className: 'wc-input',
                    value: draft.skin || '',
                    onChange: function (ev) {
                      var next = Object.assign({}, draft)
                      next.skin = ev.target.value
                      setDraft(next)
                    },
                  },
                    unknownSkin
                      ? h('option', { value: '' }, '（当前: ' + state.skin.path + '）')
                      : null,
                    skins.map(function (s) {
                      return h('option', { key: s.id, value: s.id },
                        s.id + (s.name && s.name !== s.id ? ' · ' + s.name : '') +
                        (s.frame_ms ? ' · ' + s.frame_ms + 'ms/帧' : ''))
                    })))),
          h('div', { className: 'wc-actions' },
            draft === null
              ? null
              : h('button', {
                  type: 'button',
                  className: 'wc-btn wc-btn-primary',
                  disabled: busy !== '',
                  onClick: save,
                }, busy === 'save' ? '保存中…' : '保存配置'),
            screen
              ? h('span', { className: 'wc-muted' },
                  '屏幕 ' + screen.physical.width + '×' + screen.physical.height +
                  '（逻辑 ' + screen.logical.width + '×' + screen.logical.height +
                  '，来源 ' + screen.source + '）')
              : null,
            state && state.pos
              ? h('span', { className: 'wc-muted' },
                  '假指针位置 ' + state.pos.x + ',' + state.pos.y + '（逻辑像素）')
              : null),
          msg
            ? h('p', { className: 'wc-msg ' + (msg.kind === 'err' ? 'wc-msg-err' : 'wc-msg-ok') }, msg.text)
            : null)
      }

      function apply(ctx) {
        injectStyles()
        if (ctx && typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () {
              var tag = document.querySelector('style[data-plugin-css="' + CSS_ID + '"]')
              if (tag) tag.remove()
            }
          }, 'dsh-whale-cursor: styles')
        }
        if (ctx && ctx.slots && typeof ctx.slots.inject === 'function') {
          ctx.slots.inject('plugins.bundle.config', function () {
            return ctx.slots.register({
              name: 'plugins.bundle.config',
              key: 'dsh-whale-cursor',
            }, WhaleCursorPanel)
          })
          // 会话顶部标签页（和「ITR 看板」「会话瘦身」同一排）：conversation.view
          ctx.slots.inject('conversation.view', function () {
            return ctx.slots.register({
              name: 'conversation.view',
              id: 'whale-cursor',
              order: 70,
              label: function () { return '大肥鱼' },
              inject: function (sessionId) { void sessionId; return {} },
            }, WhaleCursorPanel)
          })
        }
      }

      exports.apply = apply
      exports.inject = ['slots']
      exports.default = { apply: apply, inject: ['slots'] }

      return module.exports
    },
  })
})()
