// StepFun（阶跃星辰）语音 API 客户端：ASR 转写 + TTS 合成。
// Key 解析顺序：进程环境变量 STEPFUN_API_KEY → ~/.dsh/secrets/stepfun.json 的 apiKey。

import { open, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

const API_BASE = 'https://api.stepfun.com/v1'
const SECRET_FILE = path.join(homedir(), '.dsh', 'secrets', 'stepfun.json')
const SETTINGS_FILE = path.join(homedir(), '.dsh', 'stepvoice-settings.json')
export const DEFAULT_VOICE = 'wenroushunv'
const KEY_FILE = path.join(homedir(), '.dsh', 'secrets', 'stepfun.key')

export function voiceError(code, message) {
  return Object.assign(new Error(message), { code, isVoiceError: true })
}

async function readSecret(file, json = false) {
  let handle
  try {
    handle = await open(file, 'r')
    if (((await handle.stat()).mode & 0o077) !== 0) {
      throw voiceError('KEY_PERMISSIONS', '阶跃星辰密钥文件权限需设为 600。')
    }
    const raw = await handle.readFile('utf8')
    return json ? JSON.parse(raw)?.apiKey?.trim() : raw.trim().split(/\s+/)[0]
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  } finally {
    await handle?.close()
  }
}

export async function resolveApiKey() {
  const key = process.env.STEPFUN_API_KEY?.trim() || await readSecret(KEY_FILE) || await readSecret(SECRET_FILE, true)
  if (key) return key
  throw voiceError('KEY_MISSING', '尚未配置阶跃星辰 API 密钥。')
}

function stepError(status, action) {
  if (status === 401 || status === 403) return voiceError('KEY_INVALID', '阶跃星辰密钥无效或未获语音接口权限。')
  if (status === 429) return voiceError('RATE_LIMIT', '阶跃星辰语音服务限流，请稍后重试。')
  return voiceError(`STEP_HTTP_${status}`, `阶跃星辰${action}失败（HTTP ${status}）。`)
}

async function stepFetch(endpoint, options, timeoutMs) {
  const upstream = AbortSignal.timeout(timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, upstream]) : upstream
  try {
    const response = await fetch(`${API_BASE}${endpoint}`, { ...options, signal })
    return response
  } catch (error) {
    if (options.signal?.aborted) throw error
    if (upstream.aborted) throw voiceError('STEP_TIMEOUT', '阶跃星辰语音请求超时，请重试。')
    throw voiceError('STEP_NETWORK', '无法连接阶跃星辰，请检查网络。')
  }
}

export async function transcribe({ audio, filename = 'speech.wav', model = 'stepaudio-2.5-asr', signal } = {}) {
  const apiKey = await resolveApiKey()
  const form = new FormData()
  form.append('model', model)
  form.append('response_format', 'json')
  form.append('file', new Blob([audio], { type: 'audio/wav' }), filename)
  const response = await stepFetch('/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal,
  }, 20_000)
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    if (/no speech/i.test(String(detail))) throw voiceError('NO_SPEECH', '没听到清晰人声，请再说一次。')
    throw stepError(response.status, '转写')
  }
  const json = await response.json().catch(() => null)
  const text = json?.text ?? json?.result?.text ?? ''
  return String(text).trim()
}

export async function synthesize({
  input,
  model = 'stepaudio-3-tts',
  voice = DEFAULT_VOICE,
  format = 'mp3',
  sampleRate = 24000,
  signal,
} = {}) {
  const apiKey = await resolveApiKey()
  const response = await stepFetch('/audio/speech', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      input,
      voice,
      response_format: format,
      sample_rate: sampleRate,
      stream_format: 'audio',
    }),
    signal,
  }, 35_000)
  if (!response.ok) throw stepError(response.status, '朗读')
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length === 0) throw new Error('StepFun TTS 返回空音频')
  return { bytes, mime: format === 'mp3' ? 'audio/mpeg' : 'audio/wav' }
}

/** 把 agent 回复转成适合朗读的纯文本：去掉代码块、表格、链接样式和 markdown 记号。 */
export function speakable(text) {
  return String(text)
    .replace(/```[\s\S]*?```/g, '（代码略）')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\|.*\|\s*$/gm, '')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\*\*|__/g, '')
    .replace(/[*_>#~]/g, '')
    .replace(/\n{2,}/g, '\n')
    .trim()
}

export async function readSettings() {
  try {
    const raw = JSON.parse(await readFile(SETTINGS_FILE, 'utf8'))
    return { voice: typeof raw?.voice === 'string' && raw.voice.trim() ? raw.voice.trim() : DEFAULT_VOICE }
  } catch {
    return { voice: DEFAULT_VOICE }
  }
}

export async function writeSettings(patch) {
  const current = await readSettings()
  const next = { ...current, ...patch }
  await writeFile(SETTINGS_FILE, JSON.stringify(next, null, 2), { mode: 0o600 })
  return next
}

let voicesCache = { at: 0, model: '', list: [] }

/** 系统音色列表（按模型），缓存 10 分钟。 */
export async function listVoices(model = 'stepaudio-3-tts') {
  if (voicesCache.model === model && Date.now() - voicesCache.at < 10 * 60_000) return voicesCache.list
  const apiKey = await resolveApiKey()
  const response = await stepFetch(`/audio/system_voices?model=${encodeURIComponent(model)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  }, 15_000)
  if (!response.ok) throw stepError(response.status, '读取音色列表')
  const json = await response.json()
  const details = json['voices-details'] ?? json.voices_details ?? {}
  const list = (json.voices ?? []).map((id) => {
    const info = details[id] ?? {}
    const name = info['voice-name'] || info.voice_name || id
    const description = info['voice-description'] || info.voice_description || ''
    return { id, name, description }
  })
  voicesCache = { at: Date.now(), model, list }
  return list
}
