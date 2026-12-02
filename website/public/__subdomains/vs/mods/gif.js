// Minimal GIF89a decoder and encoder for the mods page. No dependencies.
// Decoder: returns the full-screen RGBA frames with disposal applied.
// Encoder: 252-colour fixed palette (6 x 7 x 6 cube) with ordered dithering, LZW, loops forever.
(function (root) {
  const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]

  function interlaceRows(h) {
    const rows = []
    for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) {
      for (let y = start; y < h; y += step) rows.push(y)
    }
    return rows
  }

  function lzwDecode(data, minCode, count) {
    const out = new Uint8Array(count)
    const clear = 1 << minCode
    const end = clear + 1
    const prefix = new Int32Array(4096)
    const suffix = new Uint8Array(4096)
    const length = new Int32Array(4096)
    for (let i = 0; i < clear; i++) { suffix[i] = i; length[i] = 1; prefix[i] = -1 }
    const stack = new Uint8Array(4096)
    let next = end + 1
    let size = minCode + 1
    let prev = -1
    let bitBuf = 0
    let bitCnt = 0
    let p = 0
    let o = 0
    while (o < count) {
      while (bitCnt < size) {
        if (p >= data.length) return out
        bitBuf |= data[p++] << bitCnt
        bitCnt += 8
      }
      const code = bitBuf & ((1 << size) - 1)
      bitBuf >>>= size
      bitCnt -= size
      if (code === clear) { next = end + 1; size = minCode + 1; prev = -1; continue }
      if (code === end) break
      if (prev === -1) { out[o++] = code; prev = code; continue }
      const src = code < next ? code : prev
      const len = length[src]
      let x = src
      for (let k = len - 1; k >= 0; k--) { stack[k] = suffix[x]; x = prefix[x] }
      for (let k = 0; k < len && o < count; k++) out[o++] = stack[k]
      if (code >= next && o < count) out[o++] = stack[0]
      if (next < 4096) {
        prefix[next] = prev
        suffix[next] = stack[0]
        length[next] = length[prev] + 1
        next++
        if (next === (1 << size) && size < 12) size++
      }
      prev = code
    }
    return out
  }

  function parseGif(buffer) {
    const b = new Uint8Array(buffer)
    const sig = String.fromCharCode(...b.subarray(0, 6))
    if (sig !== 'GIF87a' && sig !== 'GIF89a') throw new Error('not a GIF')
    const W = b[6] | (b[7] << 8)
    const H = b[8] | (b[9] << 8)
    const flags = b[10]
    let p = 13
    let globalTable = null
    if (flags & 0x80) {
      const n = 2 << (flags & 7)
      globalTable = b.subarray(p, p + n * 3)
      p += n * 3
    }
    const readSubBlocks = () => {
      const parts = []
      let total = 0
      while (p < b.length) {
        const size = b[p++]
        if (!size) break
        parts.push(b.subarray(p, p + size))
        total += size
        p += size
      }
      const data = new Uint8Array(total)
      let o = 0
      for (const part of parts) { data.set(part, o); o += part.length }
      return data
    }

    const screen = new Uint8ClampedArray(W * H * 4)
    const frames = []
    let gce = null
    let prevDisposal = 0
    let prevRect = null
    let saved = null

    while (p < b.length) {
      const block = b[p++]
      if (block === 0x3b) break
      if (block === 0x21) {
        const label = b[p++]
        if (label === 0xf9) {
          const size = b[p]
          const packed = b[p + 1]
          gce = {
            disposal: (packed >> 2) & 7,
            transparent: packed & 1 ? b[p + 4] : -1,
            delay: (b[p + 2] | (b[p + 3] << 8)) * 10,
          }
          p += 1 + size
          p++ // block terminator
        } else {
          readSubBlocks()
        }
        continue
      }
      if (block === 0x2c) {
        const x = b[p] | (b[p + 1] << 8)
        const y = b[p + 2] | (b[p + 3] << 8)
        const w = b[p + 4] | (b[p + 5] << 8)
        const h = b[p + 6] | (b[p + 7] << 8)
        const f = b[p + 8]
        p += 9
        let table = globalTable
        if (f & 0x80) {
          const n = 2 << (f & 7)
          table = b.subarray(p, p + n * 3)
          p += n * 3
        }
        const interlaced = (f & 0x40) !== 0
        const minCode = b[p++]
        const data = readSubBlocks()
        const indices = lzwDecode(data, minCode, w * h)

        // Apply the previous frame's disposal before drawing this one.
        if (prevDisposal === 2 && prevRect) {
          for (let yy = prevRect.y; yy < Math.min(H, prevRect.y + prevRect.h); yy++) {
            for (let xx = prevRect.x; xx < Math.min(W, prevRect.x + prevRect.w); xx++) {
              const d = (yy * W + xx) * 4
              screen[d] = 0; screen[d + 1] = 0; screen[d + 2] = 0; screen[d + 3] = 0
            }
          }
        } else if (prevDisposal === 3 && saved) {
          screen.set(saved)
        }
        saved = gce && gce.disposal === 3 ? screen.slice() : null

        const rows = interlaced ? interlaceRows(h) : null
        const transparent = gce ? gce.transparent : -1
        for (let r = 0; r < h; r++) {
          const row = y + (rows ? rows[r] : r)
          if (row >= H) continue
          for (let c = 0; c < w; c++) {
            const col = x + c
            if (col >= W) continue
            const idx = indices[r * w + c]
            if (idx === transparent) continue
            const d = (row * W + col) * 4
            const t = table ? idx * 3 : -1
            if (t >= 0 && t + 2 < table.length) {
              screen[d] = table[t]
              screen[d + 1] = table[t + 1]
              screen[d + 2] = table[t + 2]
            } else {
              screen[d] = 0; screen[d + 1] = 0; screen[d + 2] = 0
            }
            screen[d + 3] = 255
          }
        }

        frames.push({
          rgba: screen.slice(),
          delay: gce && gce.delay >= 20 ? gce.delay : 100,
        })
        prevDisposal = gce ? gce.disposal : 0
        prevRect = { x, y, w, h }
        gce = null
        continue
      }
      // Unknown block: stop rather than guess.
      break
    }
    if (!frames.length) throw new Error('GIF has no frames')
    return { width: W, height: H, frames }
  }

  // Fixed palette: index = r * 42 + g * 6 + b, with r 0..5, g 0..6, b 0..5.
  function paletteColor(i) {
    const r = Math.floor(i / 42)
    const g = Math.floor((i % 42) / 6)
    const b = i % 6
    return [Math.round(r * 51), Math.round(g * 42.5), Math.round(b * 51)]
  }

  // RGBA -> palette indices with 4x4 ordered dithering. Alpha is ignored; callers flatten first.
  function quantize(rgba, w, h) {
    const out = new Uint8Array(w * h)
    const clamp = v => (v < 0 ? 0 : v > 255 ? 255 : v)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const s = (y * w + x) * 4
        const t = (BAYER[((y & 3) << 2) | (x & 3)] + 0.5) / 16 - 0.5
        const r = Math.round(clamp(rgba[s] + t * 51) / 51)
        const g = Math.round(clamp(rgba[s + 1] + t * 42.5) / 42.5)
        const b = Math.round(clamp(rgba[s + 2] + t * 51) / 51)
        out[y * w + x] = r * 42 + g * 6 + b
      }
    }
    return out
  }

  function lzwEncode(input, minCode) {
    const clear = 1 << minCode
    const end = clear + 1
    const out = []
    let buf = 0
    let bits = 0
    const emit = (code, size) => {
      buf |= code << bits
      bits += size
      while (bits >= 8) {
        out.push(buf & 255)
        buf >>>= 8
        bits -= 8
      }
    }
    const table = new Int32Array(4096 * 256).fill(-1)
    let size = minCode + 1
    let next = end + 1
    emit(clear, size)
    let prefix = input[0]
    for (let i = 1; i < input.length; i++) {
      const c = input[i]
      const key = (prefix << 8) | c
      const found = table[key]
      if (found !== -1) { prefix = found; continue }
      emit(prefix, size)
      if (next < 4096) {
        table[key] = next
        next++
        if (next > (1 << size) && size < 12) size++
      } else {
        emit(clear, size)
        table.fill(-1)
        next = end + 1
        size = minCode + 1
      }
      prefix = c
    }
    emit(prefix, size)
    emit(end, size)
    if (bits > 0) out.push(buf & 255)
    return out
  }

  // frames: [{ indices: Uint8Array(w*h), delay: ms }]
  function encodeGif(w, h, frames, loop = 0) {
    const bytes = []
    const push = (...values) => { for (const v of values) bytes.push(v) }
    const u16 = v => push(v & 255, (v >> 8) & 255)
    push(0x47, 0x49, 0x46, 0x38, 0x39, 0x61) // GIF89a
    u16(w)
    u16(h)
    push(0xf7, 0, 0) // global table, 256 entries
    for (let i = 0; i < 256; i++) {
      const [r, g, b] = i < 252 ? paletteColor(i) : [0, 0, 0]
      push(r, g, b)
    }
    push(0x21, 0xff, 0x0b)
    for (const ch of 'NETSCAPE2.0') push(ch.charCodeAt(0))
    push(0x03, 0x01)
    u16(loop)
    push(0x00)
    for (const frame of frames) {
      push(0x21, 0xf9, 0x04, 0x04) // dispose: leave as is
      u16(Math.max(2, Math.round(frame.delay / 10)))
      push(0x00, 0x00)
      push(0x2c)
      u16(0)
      u16(0)
      u16(w)
      u16(h)
      push(0x00) // no local table, not interlaced
      push(8) // min LZW code size
      const data = lzwEncode(frame.indices, 8)
      for (let i = 0; i < data.length; i += 255) {
        const chunk = data.subarray ? data.subarray(i, i + 255) : data.slice(i, i + 255)
        push(chunk.length)
        for (const v of chunk) bytes.push(v)
      }
      push(0x00)
    }
    push(0x3b)
    return new Uint8Array(bytes)
  }

  const api = { parseGif, encodeGif, quantize, lzwEncode, lzwDecode, paletteColor }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.GifCodec = api
})(typeof self !== 'undefined' ? self : globalThis)
