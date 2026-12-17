// 生成 192x192 的 App 图标（无第三方依赖）
import zlib from 'node:zlib'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const out = path.join(root, 'android/res/drawable/ic_launcher.png')
const W = 192, H = 192
const buf = Buffer.alloc(W * H * 4)
function px(x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= W || y >= H) return
  const i = (y * W + x) * 4
  const al = a / 255
  buf[i] = Math.round(buf[i] * (1 - al) + r * al)
  buf[i + 1] = Math.round(buf[i + 1] * (1 - al) + g * al)
  buf[i + 2] = Math.round(buf[i + 2] * (1 - al) + b * al)
  buf[i + 3] = 255
}
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) px(x, y, 11, 16, 32)
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const dx = x - 96, dy = y - 96, d = Math.hypot(dx, dy)
  if (d < 88) {
    const a = Math.max(0, 1 - d / 88)
    px(x, y, 40 + Math.round(40 * a), 80 + Math.round(60 * a), 170 + Math.round(50 * a))
  }
  if (d < 88 && d > 80) px(x, y, 110, 168, 255, 180)
}
const bolt = [[106, 28], [58, 108], [90, 108], [76, 164], [136, 82], [102, 82], [116, 28]]
function inside(px_, py_, poly) {
  let c = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j]
    if ((yi > py_) !== (yj > py_) && px_ < ((xj - xi) * (py_ - yi)) / (yj - yi) + xi) c = !c
  }
  return c
}
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inside(x + 0.5, y + 0.5, bolt)) px(x, y, 255, 207, 74)
const raw = Buffer.alloc((W * 4 + 1) * H)
for (let y = 0; y < H; y++) {
  raw[y * (W * 4 + 1)] = 0
  buf.copy(raw, y * (W * 4 + 1) + 1, y * W * 4, (y + 1) * W * 4)
}
function crc32(b) {
  let c = 0xffffffff
  for (let i = 0; i < b.length; i++) {
    c ^= b[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0)
  }
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(W, 0)
ihdr.writeUInt32BE(H, 4)
ihdr[8] = 8
ihdr[9] = 6
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw)),
  chunk('IEND', Buffer.alloc(0)),
])
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, png)
console.log('icon written', out, png.length)
