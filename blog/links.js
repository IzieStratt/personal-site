// What a post links to (no Node APIs: cli.js and the worker both use this).
import { render } from './markdown.js'

const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')

// every image/video/link in a body, read back from the rendered html so code blocks don't count
export function linksIn(body) {
  return [...render(body).matchAll(/<(img|video|audio|a) (?:src|href)="([^"]*)"(?: alt="([^"]*)")?/g)]
    .map(([, tag, url, alt]) => ({ tag, url: unescape(url), alt: alt === undefined ? undefined : unescape(alt) }))
}

export const decode = (s) => { try { return decodeURIComponent(s) } catch { return s } }

// the path on our site a url points at, or null if it's somewhere else
export function localPath(url) {
  const own = url.match(/^https?:\/\/blog\.izie\.top(\/.*)?$/i) ? url.replace(/^https?:\/\/[^/]+/i, '') || '/'
    : url.match(/^https?:\/\/izie\.top\/cdn\//i) ? url.replace(/^https?:\/\/[^/]+/i, '') : url
  if (!own.startsWith('/') || own.startsWith('//')) return null
  return decode(own.split(/[?#]/)[0])
}

// attachments a body uses, as "<year>/<name>"
export const attachmentsIn = (body) => [...new Set(linksIn(body)
  .map((l) => localPath(l.url)?.match(/^\/cdn\/blog\/(\d{4})\/([^/]+)$/))
  .filter(Boolean).map((m) => `${m[1]}/${m[2]}`))]
