import { handleNodeRequest } from './adapter.js'

const TIMEOUT_MS = 30000
const MAX_MANIFEST_BYTES = 5 * 1024 * 1024
/**
 * IPTV playlist URLs often redirect to one of several servers. Each server
 * numbers its segments differently, so when consecutive playlist reloads land
 * on different servers the live timeline jumps by an hour or more and the
 * player freezes. Keep reloading a playlist from the server it first went to.
 */
const stickyManifests = new Map<string, string>()
const MAX_STICKY_MANIFESTS = 500

function isAllowedUrl(value: string) {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol)) return false
    const host = url.hostname.toLowerCase()
    if (host === 'localhost' || host === '::1' || host.endsWith('.local')) return false
    if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return false
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return false
    return true
  } catch {
    return false
  }
}

function proxiedUrl(target: URL, requestUrl: string) {
  return `${new URL('/api/stream', requestUrl).origin}/api/stream?url=${encodeURIComponent(target.toString())}`
}

function rewriteManifest(content: string, requestUrl: string, baseUrl: URL) {
  return content
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim()
      if (!trimmed) return line
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (_match, value: string) => {
          try { return `URI="${proxiedUrl(new URL(value, baseUrl), requestUrl)}"` } catch { return `URI="${value}"` }
        })
      }
      try { return proxiedUrl(new URL(trimmed, baseUrl), requestUrl) } catch { return line }
    })
    .join('\n')
}

function responseHeaders(source: Headers) {
  const headers = new Headers()
  for (const key of ['content-type', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = source.get(key)
    if (value) headers.set(key, value)
  }
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate')
  headers.set('Pragma', 'no-cache')
  headers.set('Access-Control-Allow-Origin', '*')
  headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified')
  return headers
}

export async function handleStream(req: Request): Promise<Response> {
  if (req.method !== 'GET') return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET' } })
  const targetValue = new URL(req.url).searchParams.get('url')?.trim()
  if (!targetValue || !isAllowedUrl(targetValue)) return new Response('URL inválida ou destino não permitido.', { status: 400 })
  const target = new URL(targetValue)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS)

  try {
    const requestRange = req.headers.get('range')
    const requestReferer = req.headers.get('referer')
    const requestOrigin = req.headers.get('origin')
    const upstreamHeaders: Record<string, string> = {
      Accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, video/mp2t, */*',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36 StreamHub/1.0',
      'Accept-Encoding': 'identity',
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
    }
    if (requestRange) upstreamHeaders.Range = requestRange
    upstreamHeaders.Referer = requestReferer || `${target.origin}/`
    upstreamHeaders.Origin = requestOrigin || target.origin

    let upstream: Response | null = null
    const stickyUrl = stickyManifests.get(target.toString())
    if (stickyUrl) {
      try {
        const response = await fetch(stickyUrl, { signal: controller.signal, headers: upstreamHeaders, redirect: 'follow' })
        if (response.ok) upstream = response
        else { stickyManifests.delete(target.toString()); void response.body?.cancel().catch(() => undefined) }
      } catch {
        stickyManifests.delete(target.toString())
      }
    }
    if (!upstream) upstream = await fetch(target, { signal: controller.signal, headers: upstreamHeaders, redirect: 'follow' })
    if (!upstream.ok) return new Response(`Servidor de origem respondeu HTTP ${upstream.status}.`, { status: upstream.status, headers: { 'Access-Control-Allow-Origin': '*' } })

    const contentType = upstream.headers.get('content-type') || ''
    const contentLength = upstream.headers.get('content-length') || ''
    const finalUrl = new URL(upstream.url || target.toString())
    const diagnostic = {
  timestamp: new Date().toISOString(),
  originalHost: target.hostname,
  finalHost: finalUrl.hostname,
  redirected: target.origin !== finalUrl.origin,
  status: upstream.status,
  contentType: upstream.headers.get('content-type'),
  contentLength: upstream.headers.get('content-length'),
};

console.log('[STREAM DIAGNOSTIC]', diagnostic);
    const contentDisposition = upstream.headers.get('content-disposition') || ''
    const looksLikeManifestUrl = /\.m3u8(?:$|\?)/i.test(target.pathname + target.search) || /\.m3u8(?:$|\?)/i.test(finalUrl.pathname + finalUrl.search)
    const looksLikeText = /text\//i.test(contentType) || /mpegurl/i.test(contentType)
    // Segmentos de vídeo nunca são manifesto, mesmo que o servidor mande um content-type errado (ex.: text/...).
    const looksLikeSegment = /\.(?:ts|m2ts|m4s|mp4|m4v|aac|mp3|vtt|webm|mkv)(?:$|\?)/i.test(finalUrl.pathname)
    const isManifest = looksLikeManifestUrl || (!looksLikeSegment && (looksLikeText || /\.m3u8/i.test(contentDisposition)))

    if (isManifest) {
      const length = Number(contentLength || 0)
      if (length > MAX_MANIFEST_BYTES) return new Response('Manifesto HLS excede o limite permitido.', { status: 413 })
      const content = await upstream.text()
      const manifestBytes = new TextEncoder().encode(content).byteLength
      if (manifestBytes > MAX_MANIFEST_BYTES) return new Response('Manifesto HLS excede o limite permitido.', { status: 413 })
      const manifestLike = /^\s*#EXTM3U(?:\s|$)/i.test(content)
      if (!manifestLike) stickyManifests.delete(target.toString())
      else if (!stickyUrl && finalUrl.toString() !== target.toString()) {
        if (stickyManifests.size >= MAX_STICKY_MANIFESTS) stickyManifests.delete(stickyManifests.keys().next().value as string)
        stickyManifests.set(target.toString(), finalUrl.toString())
      }
      const mediaSequence = content.match(/#EXT-X-MEDIA-SEQUENCE:\s*(\d+)/i)?.[1]
      if (!manifestLike && looksLikeManifestUrl) return new Response('A origem respondeu algo que não é um manifesto HLS válido.', { status: 502, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' } })
      const rewritten = manifestLike ? rewriteManifest(content, req.url, finalUrl) : content
      return new Response(rewritten, { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate', Pragma: 'no-cache', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'X-StreamHub-Upstream', 'X-StreamHub-Upstream': `${finalUrl.host}${mediaSequence ? ` seq=${mediaSequence}` : ''}` } })
    }

    const headers = responseHeaders(upstream.headers)
    if (!headers.has('content-type')) headers.set('Content-Type', /\.ts(?:$|\?)/i.test(finalUrl.pathname + finalUrl.search) ? 'video/mp2t' : 'application/octet-stream')
    return new Response(upstream.body, { status: upstream.status, headers })
  } catch (error) {
    const aborted = error instanceof DOMException && error.name === 'AbortError'
    return new Response(aborted ? 'Tempo limite ao acessar o stream.' : 'Não foi possível acessar o stream de origem.', { status: 502, headers: { 'Access-Control-Allow-Origin': '*' } })
  } finally {
    clearTimeout(timeout)
  }
}

export default async function handler(req: any, res: any) {
  await handleNodeRequest(req, res, handleStream)
}
