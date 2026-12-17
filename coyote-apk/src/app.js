import { DglabSocket, V4Channel, COYOTE_WAVEFORMS, COYOTE_WAVEFORM } from 'dglab-kit'
import qrcode from 'qrcode-generator'
import mqtt from 'mqtt'

const RELAY = 'wss://trex.dungeon-lab.cn/v4'
const SCAN_BASE = 'https://dungeon-lab.cn/s/?v=1&action=socket&url='
const POLL_MS = 2000
const WINDOW_SAMPLES = 5
const MAX_HISTORY = 60
const STORAGE_KEY = 'coyote-btc-config-v1'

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

// ── 工具与配置 ──────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id)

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
function loadConfig() {
  try {
    return normalizeConfig(JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'))
  } catch {
    return normalizeConfig(DEFAULTS)
  }
}
function saveConfig() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config))
  } catch {
    // 忽略存储失败
  }
}

let config = loadConfig()

// ── 运行时状态 ──────────────────────────────────────────────────────────────

let armed = false
let armExpiresAt = 0
let socket = null
let connecting = false
let connState = 'idle'
let targetId = ''
let qrSvg = ''
let boundClientId = ''
let boundSlotId = ''
let deviceName = ''
let deviceType = ''
let pulsing = false
let cooldownUntil = 0
let pulseCount = 0
let lastPulse = null
let lastError = ''

let lastPrice = null
let lastDeltaPct = 0
let windowDeltaPct = 0
let change24h = 0
let lastPriceAt = 0
let priceError = ''
let history = []
let polling = false
let busy = false
let toastTimer = null

function showToast(message) {
  const el = $('toast')
  el.textContent = message
  el.classList.add('show')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600)
}
function fmtPrice(n) {
  if (!Number.isFinite(n)) return '—'
  const abs = Math.abs(n)
  const d = abs >= 1000 ? 2 : abs >= 1 ? 4 : 8
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: d })
}
function fmtPct(n) {
  if (!Number.isFinite(n)) return '—'
  return (n > 0 ? '+' : '') + n.toFixed(2) + '%'
}
function toneClass(n) {
  if (!Number.isFinite(n)) return ''
  return n > 0.0001 ? 'good' : n < -0.0001 ? 'bad' : ''
}
function makeQrSvg(text) {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  return qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true })
}

// ── 行情与触发 ──────────────────────────────────────────────────────────────

async function fetchJson(url, timeoutMs = 6000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 coyote-btc-app' },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  } finally {
    clearTimeout(timer)
  }
}

// ── 在线人数（公共 MQTT 心跳，只上报随机编号与时间，不含任何个人信息） ──────

const PRESENCE_TOPIC = 'coyote-btc/presence/v1'
const PEER_TTL_MS = 35000
let onlineCount = 0
const peers = new Map()
let peerId = ''
try {
  peerId = localStorage.getItem('coyote-btc-peer-id') || ''
  if (!peerId) {
    peerId = 'p_' + Math.random().toString(16).slice(2, 10) + Date.now().toString(16)
    localStorage.setItem('coyote-btc-peer-id', peerId)
  }
} catch {
  peerId = 'p_' + Math.random().toString(16).slice(2, 10)
}
function updateOnline() {
  const now = Date.now()
  let count = 0
  for (const ts of peers.values()) if (now - ts <= PEER_TTL_MS) count += 1
  onlineCount = count
  const el = $('onlineChip')
  if (el) el.textContent = count > 0 ? `在线 ${count} 人` : '在线 — 人'
}
function startPresence() {
  try {
    const client = mqtt.connect('wss://broker.emqx.io:8084/mqtt', {
      clientId: 'cbtc_' + Math.random().toString(16).slice(2, 12),
      clean: true,
      connectTimeout: 8000,
      reconnectPeriod: 10000,
      keepalive: 30,
    })
    const heartbeat = () => {
      if (!client.connected) return
      peers.set(peerId, Date.now())
      client.publish(PRESENCE_TOPIC, JSON.stringify({ id: peerId, t: Date.now() }), { qos: 0 })
      updateOnline()
    }
    client.on('connect', () => {
      client.subscribe(PRESENCE_TOPIC, { qos: 0 })
      heartbeat()
    })
    client.on('message', (topic, payload) => {
      if (topic !== PRESENCE_TOPIC) return
      try {
        const msg = JSON.parse(payload.toString())
        if (msg && typeof msg.id === 'string' && msg.id.length <= 48) {
          peers.set(msg.id, Date.now())
          updateOnline()
        }
      } catch {
        // 忽略异常消息
      }
    })
    client.on('error', () => {})
    setInterval(heartbeat, 10000)
    setInterval(() => {
      const now = Date.now()
      for (const [id, ts] of peers) {
        if (now - ts > PEER_TTL_MS) peers.delete(id)
      }
      updateOnline()
    }, 5000)
  } catch {
    // 在线统计不可用时不影响其它功能
  }
}
function pushHistory(ts, price) {
  history.push({ t: ts, price })
  if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY)
}
function disarmInternal() {
  armed = false
  armExpiresAt = 0
  cooldownUntil = 0
}
function chooseChannel(delta) {
  if (config.channelMode === 'A') return V4Channel.A
  if (config.channelMode === 'B') return V4Channel.B
  return delta >= 0 ? V4Channel.A : V4Channel.B
}
function currentFrames() {
  const chosen = COYOTE_WAVEFORMS[config.waveform]
  if (chosen && Array.isArray(chosen.raw) && chosen.raw.length) return chosen.raw
  return COYOTE_WAVEFORMS[COYOTE_WAVEFORM.PULSE].raw
}
async function safeStop() {
  const s = socket
  const clientId = boundClientId
  const slotId = boundSlotId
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
async function firePulse(channel, intensity, durationMs, frames) {
  if (pulsing) throw new Error('上一发还在进行')
  if (!socket || connState !== 'paired' || !boundClientId || !boundSlotId) {
    throw new Error('郊狼未连接')
  }
  pulsing = true
  try {
    await socket.setTempIntensity(boundClientId, boundSlotId, channel, intensity, durationMs)
    await socket.sendPulse(boundClientId, boundSlotId, channel, durationMs, frames)
  } finally {
    pulsing = false
    render()
  }
}
async function evaluateTrigger(now) {
  if (armed && now >= armExpiresAt) {
    disarmInternal()
    lastError = '布防超时，已自动解除'
    void safeStop()
    return
  }
  if (!armed || pulsing) return
  if (!socket || connState !== 'paired' || !boundClientId || !boundSlotId) return
  if (now < cooldownUntil) return

  const delta = windowDeltaPct
  const abs = Math.abs(delta)
  if (abs < config.thresholdPct) return
  if (config.triggerMode === 'up' && delta <= 0) return
  if (config.triggerMode === 'down' && delta >= 0) return

  const channel = chooseChannel(delta)
  const ratio = abs / config.thresholdPct
  const raw = Math.max(10, Math.round(ratio) * 10)
  const intensity = Math.min(config.maxIntensity, Math.round(raw / 10) * 10)
  const frames = currentFrames()
  cooldownUntil = now + config.cooldownSec * 1000
  try {
    await firePulse(channel, intensity, config.durationMs, frames)
    pulseCount += 1
    lastPulse = {
      delta,
      channel: channel === V4Channel.A ? 'A' : 'B',
      intensity,
      at: now,
    }
    lastError = ''
  } catch (error) {
    lastError = `电击发送失败：${error?.message || '连接异常'}`
    await safeStop()
  }
  render()
}
async function pollPrice() {
  if (polling) return
  polling = true
  const symbol = config.symbol
  try {
    if (symbol === 'USDT') {
      if (config.symbol !== symbol) return
      const ts = Date.now()
      lastPrice = 1
      lastDeltaPct = 0
      windowDeltaPct = 0
      change24h = 0
      lastPriceAt = ts
      priceError = ''
      pushHistory(ts, 1)
      await evaluateTrigger(ts)
      return
    }
    const data = await fetchJson(
      `https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${encodeURIComponent(`${symbol}USDT`)}`,
      6000,
    )
    if (config.symbol !== symbol) return
    const price = Number(data?.lastPrice)
    if (!Number.isFinite(price) || price <= 0) throw new Error('bad price')
    const ts = Date.now()
    const prev = lastPrice
    lastPrice = price
    lastDeltaPct = prev && prev > 0 ? ((price - prev) / prev) * 100 : 0
    change24h = Number(data?.priceChangePercent)
    if (!Number.isFinite(change24h)) change24h = 0
    lastPriceAt = ts
    priceError = ''
    pushHistory(ts, price)
    if (history.length > WINDOW_SAMPLES) {
      const old = history[history.length - 1 - WINDOW_SAMPLES].price
      windowDeltaPct = old > 0 ? ((price - old) / old) * 100 : 0
    } else {
      windowDeltaPct = 0
    }
    await evaluateTrigger(ts)
  } catch {
    if (config.symbol === symbol) priceError = `行情获取失败，请检查币种 ${symbol}`
  } finally {
    polling = false
    render()
  }
}

// ── 郊狼连接 ────────────────────────────────────────────────────────────────

function applyDevices(devices) {
  const list = Array.isArray(devices) ? devices.filter((d) => d && typeof d === 'object') : []
  const coyote = list.find((d) => String(d.type || '').toUpperCase().startsWith('COYOTE'))
  const pick = coyote || list[0]
  if (pick) {
    boundSlotId = String(pick.slotId ?? '')
    deviceName = String(pick.name ?? '')
    deviceType = String(pick.type ?? '')
  } else {
    boundSlotId = ''
    deviceName = ''
    deviceType = ''
    lastError = 'App 里没有可用设备，请确认郊狼已连接手机 App'
  }
}
async function selectDevices(clientId) {
  try {
    const res = await socket?.requestDevices(clientId)
    applyDevices(res?.devices)
  } catch (error) {
    lastError = `读取设备列表失败：${error?.message || '未知错误'}`
  }
  render()
}
function attachSocket(s) {
  s.on('state', (state) => {
    if (socket !== s) return
    connState = String(state)
    if (connState === 'disconnected' || connState === 'idle') {
      boundClientId = ''
      boundSlotId = ''
      deviceName = ''
      deviceType = ''
      qrSvg = ''
      if (armed) {
        disarmInternal()
        lastError = '连接断开，已自动解除布防'
      }
    }
    render()
  })
  s.on('error', (error) => {
    if (socket !== s) return
    lastError = `郊狼连接异常：${error?.message || '网络错误'}`
    render()
  })
  s.on('client-attached', (clientId) => {
    if (socket !== s) return
    boundClientId = String(clientId || '')
    boundSlotId = ''
    deviceName = ''
    deviceType = ''
    lastError = ''
    render()
    void selectDevices(boundClientId)
  })
  s.on('client-disconnected', (clientId) => {
    if (socket !== s) return
    if (boundClientId && boundClientId === String(clientId || '')) {
      boundClientId = ''
      boundSlotId = ''
      deviceName = ''
      deviceType = ''
      if (armed) {
        disarmInternal()
        lastError = '手机 App 已断开，已解除布防'
      }
      render()
    }
  })
  s.on('devices', (devices, clientId) => {
    if (socket !== s) return
    if (clientId && String(clientId) === boundClientId) {
      applyDevices(devices)
      render()
    }
  })
}
async function connectCoyote() {
  if (socket) await disconnectCoyote()
  connecting = true
  connState = 'connecting'
  lastError = ''
  qrSvg = ''
  targetId = ''
  render()
  let s = null
  try {
    s = new DglabSocket({ url: RELAY, connectTimeout: 8000 })
    socket = s
    attachSocket(s)
    const result = await s.connect()
    targetId = String(result?.targetId ?? s.targetId ?? '')
    if (!targetId) throw new Error('没有拿到配对码')
    const appUrl = `${RELAY}/?tid=${encodeURIComponent(targetId)}`
    const scanUrl = SCAN_BASE + encodeURIComponent(appUrl)
    qrSvg = makeQrSvg(scanUrl)
    connecting = false
    render()
  } catch (error) {
    connecting = false
    lastError = `连接郊狼中继失败：${error?.message || '网络错误'}`
    try {
      s?.destroy()
    } catch {
      // 忽略
    }
    if (socket === s) {
      socket = null
      connState = 'error'
    }
    render()
    throw error
  }
}
async function disconnectCoyote() {
  await safeStop()
  disarmInternal()
  const s = socket
  socket = null
  connecting = false
  connState = 'disconnected'
  targetId = ''
  qrSvg = ''
  boundClientId = ''
  boundSlotId = ''
  deviceName = ''
  deviceType = ''
  try {
    s?.destroy()
  } catch {
    // 忽略
  }
  render()
}

// ── 界面 ────────────────────────────────────────────────────────────────────

function linkStatusText() {
  if (connecting || connState === 'connecting') return '正在连接中继…'
  if (!socket) return '未连接郊狼'
  if (connState === 'waiting_for_peer') return '等待 DG-LAB App 扫码'
  if (connState === 'paired') {
    if (boundSlotId) {
      return `已配对 · ${deviceName || boundSlotId}${deviceType ? ` (${deviceType})` : ''}`
    }
    return '已配对 · 未发现可用设备'
  }
  if (connState === 'error') return '中继连接失败'
  return '已断开'
}
function waveformOptions() {
  return Object.keys(COYOTE_WAVEFORMS).map((key) => ({ key, label: COYOTE_WAVEFORMS[key]?.label?.cn || key }))
}
function fillForm() {
  $('symbol').value = config.symbol
  $('triggerMode').value = config.triggerMode
  $('channelMode').value = config.channelMode
  $('waveform').value = config.waveform
  $('thresholdPct').value = config.thresholdPct
  $('maxIntensity').value = config.maxIntensity
  $('durationMs').value = config.durationMs
  $('cooldownSec').value = config.cooldownSec
  $('armMinutes').value = config.armMinutes
}
function drawChart() {
  const line = $('line')
  const area = $('area')
  if (!history || history.length < 2) {
    line.setAttribute('points', '')
    area.setAttribute('d', '')
    return
  }
  const prices = history.map((item) => Number(item.price)).filter(Number.isFinite)
  if (prices.length < 2) return
  const min = Math.min(...prices)
  const max = Math.max(...prices)
  const span = max - min || 1
  const n = prices.length
  const pts = prices.map((p, i) => {
    const x = (i / (n - 1)) * 300
    const y = 78 - ((p - min) / span) * 68
    return [x, y]
  })
  line.setAttribute('points', pts.map((p) => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' '))
  area.setAttribute('d', 'M0,84 L' + pts.map((p) => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' L') + ' L300,84 Z')
}
let lastQrShown = ''
let formReady = false
function render() {
  const now = Date.now()
  const symbol = config.symbol
  $('title').textContent = '波动电击 · ' + symbol
  $('pairLabel').textContent = symbol + '/USDT'
  const onlineEl = $('onlineChip')
  if (onlineEl) onlineEl.textContent = onlineCount > 0 ? `在线 ${onlineCount} 人` : '在线 — 人'
  $('price').textContent = fmtPrice(lastPrice)
  const d10 = $('delta10')
  d10.textContent = '10秒 ' + fmtPct(windowDeltaPct)
  d10.className = 'chip ' + toneClass(windowDeltaPct)
  const d24 = $('delta24')
  d24.textContent = '24h ' + fmtPct(change24h)
  d24.className = 'chip ' + toneClass(change24h)
  drawChart()

  $('pulseCount').textContent = String(pulseCount)
  $('lastPulse').textContent = lastPulse
    ? '上次 ' + fmtPct(lastPulse.delta) + ' · ' + lastPulse.channel + ' 通道 · 强度 ' + lastPulse.intensity
    : '还没有触发过'
  const err = lastError || priceError || ''
  const errorEl = $('errorText')
  errorEl.hidden = !err
  errorEl.textContent = err

  $('statusChip').textContent = linkStatusText()
  $('linkText').textContent = linkStatusText()
  $('linkLine').textContent = targetId
    ? `${RELAY}/?tid=${encodeURIComponent(targetId)}`
    : ''
  const armedChip = $('armedChip')
  armedChip.textContent = armed
    ? '已布防 · 剩 ' + Math.max(0, Math.ceil((armExpiresAt - now) / 60000)) + ' 分钟'
    : '未布防'
  armedChip.className = 'chip' + (armed ? ' armed' : '')
  const cool = armed && cooldownUntil > now
  const coolChip = $('cooldownChip')
  coolChip.hidden = !cool
  if (cool) coolChip.textContent = '冷却 ' + Math.ceil((cooldownUntil - now) / 1000) + ' 秒'

  const qrWrap = $('qrWrap')
  const showQr = !!qrSvg && connState !== 'paired'
  qrWrap.hidden = !showQr
  if (showQr) {
    if (lastQrShown !== qrSvg) {
      $('qrBox').innerHTML = qrSvg
      lastQrShown = qrSvg
    }
  } else if (lastQrShown) {
    $('qrBox').innerHTML = ''
    lastQrShown = ''
  }
  const deviceEl = $('deviceText')
  if (boundSlotId) {
    deviceEl.hidden = false
    deviceEl.textContent = '设备：' + (deviceName || boundSlotId) + (deviceType ? ' (' + deviceType + ')' : '')
  } else {
    deviceEl.hidden = true
  }
  $('connectBtn').textContent = socket ? '断开郊狼' : (connecting ? '连接中…' : '连接郊狼')
  $('copyBtn').hidden = !targetId
  $('armBtn').textContent = armed ? '解除布防' : '布防'
  $('armBtn').className = 'btn ' + (armed ? 'armed' : 'primary')

  if (!formReady) {
    fillForm()
    formReady = true
  }
}

async function withBusy(fn) {
  if (busy) return
  busy = true
  try {
    await fn()
  } catch (error) {
    showToast(error?.message || '操作失败')
  } finally {
    busy = false
    render()
  }
}

function initUi() {
  const wf = $('waveform')
  for (const item of waveformOptions()) {
    const opt = document.createElement('option')
    opt.value = item.key
    opt.textContent = item.label
    wf.appendChild(opt)
  }
  fillForm()

  $('connectBtn').addEventListener('click', () => withBusy(async () => {
    $('connectBtn').disabled = true
    try {
      if (socket) {
        await disconnectCoyote()
        showToast('已断开郊狼')
      } else {
        await connectCoyote()
        showToast('已生成配对码，请用 DG-LAB App 扫码')
      }
    } finally {
      $('connectBtn').disabled = false
    }
  }))

  $('copyBtn').addEventListener('click', async () => {
    if (!targetId) return
    const link = SCAN_BASE + encodeURIComponent(`${RELAY}/?tid=${encodeURIComponent(targetId)}`)
    try {
      await navigator.clipboard.writeText(link)
      showToast('已复制配对链接')
    } catch {
      const ta = document.createElement('textarea')
      ta.value = link
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
      showToast('已复制配对链接')
    }
  })

  $('armBtn').addEventListener('click', () => withBusy(async () => {
    if (armed) {
      disarmInternal()
      await safeStop()
      showToast('已解除布防')
      return
    }
    if (!socket || connState !== 'paired' || !boundClientId || !boundSlotId) {
      showToast('先连接郊狼并等设备出现')
      return
    }
    armed = true
    armExpiresAt = Date.now() + config.armMinutes * 60000
    cooldownUntil = 0
    lastError = ''
    showToast('已布防，波动达到阈值会触发电击')
  }))

  $('panicBtn').addEventListener('click', () => withBusy(async () => {
    disarmInternal()
    lastError = ''
    await safeStop()
    showToast('已急停并清零强度')
  }))

  $('zeroBtn').addEventListener('click', () => withBusy(async () => {
    await safeStop()
    showToast('已清零强度与波形')
  }))

  $('testBtn').addEventListener('click', () => withBusy(async () => {
    if (!socket || connState !== 'paired' || !boundClientId || !boundSlotId) {
      showToast('先连接郊狼并等设备出现')
      return
    }
    if (pulsing) {
      showToast('上一发还在进行')
      return
    }
    const channel = config.channelMode === 'B' ? V4Channel.B : V4Channel.A
    const intensity = Math.min(10, config.maxIntensity)
    const duration = Math.min(800, config.durationMs)
    $('testBtn').disabled = true
    try {
      await firePulse(channel, intensity, duration, currentFrames())
      showToast('测试脉冲已发送')
    } catch (error) {
      lastError = `测试脉冲失败：${error?.message || '连接异常'}`
      showToast('发送失败，见状态提示')
    } finally {
      $('testBtn').disabled = false
    }
  }))

  $('settingsForm').addEventListener('submit', (event) => {
    event.preventDefault()
    if (busy) return
    const raw = {
      ...config,
      symbol: $('symbol').value.trim(),
      triggerMode: $('triggerMode').value,
      channelMode: $('channelMode').value,
      waveform: $('waveform').value,
      thresholdPct: Number($('thresholdPct').value),
      maxIntensity: Number($('maxIntensity').value),
      durationMs: Number($('durationMs').value),
      cooldownSec: Number($('cooldownSec').value),
      armMinutes: Number($('armMinutes').value),
    }
    if (normalizeSymbol(raw.symbol, '') === '') {
      showToast('币种代码不正确（2–12 位字母数字，如 BTC、ETH）')
      return
    }
    const prevSymbol = config.symbol
    config = normalizeConfig(raw)
    saveConfig()
    if (config.symbol !== prevSymbol) {
      if (armed) {
        disarmInternal()
        void safeStop()
      }
      lastPrice = null
      lastDeltaPct = 0
      windowDeltaPct = 0
      change24h = 0
      lastPriceAt = 0
      priceError = ''
      history = []
      void pollPrice()
    }
    if (armed) armExpiresAt = Date.now() + config.armMinutes * 60000
    fillForm()
    render()
    saveConfig()
    showToast('设置已保存')
  })
}

function start() {
  initUi()
  render()
  startPresence()
  void pollPrice()
  setInterval(() => {
    void pollPrice()
  }, POLL_MS)
  setInterval(render, 500)
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', start)
} else {
  start()
}
