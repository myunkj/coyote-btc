import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const root = path.dirname(fileURLToPath(import.meta.url))
const result = await esbuild.build({
  entryPoints: [path.join(root, 'src/app.js')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome80'],
  minify: true,
  write: false,
  legalComments: 'none',
})
const js = result.outputFiles[0].text
const template = fs.readFileSync(path.join(root, 'src/index.template.html'), 'utf8')
const script = `<script>\n${js.replace(/<\/script/gi, '<\\/script')}\n</script>`
// 用函数替换，避免压缩后的代码里的 $& / $' 等被当成替换模式
const html = template.replace('<!--APP_JS-->', () => script)
fs.mkdirSync(path.join(root, 'dist'), { recursive: true })
fs.writeFileSync(path.join(root, 'dist/index.html'), html)
fs.mkdirSync(path.join(root, 'android/assets'), { recursive: true })
fs.writeFileSync(path.join(root, 'android/assets/index.html'), html)
console.log('built index.html', html.length, 'bytes')
