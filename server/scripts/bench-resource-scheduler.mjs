#!/usr/bin/env node
/**
 * 合成图片基准测试：比较「单图线程数 × 外层并发数」的缩略图吞吐。
 *
 * 只生成临时图片并写入系统临时目录，不读取、不修改真实照片库，也不访问网络。
 * 运行：
 *   node scripts/bench-resource-scheduler.mjs
 * 可选参数：
 *   --images=8 --width=4032 --height=3024
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'

function argNumber(name, fallback) {
  const raw = process.argv.find((arg) => arg.startsWith(`--${name}=`))
  if (!raw) return fallback
  const n = Number(raw.slice(name.length + 3))
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

const imageCount = argNumber('images', 8)
const width = argNumber('width', 3000)
const height = argNumber('height', 2000)
const target = 480

async function makeSyntheticImages(dir) {
  // 固定伪随机噪声，让 JPEG 内容更接近真实照片（避免纯色图压缩/解码过快造成失真）
  const pixels = Buffer.allocUnsafe(width * height * 3)
  let seed = 0x12345678
  for (let i = 0; i < pixels.length; i += 3) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    pixels[i] = 40 + (seed & 0x7f)
    pixels[i + 1] = 60 + ((seed >>> 8) & 0x7f)
    pixels[i + 2] = 80 + ((seed >>> 16) & 0x7f)
  }
  const files = []
  for (let i = 0; i < imageCount; i++) {
    const file = path.join(dir, `synthetic-${i}.jpg`)
    await sharp(pixels, { raw: { width, height, channels: 3 } })
      .rotate(i % 2 === 0 ? 0 : 180)
      .jpeg({ quality: 88 })
      .toFile(file)
    files.push(file)
  }
  return files
}

async function runConfig(id, label, files, outputDir, threads, concurrency) {
  sharp.concurrency(threads)
  const started = performance.now()
  let next = 0
  async function worker() {
    while (true) {
      const index = next++
      if (index >= files.length) return
      const out = path.join(outputDir, `${id}-${index}.webp`)
      await sharp(files[index], { failOn: 'none' })
        .rotate()
        .resize(target, target, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 90 })
        .toFile(out)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, () => worker()))
  const ms = performance.now() - started
  const perImage = ms / files.length
  console.log(
    `${label.padEnd(28)} threads=${threads} concurrency=${concurrency} total=${ms.toFixed(0)}ms perImage=${perImage.toFixed(1)}ms`,
  )
  return { ms, perImage }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-scheduler-bench-'))
const imagesDir = path.join(tempRoot, 'images')
const outputDir = path.join(tempRoot, 'thumbs')
fs.mkdirSync(imagesDir, { recursive: true })
fs.mkdirSync(outputDir, { recursive: true })

try {
  console.log(`生成 ${imageCount} 张 ${width}x${height} 合成 JPEG（临时目录，不接触真实照片库）…`)
  const files = await makeSyntheticImages(imagesDir)

  const configs = [
    ['a', '2 threads / 1 task（旧后台）', 2, 1],
    ['b', '2 threads / 2 tasks（旧全量）', 2, 2],
    ['c', '1 thread / 3 tasks（自适应共享池 3）', 1, 3],
    ['d', '1 thread / 4 tasks（全共享满额 4）', 1, 4],
  ]

  // 预热一次 sharp，避免首次初始化污染第一组结果
  await runConfig('warmup', 'warmup', files.slice(0, 1), outputDir, 1, 1)

  for (let round = 1; round <= 2; round++) {
    console.log(`\n第 ${round} 轮：`)
    for (const [id, label, threads, concurrency] of configs) {
      await runConfig(id, label, files, outputDir, threads, concurrency)
    }
  }
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
