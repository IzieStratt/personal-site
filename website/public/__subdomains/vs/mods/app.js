const { parseGif, encodeGif, quantize } = GifCodec

const canvas = document.querySelector('#preview')
const ctx = canvas.getContext('2d')
const baseInput = document.querySelector('#base-file')
const baseName = document.querySelector('#base-name')
const messageInput = document.querySelector('#message')
const textSize = document.querySelector('#text-size')
const bandInput = document.querySelector('#band')
const crunchInput = document.querySelector('#crunch')
const textColor = document.querySelector('#text-color')
const status = document.querySelector('#status')
const resultWrap = document.querySelector('#result')
const resultImg = document.querySelector('#result-img')

const DEFAULT_GIF = 'low-tier-god-ltg.gif'
// Jost Black is the closest match to the reference GIF text (Futura-style geometric black).
const FONT = '"Jost Black", "Arial Black", Impact, sans-serif'

// Base media: frames are full-size RGBA. baseW/baseH is the base's size; the band sits above it.
let frames = []
let baseW = 0
let baseH = 0
let bandH = 0
let outH = 0
let bandData = null
let renders = []
let renderToken = 0
let playToken = 0
let resultUrl = null
// Same JPEG crunch passes as googer's degradeStrip: scale down, scale back up, JPEG-encode at these qualities.
const CRUNCH_PASSES = [
  [0.5774754362215221, 'bicubic', 38],
  [0.770790996720557, 'nearest', 47],
  [0.6254749892784898, 'bilinear', 30],
  [0.7243612051336009, 'bilinear', 55],
  [0.7415414014314081, 'nearest', 60],
]

function setStatus(text) {
  status.textContent = text
}

function wrapLines(text, maxW, c) {
  const lines = []
  for (const paragraph of text.split(/\r?\n/)) {
    let line = ''
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word
      if (line && c.measureText(candidate).width > maxW) {
        lines.push(line)
        line = word
      } else {
        line = candidate
      }
    }
    if (line) lines.push(line)
  }
  return lines
}

// Draws the white band with the message centred in it. The text starts at the chosen
// size and shrinks until the wrapped block fits the band.
function drawBand(bandCanvas, text, color) {
  const c = bandCanvas.getContext('2d')
  c.fillStyle = '#fff'
  c.fillRect(0, 0, baseW, bandH)
  if (!text) return
  const boxW = baseW * 0.92
  const boxH = bandH * 0.9
  let px = Math.max(4, Math.round(Number(textSize.value) / 100 * bandH))
  let lines = []
  let lh = 0
  for (;;) {
    c.font = `900 ${px}px ${FONT}`
    lh = px * 1.05
    lines = wrapLines(text, boxW, c)
    const fits = lines.length * lh <= boxH && lines.every(line => c.measureText(line).width <= boxW)
    if (fits || px <= 4) break
    px -= 1
  }
  c.font = `900 ${px}px ${FONT}`
  c.fillStyle = color
  c.textAlign = 'center'
  c.textBaseline = 'middle'
  let y = (bandH - lines.length * lh) / 2 + lh / 2
  for (const line of lines) {
    c.fillText(line, baseW / 2, y)
    y += lh
  }
}

// Output frame: band on top, base frame below, flattened onto black where the base is transparent.
function composeFrame(frame) {
  const out = new Uint8ClampedArray(baseW * outH * 4)
  out.set(bandData, 0)
  const offset = bandH * baseW * 4
  const src = frame.rgba
  for (let i = 0; i < baseW * baseH; i++) {
    const s = i * 4
    const d = offset + s
    const a = src[s + 3] / 255
    out[d] = src[s] * a
    out[d + 1] = src[s + 1] * a
    out[d + 2] = src[s + 2] * a
    out[d + 3] = 255
  }
  return out
}

// Runs `passes` rounds of scale-down, scale-up and JPEG encode, so the output looks like a re-shared meme.
async function crunch(rgba, passes) {
  const cur = document.createElement('canvas')
  cur.width = baseW
  cur.height = outH
  const curCtx = cur.getContext('2d')
  curCtx.putImageData(new ImageData(rgba, baseW, outH), 0, 0)
  for (const [scale, interpolation, quality] of CRUNCH_PASSES.slice(0, passes)) {
    const small = document.createElement('canvas')
    small.width = Math.max(1, Math.floor(baseW * scale))
    small.height = Math.max(1, Math.floor(outH * scale))
    const smallCtx = small.getContext('2d')
    smallCtx.imageSmoothingEnabled = interpolation !== 'nearest'
    smallCtx.imageSmoothingQuality = interpolation === 'bicubic' ? 'high' : 'low'
    smallCtx.drawImage(cur, 0, 0, small.width, small.height)
    const restored = document.createElement('canvas')
    restored.width = baseW
    restored.height = outH
    const restoredCtx = restored.getContext('2d')
    restoredCtx.imageSmoothingEnabled = true
    restoredCtx.imageSmoothingQuality = 'high'
    restoredCtx.drawImage(small, 0, 0, baseW, outH)
    // toDataURL encodes synchronously (same as googer); toBlob stalls in some headless builds.
    const jpeg = new Image()
    jpeg.src = restored.toDataURL('image/jpeg', quality / 100)
    await jpeg.decode()
    curCtx.clearRect(0, 0, baseW, outH)
    curCtx.drawImage(jpeg, 0, 0)
  }
  return curCtx.getImageData(0, 0, baseW, outH).data
}

// Builds every output frame (band + base, crunched). Cancelled if settings change mid-way.
async function rebuildRenders() {
  const token = ++renderToken
  const passes = Number(crunchInput.value)
  const built = []
  for (const frame of frames) {
    const composed = composeFrame(frame)
    built.push(passes > 0 ? await crunch(composed, passes) : composed)
    if (token !== renderToken) return
  }
  renders = built
  startPreview()
}

function showFrame(index) {
  ctx.putImageData(new ImageData(renders[index], baseW, outH), 0, 0)
}

async function layout() {
  const text = messageInput.value.trim()
  await document.fonts.load('900 40px "Jost Black"').catch(() => {})
  const color = textColor.value
  bandH = Math.round(baseH * Number(bandInput.value) / 100)
  outH = bandH + baseH
  const band = document.createElement('canvas')
  band.width = baseW
  band.height = bandH
  drawBand(band, text, color)
  bandData = band.getContext('2d').getImageData(0, 0, baseW, bandH).data
  canvas.width = baseW
  canvas.height = outH
  await rebuildRenders()
}

function startPreview() {
  const token = ++playToken
  if (!renders.length) return
  let i = 0
  const step = () => {
    if (token !== playToken) return
    showFrame(i)
    const delay = frames[i].delay
    i = (i + 1) % renders.length
    if (renders.length > 1) setTimeout(step, delay)
  }
  step()
}

async function loadGif(buffer) {
  const gif = parseGif(buffer)
  baseW = gif.width
  baseH = gif.height
  frames = gif.frames
}

async function loadImageFile(file) {
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    baseW = image.naturalWidth
    baseH = image.naturalHeight
    const c = document.createElement('canvas')
    c.width = baseW
    c.height = baseH
    const cx = c.getContext('2d')
    cx.drawImage(image, 0, 0)
    frames = [{ rgba: cx.getImageData(0, 0, baseW, baseH).data, delay: 100 }]
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function loadBase(source) {
  if (source.kind === 'default') {
    const response = await fetch(DEFAULT_GIF)
    if (!response.ok) throw new Error('default gif missing')
    await loadGif(await response.arrayBuffer())
    baseName.textContent = 'Built-in low tier god'
  } else {
    const file = source.file
    const isGif = /gif/i.test(file.type) || /\.gif$/i.test(file.name)
    if (isGif) await loadGif(await file.arrayBuffer())
    else await loadImageFile(file)
    baseName.textContent = `${file.name} (${baseW} x ${baseH})`
  }
  await layout()
  setStatus('Ready. Nothing was uploaded.')
}

baseInput.addEventListener('change', async () => {
  const file = baseInput.files[0]
  if (!file) return
  setStatus('Opening that file...')
  try {
    await loadBase({ kind: 'file', file })
  } catch {
    setStatus('That file could not be opened by this browser.')
  }
})

const dropzone = document.querySelector('#base-dropzone')
dropzone.addEventListener('dragover', event => { event.preventDefault(); dropzone.classList.add('dragging') })
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragging'))
dropzone.addEventListener('drop', event => {
  event.preventDefault()
  dropzone.classList.remove('dragging')
  const file = event.dataTransfer.files[0]
  if (!file) return
  baseInput.value = ''
  setStatus('Opening that file...')
  loadBase({ kind: 'file', file }).catch(() => setStatus('That file could not be opened by this browser.'))
})

messageInput.addEventListener('input', () => layout())
textColor.addEventListener('input', () => layout())
textSize.addEventListener('input', () => {
  textSize.nextElementSibling.value = `${textSize.value}%`
  layout()
})
bandInput.addEventListener('input', () => {
  bandInput.nextElementSibling.value = `${bandInput.value}%`
  layout()
})
crunchInput.addEventListener('input', () => {
  crunchInput.nextElementSibling.value = `${crunchInput.value} passes`
  layout()
})

document.querySelector('#reset').addEventListener('click', () => {
  baseInput.value = ''
  messageInput.value = 'Mods, turn on the death ray'
  textSize.value = 40
  textSize.nextElementSibling.value = '40%'
  bandInput.value = 55
  bandInput.nextElementSibling.value = '55%'
  crunchInput.value = 2
  crunchInput.nextElementSibling.value = '2 passes'
  textColor.value = '#000000'
  resultWrap.hidden = true
  setStatus('Resetting...')
  loadBase({ kind: 'default' }).catch(() => setStatus('The built-in GIF could not be loaded.'))
})

document.querySelector('#png').addEventListener('click', () => {
  if (!renders.length) {
    setStatus('Nothing to export yet.')
    return
  }
  const link = document.createElement('a')
  link.download = 'mods.png'
  link.href = canvas.toDataURL('image/png')
  link.click()
  setStatus('PNG exported locally (the frame currently shown).')
})

document.querySelector('#download').addEventListener('click', async () => {
  if (!renders.length) {
    setStatus('Nothing to export yet.')
    return
  }
  setStatus('Encoding GIF... this can take a few seconds for long clips.')
  await new Promise(resolve => setTimeout(resolve, 20))
  try {
    const encoded = renders.map((rgba, i) => ({
      indices: quantize(rgba, baseW, outH),
      delay: frames[i].delay,
    }))
    const bytes = encodeGif(baseW, outH, encoded)
    const blob = new Blob([bytes], { type: 'image/gif' })
    if (resultUrl) URL.revokeObjectURL(resultUrl)
    resultUrl = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.download = 'mods.gif'
    link.href = resultUrl
    link.click()
    resultImg.src = resultUrl
    resultWrap.hidden = false
    setStatus(`GIF exported locally (${frames.length} frames, ${Math.round(bytes.length / 1024)} KB).`)
  } catch (error) {
    setStatus(`GIF export failed: ${error.message}`)
  }
})

loadBase({ kind: 'default' }).catch(() => setStatus('The built-in GIF could not be loaded.'))
