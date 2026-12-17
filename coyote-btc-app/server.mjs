// 独立本地应用：币种实时波动驱动 DG-LAB 郊狼电击（多人独立会话版）
// 运行：node server.mjs，手机/局域网浏览器打开提示的地址
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { DglabSocket, V4Channel, COYOTE_WAVEFORMS, COYOTE_WAVEFORM } from 'dglab-kit'
import QRCode from 'qrcode'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT) || 8787
const HOST = process.env.HOST || '0.0.0.0'
const RELAY = 'wss://trex.dungeon-lab.cn/v4'
const SCAN_BASE = 'https://dungeon-lab.cn/s/?v=1&action=socket&url='
const POLL_MS = 2000
const WINDOW_SAMPLES = 5
const MAX_HISTORY = 60
const ONLINE_MS = 15000
const INACTIVE_MS = 10 * 60 * 1000
const COOKIE_NAME = 'coyote_sid'
const SESSION_ID_RE = /^[a-f0-9]{32}$/

const DEFAULTS = Object.freeze({
  symbol: 'BTC',
  thresholdPct: 0.10,
  maxIntensity: 30,
  durationMs: 1000,
  cooldownSec: 20,
  armMinutes: 10,
  triggerMode: 'both',
  channelMode: 'split',
  waveform: 'PULSE',
})

// ── 配置工具 ────────────────────────────────────────────────────────────────

function baseDir() {
  return process.env.COYOTE_BTC_HOME || path.join(os.homedir(), '.coyote-btc')
}
function sessionConfigFile(id) {
  return path.join(baseDir(), 'sessions', `${id}.json`)
}
function baseSymbol(raw) {
  let s = String(raw ?? '').trim().toUpperCase()
  if (s.length > 4 && s.endsWith('USDT')) s = s.slice(0, -4)
  return s
}
function normalizeSymbol(raw, fallback = 'BTC') {
  const s = baseSymbol(raw)
  return /^[A-Z0-9]{2,12}$/.test(s) ? s : fallback
}
function clampNumber(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}
function clampStep(value, min, max, step, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n / step) * step))
}
function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const waveform = typeof src.waveform === 'string' && COYOTE_WAVEFORMS[src.waveform]
    ? src.waveform : DEFAULTS.waveform
  return {
    symbol: normalizeSymbol(src.symbol, DEFAULTS.symbol),
    thresholdPct: Math.round(clampNumber(src.thresholdPct, 0.01, 5, DEFAULTS.thresholdPct) * 100) / 100,
    maxIntensity: clampStep(src.maxIntensity, 10, 100, 10, DEFAULTS.maxIntensity),
    durationMs: clampStep(src.durationMs, 200, 3000, 100, DEFAULTS.durationMs),
    cooldownSec: clampStep(src.cooldownSec, 5, 600, 5, DEFAULTS.cooldownSec),
    armMinutes: clampStep(src.armMinutes, 1, 60, 1, DEFAULTS.armMinutes),
    triggerMode: ['both', 'up', 'down'].includes(src.triggerMode) ? src.triggerMode : DEFAULTS.triggerMode,
    channelMode: ['split', 'A', 'B'].includes(src.channelMode) ? src.channelMode : DEFAULTS.channelMode,
    waveform,
  }
}

// ── 单个用户会话 ────────────────────────────────────────────────────────────

class CoyoteSession {
  constructor(id) {
    this.id = id
    this.lastSeen = Date.now()
    this.config = this.loadConfig()

    this.armed = false
    this.armExpiresAt = 0
    this.socket = null
    this.connecting = false
    this.connState = 'idle'
    this.targetId = ''
    this.qrSrc = ''
    this.boundClientId = ''
    this.boundSlotId = ''
    this.deviceName = ''
    this.deviceType = ''
    this.pulsing = false
    this.cooldownUntil = 0
    this.pulseCount = 0
    this.lastPulse = null
    this.lastError = ''

    this.lastPrice = null
    this.lastDeltaPct = 0
    this.windowDeltaPct = 0
    this.change24h = 0
    this.lastPriceAt = 0
    this.priceError = ''
    this.history = []
    this.polling = false
    this.monitorTimer = null
  }

  touch() {
    this.lastSeen = Date.now()
    this.ensureMonitor()
  }

  loadConfig() {
    try {
      return normalizeConfig(JSON.parse(fs.readFileSync(sessionConfigFile(this.id), 'utf8')))
    } catch {
      return normalizeConfig(DEFAULTS)
    }
  }

  saveConfig() {
    try {
      const file = sessionConfigFile(this.id)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(this.config, null, 2))
    } catch {
      // 写盘失败不影响本次运行
    }
  }

  ensureMonitor() {
    if (this.monitorTimer) return
    void this.pollPrice()
    this.monitorTimer = setInterval(() => {
      void this.pollPrice()
    }, POLL_MS)
    this.monitorTimer.unref?.()
  }

  stopMonitor() {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer)
      this.monitorTimer = null
    }
  }

  async fetchJson(url, timeoutMs = 6000) {
    const res = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (coyote-btc-app)' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }

  pushHistory(ts, price) {
    this.history.push({ t: ts, price })
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY)
  }

  async pollPrice() {
    if (this.polling) return
    this.polling = true
    const symbol = this.config.symbol
    try {
      if (symbol === 'USDT') {
        if (this.config.symbol !== symbol) return
        const ts = Date.now()
        this.lastPrice = 1
        this.lastDeltaPct = 0
        this.windowDeltaPct = 0
        this.change24h = 0
        this.lastPriceAt = ts
        this.priceError = ''
        this.pushHistory(ts, 1)
        await this.evaluateTrigger(ts)
        return
      }
      const data = await this.fetchJson(
        `https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${encodeURIComponent(`${symbol}USDT`)}`,
        6000,
      )
      if (this.config.symbol !== symbol) return
      const price = Number(data?.lastPrice)
      if (!Number.isFinite(price) || price <= 0) throw new Error('bad price')
      const ts = Date.now()
      const prev = this.lastPrice
      this.lastPrice = price
      this.lastDeltaPct = prev && prev > 0 ? ((price - prev) / prev) * 100 : 0
      this.change24h = Number(data?.priceChangePercent)
      if (!Number.isFinite(this.change24h)) this.change24h = 0
      this.lastPriceAt = ts
      this.priceError = ''
      this.pushHistory(ts, price)
      if (this.history.length > WINDOW_SAMPLES) {
        const old = this.history[this.history.length - 1 - WINDOW_SAMPLES].price
        this.windowDeltaPct = old > 0 ? ((price - old) / old) * 100 : 0
      } else {
        this.windowDeltaPct = 0
      }
      await this.evaluateTrigger(ts)
    } catch {
      if (this.config.symbol === symbol) {
        this.priceError = `行情获取失败，请检查币种 ${symbol}`
      }
    } finally {
      this.polling = false
    }
  }

  chooseChannel(delta) {
    if (this.config.channelMode === 'A') return V4Channel.A
    if (this.config.channelMode === 'B') return V4Channel.B
    return delta >= 0 ? V4Channel.A : V4Channel.B
  }

  currentFrames() {
    const chosen = COYOTE_WAVEFORMS[this.config.waveform]
    if (chosen && Array.isArray(chosen.raw) && chosen.raw.length) return chosen.raw
    return COYOTE_WAVEFORMS[COYOTE_WAVEFORM.PULSE].raw
  }

  disarmInternal() {
    this.armed = false
    this.armExpiresAt = 0
    this.cooldownUntil = 0
  }

  async safeStop() {
    const s = this.socket
    const clientId = this.boundClientId
    const slotId = this.boundSlotId
    if (!s || !clientId || !slotId) return
    try {
      await s.clearOperate(clientId, { slotId })
    } catch {
      // 设备可能已断开
    }
    for (const channel of [V4Channel.A, V4Channel.B]) {
      try {
        await s.resetIntensity(clientId, slotId, channel)
      } catch {
        // 设备可能已断开
      }
    }
  }

  async firePulse(channel, intensity, durationMs, frames) {
    if (this.pulsing) throw new Error('上一发还在进行')
    if (!this.socket || this.connState !== 'paired' || !this.boundClientId || !this.boundSlotId) {
      throw new Error('郊狼未连接')
    }
    this.pulsing = true
    try {
      await this.socket.setTempIntensity(this.boundClientId, this.boundSlotId, channel, intensity, durationMs)
      await this.socket.sendPulse(this.boundClientId, this.boundSlotId, channel, durationMs, frames)
    } finally {
      this.pulsing = false
    }
  }

  async evaluateTrigger(now) {
    if (this.armed && now >= this.armExpiresAt) {
      this.disarmInternal()
      this.lastError = '布防超时，已自动解除'
      void this.safeStop()
      return
    }
    if (!this.armed || this.pulsing) return
    if (!this.socket || this.connState !== 'paired' || !this.boundClientId || !this.boundSlotId) return
    if (now < this.cooldownUntil) return

    const delta = this.windowDeltaPct
    const abs = Math.abs(delta)
    if (abs < this.config.thresholdPct) return
    if (this.config.triggerMode === 'up' && delta <= 0) return
    if (this.config.triggerMode === 'down' && delta >= 0) return

    const channel = this.chooseChannel(delta)
    const ratio = abs / this.config.thresholdPct
    const raw = Math.max(10, Math.round(ratio) * 10)
    const intensity = Math.min(this.config.maxIntensity, Math.round(raw / 10) * 10)
    const frames = this.currentFrames()
    this.cooldownUntil = now + this.config.cooldownSec * 1000
    try {
      await this.firePulse(channel, intensity, this.config.durationMs, frames)
      this.pulseCount += 1
      this.lastPulse = {
        delta,
        channel: channel === V4Channel.A ? 'A' : 'B',
        intensity,
        at: now,
      }
      this.lastError = ''
    } catch (error) {
      this.lastError = `电击发送失败：${error?.message || '连接异常'}`
      await this.safeStop()
    }
  }

  applyDevices(devices) {
    const list = Array.isArray(devices) ? devices.filter((d) => d && typeof d === 'object') : []
    const coyote = list.find((d) => String(d.type || '').toUpperCase().startsWith('COYOTE'))
    const pick = coyote || list[0]
    if (pick) {
      this.boundSlotId = String(pick.slotId ?? '')
      this.deviceName = String(pick.name ?? '')
      this.deviceType = String(pick.type ?? '')
    } else {
      this.boundSlotId = ''
      this.deviceName = ''
      this.deviceType = ''
      this.lastError = 'App 里没有可用设备，请确认郊狼已连接手机 App'
    }
  }

  async selectDevices(clientId) {
    try {
      const res = await this.socket?.requestDevices(clientId)
      this.applyDevices(res?.devices)
    } catch (error) {
      this.lastError = `读取设备列表失败：${error?.message || '未知错误'}`
    }
  }

  attachSocket(s) {
    s.on('state', (state) => {
      if (this.socket !== s) return
      this.connState = String(state)
      if (this.connState === 'disconnected' || this.connState === 'idle') {
        this.boundClientId = ''
        this.boundSlotId = ''
        this.deviceName = ''
        this.deviceType = ''
        this.qrSrc = ''
        if (this.armed) {
          this.disarmInternal()
          this.lastError = '连接断开，已自动解除布防'
        }
      }
    })
    s.on('error', (error) => {
      if (this.socket !== s) return
      this.lastError = `郊狼连接异常：${error?.message || '网络错误'}`
    })
    s.on('client-attached', (clientId) => {
      if (this.socket !== s) return
      this.boundClientId = String(clientId || '')
      this.boundSlotId = ''
      this.deviceName = ''
      this.deviceType = ''
      this.lastError = ''
      void this.selectDevices(this.boundClientId)
    })
    s.on('client-disconnected', (clientId) => {
      if (this.socket !== s) return
      if (this.boundClientId && this.boundClientId === String(clientId || '')) {
        this.boundClientId = ''
        this.boundSlotId = ''
        this.deviceName = ''
        this.deviceType = ''
        if (this.armed) {
          this.disarmInternal()
          this.lastError = '手机 App 已断开，已解除布防'
        }
      }
    })
    s.on('devices', (devices, clientId) => {
      if (this.socket !== s) return
      if (clientId && String(clientId) === this.boundClientId) this.applyDevices(devices)
    })
  }

  async connectCoyote() {
    if (this.socket) await this.disconnectCoyote()
    this.connecting = true
    this.connState = 'connecting'
    this.lastError = ''
    this.qrSrc = ''
    this.targetId = ''
    let s = null
    try {
      s = new DglabSocket({ url: RELAY, connectTimeout: 8000 })
      this.socket = s
      this.attachSocket(s)
      const result = await s.connect()
      this.targetId = String(result?.targetId ?? s.targetId ?? '')
      if (!this.targetId) throw new Error('没有拿到配对码')
      const appUrl = `${RELAY}/?tid=${encodeURIComponent(this.targetId)}`
      const scanUrl = SCAN_BASE + encodeURIComponent(appUrl)
      this.qrSrc = await QRCode.toDataURL(scanUrl, { width: 280, margin: 1, errorCorrectionLevel: 'M' })
      this.connecting = false
    } catch (error) {
      this.connecting = false
      this.lastError = `连接郊狼中继失败：${error?.message || '网络错误'}`
      try {
        s?.destroy()
      } catch {
        // 忽略
      }
      if (this.socket === s) {
        this.socket = null
        this.connState = 'error'
      }
      throw error
    }
  }

  async disconnectCoyote() {
    await this.safeStop()
    this.disarmInternal()
    const s = this.socket
    this.socket = null
    this.connecting = false
    this.connState = 'disconnected'
    this.targetId = ''
    this.qrSrc = ''
    this.boundClientId = ''
    this.boundSlotId = ''
    this.deviceName = ''
    this.deviceType = ''
    try {
      s?.destroy()
    } catch {
      // 忽略
    }
  }

  linkStatusText() {
    if (this.connecting || this.connState === 'connecting') return '正在连接中继…'
    if (!this.socket) return '未连接郊狼'
    if (this.connState === 'waiting_for_peer') return '等待 DG-LAB App 扫码'
    if (this.connState === 'paired') {
      if (this.boundSlotId) {
        return `已配对 · ${this.deviceName || this.boundSlotId}${this.deviceType ? ` (${this.deviceType})` : ''}`
      }
      return '已配对 · 未发现可用设备'
    }
    if (this.connState === 'error') return '中继连接失败'
    return '已断开'
  }

  buildState() {
    const appUrl = this.targetId ? `${RELAY}/?tid=${encodeURIComponent(this.targetId)}` : ''
    const scanUrl = appUrl ? SCAN_BASE + encodeURIComponent(appUrl) : ''
    return {
      now: Date.now(),
      sessionId: this.id,
      price: {
        last: this.lastPrice,
        windowDeltaPct: this.windowDeltaPct,
        lastDeltaPct: this.lastDeltaPct,
        change24h: this.change24h,
        lastAt: this.lastPriceAt,
        error: this.priceError,
      },
      history: this.history.map((item) => [item.t, item.price]),
      link: {
        state: this.connState,
        text: this.linkStatusText(),
        connected: !!this.socket,
        paired: this.connState === 'paired',
        targetId: this.targetId,
        pairLink: appUrl,
        scanUrl,
        qrDataUrl: this.qrSrc,
        device: this.boundSlotId
          ? { name: this.deviceName, type: this.deviceType, slotId: this.boundSlotId }
          : null,
      },
      armed: this.armed,
      armExpiresAt: this.armExpiresAt,
      cooldownUntil: this.cooldownUntil,
      pulsing: this.pulsing,
      pulseCount: this.pulseCount,
      lastPulse: this.lastPulse,
      lastError: this.lastError,
      config: this.config,
      waveforms: Object.keys(COYOTE_WAVEFORMS).map((key) => ({
        key,
        label: COYOTE_WAVEFORMS[key]?.label?.cn || key,
      })),
    }
  }

  async shutdown() {
    this.disarmInternal()
    this.stopMonitor()
    await this.safeStop()
    const s = this.socket
    this.socket = null
    try {
      s?.destroy()
    } catch {
      // 忽略
    }
  }
}

// ── 会话管理 ────────────────────────────────────────────────────────────────

const sessions = new Map()

function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const key = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (key) out[key] = decodeURIComponent(value)
  }
  return out
}

function ensureSession(req, res) {
  const cookies = parseCookies(req.headers.cookie)
  let sid = cookies[COOKIE_NAME]
  if (!sid || !SESSION_ID_RE.test(sid)) sid = crypto.randomBytes(16).toString('hex')
  let session = sessions.get(sid)
  if (!session) {
    session = new CoyoteSession(sid)
    sessions.set(sid, session)
  }
  session.touch()
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${sid}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly`)
  return session
}

function onlineCount(now = Date.now()) {
  let count = 0
  for (const session of sessions.values()) {
    if (now - session.lastSeen <= ONLINE_MS) count += 1
  }
  return count
}

function stateResponse(session) {
  return { ...session.buildState(), online: onlineCount() }
}

// ── HTTP ────────────────────────────────────────────────────────────────────

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 65536) {
        reject(new Error('请求过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('JSON 格式错误'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(data))
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const pathname = decodeURIComponent(url.pathname)

    if (pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }

    const session = ensureSession(req, res)

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'))
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
      return
    }
    if (req.method === 'GET' && pathname.startsWith('/public/')) {
      const rel = pathname.slice('/public/'.length)
      const file = path.resolve(__dirname, 'public', rel)
      if (!file.startsWith(path.resolve(__dirname, 'public') + path.sep) || !fs.existsSync(file)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('Not found')
        return
      }
      const ext = path.extname(file)
      res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' })
      res.end(fs.readFileSync(file))
      return
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      sendJson(res, 200, stateResponse(session))
      return
    }

    if (req.method === 'POST') {
      const body = await readBody(req).catch(() => null)
      if (body === null) {
        sendJson(res, 400, { error: '请求格式错误' })
        return
      }
      if (pathname === '/api/connect') {
        try {
          await session.connectCoyote()
          sendJson(res, 200, stateResponse(session))
        } catch (error) {
          sendJson(res, 200, { ...stateResponse(session), error: `连接失败：${error?.message || '网络错误'}` })
        }
        return
      }
      if (pathname === '/api/disconnect') {
        await session.disconnectCoyote()
        sendJson(res, 200, stateResponse(session))
        return
      }
      if (pathname === '/api/arm') {
        const want = body.armed !== false
        if (!want) {
          session.disarmInternal()
          await session.safeStop()
          sendJson(res, 200, stateResponse(session))
          return
        }
        if (!session.socket || session.connState !== 'paired' || !session.boundClientId || !session.boundSlotId) {
          sendJson(res, 409, { error: '先连接郊狼并等设备出现', ...stateResponse(session) })
          return
        }
        session.armed = true
        session.armExpiresAt = Date.now() + session.config.armMinutes * 60000
        session.cooldownUntil = 0
        session.lastError = ''
        sendJson(res, 200, stateResponse(session))
        return
      }
      if (pathname === '/api/panic') {
        session.disarmInternal()
        session.lastError = ''
        await session.safeStop()
        sendJson(res, 200, stateResponse(session))
        return
      }
      if (pathname === '/api/zero') {
        await session.safeStop()
        sendJson(res, 200, stateResponse(session))
        return
      }
      if (pathname === '/api/test') {
        if (!session.socket || session.connState !== 'paired' || !session.boundClientId || !session.boundSlotId) {
          sendJson(res, 409, { error: '先连接郊狼并等设备出现', ...stateResponse(session) })
          return
        }
        if (session.pulsing) {
          sendJson(res, 409, { error: '上一发还在进行', ...stateResponse(session) })
          return
        }
        const channel = session.config.channelMode === 'B' ? V4Channel.B : V4Channel.A
        const intensity = Math.min(10, session.config.maxIntensity)
        const duration = Math.min(800, session.config.durationMs)
        try {
          await session.firePulse(channel, intensity, duration, session.currentFrames())
          sendJson(res, 200, stateResponse(session))
        } catch (error) {
          session.lastError = `测试脉冲失败：${error?.message || '连接异常'}`
          sendJson(res, 500, { error: session.lastError, ...stateResponse(session) })
        }
        return
      }
      if (pathname === '/api/settings') {
        const prevSymbol = session.config.symbol
        if (body.symbol !== undefined && normalizeSymbol(body.symbol, '') === '') {
          sendJson(res, 400, { error: '币种代码不正确（2–12 位字母数字，如 BTC、ETH）', ...stateResponse(session) })
          return
        }
        const raw = { ...session.config }
        const keys = ['symbol', 'thresholdPct', 'maxIntensity', 'durationMs', 'cooldownSec', 'armMinutes', 'triggerMode', 'channelMode', 'waveform']
        for (const key of keys) {
          if (body[key] !== undefined) raw[key] = body[key]
        }
        session.config = normalizeConfig(raw)
        session.saveConfig()
        if (session.config.symbol !== prevSymbol) {
          if (session.armed) {
            session.disarmInternal()
            await session.safeStop()
          }
          session.lastPrice = null
          session.lastDeltaPct = 0
          session.windowDeltaPct = 0
          session.change24h = 0
          session.lastPriceAt = 0
          session.priceError = ''
          session.history = []
          void session.pollPrice()
        }
        if (session.armed) session.armExpiresAt = Date.now() + session.config.armMinutes * 60000
        sendJson(res, 200, stateResponse(session))
        return
      }
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  } catch (error) {
    sendJson(res, 500, { error: error?.message || '服务器内部错误' })
  }
})

setInterval(() => {
  const now = Date.now()
  for (const [id, session] of sessions) {
    if (now - session.lastSeen > INACTIVE_MS && !session.armed) {
      sessions.delete(id)
      void session.shutdown()
    }
  }
}, 30000).unref?.()

server.listen(PORT, HOST, () => {
  console.log(`币种波动电击已启动，监听 ${HOST}:${PORT}`)
  if (HOST === '0.0.0.0' || HOST === '::') {
    console.log(`本机打开：http://127.0.0.1:${PORT}`)
    for (const list of Object.values(os.networkInterfaces())) {
      for (const item of list || []) {
        if (item.family === 'IPv4' && !item.internal) {
          console.log(`局域网分享：http://${item.address}:${PORT}`)
        }
      }
    }
  } else {
    console.log(`打开：http://${HOST}:${PORT}`)
  }
})
