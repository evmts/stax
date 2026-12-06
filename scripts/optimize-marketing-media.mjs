#!/usr/bin/env node
// Encodes marketing site PNG captures into crisp AVIF + WebP and GIF reels into VP9 WebM + H.264 MP4.
// Keeps original PNG/GIF assets as lossless fallbacks for SRI manifests and tests.
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, statSync } from "node:fs"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"

const mediaDir = fileURLToPath(new URL("../apps/site/public/media/", import.meta.url))
if (!existsSync(mediaDir)) {
  throw new Error(`Missing media directory: ${mediaDir}`)
}

const pyScript = `
import glob, os, sys
from PIL import Image

media_dir = sys.argv[1]
total_png = 0
total_webp = 0
total_avif = 0

for p in sorted(glob.glob(os.path.join(media_dir, "shot-*.png"))):
    base = os.path.splitext(p)[0]
    webp_path = base + ".webp"
    avif_path = base + ".avif"
    im = Image.open(p).convert("RGB")
    im.save(webp_path, "WEBP", quality=84, method=6)
    im.save(avif_path, "AVIF", quality=64, speed=4)
    s_png = os.path.getsize(p)
    s_webp = os.path.getsize(webp_path)
    s_avif = os.path.getsize(avif_path)
    total_png += s_png
    total_webp += s_webp
    total_avif += s_avif
    print(f"IMG {os.path.basename(p):30s} PNG={s_png/1024:6.1f} KiB -> WebP={s_webp/1024:5.1f} KiB | AVIF={s_avif/1024:5.1f} KiB")

print(f"TOTAL IMAGES: PNG={total_png/1024:.1f} KiB -> WebP={total_webp/1024:.1f} KiB ({total_png/max(total_webp,1):.1f}x) | AVIF={total_avif/1024:.1f} KiB ({total_png/max(total_avif,1):.1f}x)")
`

execFileSync("python3", ["-c", pyScript, mediaDir], { stdio: "inherit" })

const gifs = readdirSync(mediaDir)
  .filter((f) => f.endsWith(".gif"))
  .sort()

let totalGif = 0
let totalWebm = 0
let totalMp4 = 0

for (const gif of gifs) {
  const inPath = join(mediaDir, gif)
  const stem = basename(gif, ".gif")
  const webmPath = join(mediaDir, `${stem}.webm`)
  const mp4Path = join(mediaDir, `${stem}.mp4`)

  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-i",
      inPath,
      "-c:v",
      "libvpx-vp9",
      "-crf",
      "30",
      "-b:v",
      "0",
      "-pix_fmt",
      "yuv420p",
      "-vf",
      "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-row-mt",
      "1",
      "-deadline",
      "good",
      "-cpu-used",
      "2",
      "-an",
      webmPath,
    ],
    { stdio: "inherit" },
  )

  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-i",
      inPath,
      "-c:v",
      "libx264",
      "-crf",
      "24",
      "-preset",
      "slow",
      "-pix_fmt",
      "yuv420p",
      "-vf",
      "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-movflags",
      "+faststart",
      "-an",
      mp4Path,
    ],
    { stdio: "inherit" },
  )

  const sGif = statSync(inPath).size
  const sWebm = statSync(webmPath).size
  const sMp4 = statSync(mp4Path).size
  totalGif += sGif
  totalWebm += sWebm
  totalMp4 += sMp4
  console.log(
    `VID ${gif.padEnd(30)} GIF=${(sGif / 1024).toFixed(1).padStart(6)} KiB -> WebM=${(sWebm / 1024).toFixed(1).padStart(5)} KiB | MP4=${(sMp4 / 1024).toFixed(1).padStart(5)} KiB`,
  )
}

console.log(
  `TOTAL VIDEOS: GIF=${(totalGif / 1024).toFixed(1)} KiB -> WebM=${(totalWebm / 1024).toFixed(1)} KiB (${(totalGif / Math.max(totalWebm, 1)).toFixed(1)}x) | MP4=${(totalMp4 / 1024).toFixed(1)} KiB (${(totalGif / Math.max(totalMp4, 1)).toFixed(1)}x)`,
)
