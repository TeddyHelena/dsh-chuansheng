// dsh-stepvoice：半实时语音。STT（阶跃）→ DSH 会话（我本人）→ TTS（阶跃）→ 浏览器播放。

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { DEFAULT_VOICE, listVoices, readSettings, resolveApiKey, speakable, synthesize, transcribe, voiceError, writeSettings } from './lib/stepfun.js'

export const name = 'dsh-stepvoice'
export const inject = ['webServer']

const ROUTE_UTTER = '/api/dsh-stepvoice/utter'
const ROUTE_HEALTH = '/api/dsh-stepvoice/health'
const ROUTE_SETTINGS = '/api/dsh-stepvoice/settings'
const ROUTE_PREVIEW = '/api/dsh-stepvoice/preview'
const ROUTE_SAY = '/api/dsh-stepvoice/say'
const ROUTE_PROMPT = '/api/dsh-stepvoice/prompt'
const ROUTE_FAST = '/api/dsh-stepvoice/fast'
const ROUTE_STREAM = '/api/dsh-stepvoice/utter-stream'
const ROUTE_CLIENT_LOG = '/api/dsh-stepvoice/client-log'

function textFromEvent(event) {
  const data = event?.data
  if (!data) return ''
  const content = data.content ?? data.message?.content
  if (Array.isArray(content)) {
    const parts = []
    for (const part of content) {
      if (!part) continue
      if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
    }
    if (parts.length) return parts.join('')
  }
  return ''
}

function lastAssistantText(records) {
  let best = ''
  for (const record of records ?? []) {
    const event = record?.event ?? record
    const type = String(event?.type ?? '')
    const role = event?.data?.role ?? event?.data?.message?.role
    const isAssistant = role === 'assistant' || (type.includes('assistant') && type.includes('message'))
    if (!isAssistant) continue
    const text = textFromEvent(event)
    if (text.trim()) best = text
  }
  return best.trim()
}

const LOG_FILE = path.join(homedir(), '.dsh', 'logs', 'stepvoice.log')

async function log(line) {
  try {
    await mkdir(path.dirname(LOG_FILE), { recursive: true })
    await appendFile(LOG_FILE, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
  } catch {
    // 日志失败不影响主流程
  }
}

function splitForTts(text, limit) {
  const parts = []
  const chars = Array.from(text)
  for (let offset = 0; offset < chars.length; offset += limit) {
    const part = chars.slice(offset, offset + limit).join('')
    if (part.trim()) parts.push(part)
  }
  return parts
}

function localRequest(req) {
  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1']
  if (!loopback.includes(req.socket.remoteAddress)) return false
  const source = req.headers.origin || req.headers.referer
  try {
    const host = new URL(`http://${req.headers.host}`)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host.hostname)) return false
    // 桌面壳里的同源 POST 可能不带 Origin；同源 POST 浏览器一定会带 Origin，
    // 所以「缺 Origin + 回环 socket + 回环 Host」视为本机同源，不再拒绝。
    if (!source) return true
    const origin = new URL(source)
    return ['http:', 'https:'].includes(origin.protocol) && origin.host === host.host
  } catch {
    return false
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readJson(req, limit = 24 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('payload too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, payload, status = 200) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(body)
}

export function apply(ctx) {
  const sessions = () => ctx.get('sessionController')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/dsh-stepvoice/debug',
    handler: async (req, res) => {
      try {
        const body = await readJson(req, 1024 * 1024)
        const dir = path.join(homedir(), '.dsh', 'logs')
        await mkdir(dir, { recursive: true })
        await appendFile(path.join(dir, 'stepvoice-mount.log'), JSON.stringify({ at: new Date().toISOString(), ...body }) + '\n')
      } catch {}
      sendJson(res, { ok: true })
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/dsh-stepvoice/mic-worklet.js',
    resource: async () => new Response(await readFile(new URL('./lib/mic-worklet.js', import.meta.url)), {
      headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
    }),
  }))

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_HEALTH,
      resource: async (_request, peer) => {
        if (peer && peer.principal?.kind !== 'owner') return new Response('forbidden', { status: 403 })
        let configured = false
        let error
        try {
          await resolveApiKey()
          configured = true
        } catch (err) {
          error = err.message
        }
        return Response.json({ ok: true, configured, error })
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_UTTER,
      handler: async (req, res) => {
        if (!localRequest(req)) return sendJson(res, { error: '仅允许本机同源请求' }, 403)
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('method not allowed')
          return
        }
        const origin = req.headers.origin
        if (origin) {
          try {
            if (new URL(origin).host !== req.headers.host) {
              res.statusCode = 403
              res.end('forbidden')
              return
            }
          } catch {
            res.statusCode = 403
            res.end('forbidden')
            return
          }
        }

        let body
        try {
          body = await readJson(req)
        } catch {
          sendJson(res, { ok: false, error: 'bad json' }, 400)
          return
        }

        let sessionId = body?.sessionId
        const audioBase64 = body?.audio
        if (!sessionId || !audioBase64) {
          sendJson(res, { ok: false, error: 'sessionId 和 audio 都必填' }, 400)
          return
        }

        const controller = sessions()
        if (!controller) {
          sendJson(res, { ok: false, error: 'sessionController 不可用' }, 503)
          return
        }
        if (sessionId === 'new') {
          try {
            const created = await controller.create({ cwd: process.cwd() })
            sessionId = created.sessionId
          } catch (error) {
            sendJson(res, { ok: false, stage: 'session', error: error.message })
            return
          }
        }

        const signal = AbortSignal.timeout(300_000)
        await log(`utter session=${sessionId} audioBytes~${Math.round(String(audioBase64 ?? '').length * 0.75)}`)
        let heard = ''
        try {
          const audio = Buffer.from(String(audioBase64), 'base64')
          if (audio.length < 1200) {
            sendJson(res, { ok: false, error: 'too short' }, 400)
            return
          }
          heard = await transcribe({ audio, signal })
          await log(`asr status=ok chars=${heard.length}`)
          if (!heard) {
            sendJson(res, { ok: false, error: '没听清' })
            return
          }
        } catch (error) {
          sendJson(res, { ok: false, stage: 'asr', error: error.message })
          return
        }

        let reply = ''
        let debug = {}
        try {
          const resolved = await controller.resolveAgent(sessionId)
          if (resolved?.error) {
            sendJson(res, { ok: false, stage: 'agent', heard, error: '会话没法唤醒：' + JSON.stringify(resolved.error) })
            return
          }
          const before = await controller.state({ sessionId }, signal)
          await controller.prompt({
            requestId: randomUUID(),
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: heard }],
          }, signal)

          const beforeCursor = before?.cursor ?? 0
          const deadline = Date.now() + 150_000
          let polls = 0
          while (Date.now() < deadline) {
            await sleep(700)
            polls += 1
            const page = await controller.events({ address: { kind: 'session', sessionId }, maxMessages: 60 }, signal)
            const records = page?.records ?? []
            const fresh = records.filter((record) => (record?.event?.seq ?? 0) > beforeCursor)
            const endEvent = fresh.find((record) => record?.event?.type === 'turn/end')
            if (endEvent) {
              const reason = endEvent?.event?.data?.reason?.kind
              if (reason === 'blocked') {
                sendJson(res, { ok: false, stage: 'agent', heard, error: '这一轮被拦下了（' + JSON.stringify(endEvent?.event?.data?.reason) + '）', debug: { beforeCursor, polls } })
                return
              }
            }
            reply = lastAssistantText(fresh)
          if (reply) await log(`reply session=${sessionId} chars=${reply.length}`)
            debug = { beforeCursor, polls, fresh: fresh.length, types: fresh.slice(-6).map((r) => r?.event?.type) }
            if (reply) break
          }
          if (!reply) {
            sendJson(res, { ok: false, stage: 'agent', heard, error: '没等到回复（可能还在跑工具）', debug })
            return
          }
        } catch (error) {
          sendJson(res, { ok: false, stage: 'agent', heard, error: error.message, debug })
          return
        }

        let currentVoice = DEFAULT_VOICE
        try {
          currentVoice = (await readSettings()).voice
        } catch {
          // 用默认音色
        }
        const spoken = speakable(reply)
        let audioBytes = null
        if (!spoken) {
          await log(`tts session=${sessionId} skipped: empty speakable`)
        } else {
          try {
            const chunks = splitForTts(spoken, 900).slice(0, 6)
            const parts = []
            for (const chunk of chunks) {
              const part = await synthesize({ input: chunk, voice: currentVoice, signal })
              parts.push(part.bytes)
            }
            audioBytes = Buffer.concat(parts)
          } catch (error) {
            await log(`tts session=${sessionId} failed code=${error.code || 'UNKNOWN'}`)
            sendJson(res, { ok: true, heard, reply, audio: null, mime: null, note: 'TTS 失败：' + error.message })
            return
          }
        }

        sendJson(res, {
          ok: true,
          heard,
          reply,
          audio: audioBytes ? audioBytes.toString('base64') : null,
          mime: audioBytes ? 'audio/mpeg' : null,
        })
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_SETTINGS,
      handler: async (req, res) => {
        if (!localRequest(req)) return sendJson(res, { error: '仅允许本机同源请求' }, 403)
        if (req.method === 'GET') {
          const settings = await readSettings()
          let voices = []
          let error
          try {
            voices = await listVoices()
          } catch (err) {
            error = err.message
          }
          sendJson(res, { ok: true, voice: settings.voice, voices, error })
          return
        }
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('method not allowed')
          return
        }
        try {
          const body = await readJson(req)
          const voice = typeof body?.voice === 'string' ? body.voice.trim() : ''
          if (!voice) {
            sendJson(res, { ok: false, error: 'voice 必填' }, 400)
            return
          }
          const voices = await listVoices().catch(() => [])
          if (voices.length && !voices.some((item) => item.id === voice)) {
            sendJson(res, { ok: false, error: '未知音色：' + voice }, 400)
            return
          }
          const saved = await writeSettings({ voice })
          await log(`settings voice=${saved.voice}`)
          sendJson(res, { ok: true, voice: saved.voice })
        } catch (error) {
          sendJson(res, { ok: false, error: error.message }, 400)
        }
      },
    }),
  )

  const activeSubmissions = new Set()
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_STREAM,
      handler: async (req, res) => {
        if (!localRequest(req)) return sendJson(res, { error: '仅允许本机同源请求' }, 403)
        if (req.method !== 'POST') return sendJson(res, { error: '需要 POST 请求' }, 405)
        let body
        try {
          body = await readJson(req, 2_000_000)
        } catch {
          return sendJson(res, { error: '语音请求格式不正确' }, 400)
        }
        const sessionId = body?.sessionId
        const typed = typeof body?.text === 'string' ? body.text.trim() : ''
        const audio = typeof body?.audio === 'string' ? body.audio : ''
        if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 250
          || Boolean(typed) === Boolean(audio) || typed.length > 8000) {
          return sendJson(res, { error: '需要当前会话和一段录音或文字' }, 400)
        }
        const controller = sessions()
        if (!controller) return sendJson(res, { error: 'DSH 会话服务尚未就绪' }, 503)

        const id = randomUUID()
        const started = Date.now()
        const disconnected = new AbortController()
        const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(240_000)])
        res.once('close', () => disconnected.abort())
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' })
        res.flushHeaders()
        const emit = payload => {
          if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(payload) + '\n')
        }

        let observer
        let ownsSubmission = false
        let tts = Promise.resolve()
        let code = 'OK'
        try {
          const heard = typed || await transcribe({ audio: Buffer.from(audio, 'base64'), signal })
          if (!heard) throw voiceError('NO_SPEECH', '没听清，请再说一次。')
          if (activeSubmissions.has(sessionId)) throw voiceError('SESSION_BUSY', '当前会话仍在处理上一条消息。')
          activeSubmissions.add(sessionId)
          ownsSubmission = true
          observer = controller.follow({
            address: { kind: 'session', sessionId }, assistantStream: true, activate: true, maxMessages: 1,
          }, signal)[Symbol.asyncIterator]()
          // Start the follower before submitting to catch even immediate responses.
          const opening = await observer.next()
          if (opening.done || opening.value.type !== 'snapshot') throw voiceError('FOLLOW_FAILED', '无法读取当前会话。')
          await controller.prompt({
            requestId: id, sessionId, mode: 'queue', content: [{ type: 'text', text: heard }],
          }, signal)
          emit({ type: 'heard', text: heard })

          const { voice } = await readSettings()
          let buffer = ''
          let matched = false
          let spoken = false
          let sawStreamText = false
          let turnEnd = false
          let ttsNotice = false
          function enqueue(text) {
            const caption = text.trim()
            if (!caption) return
            emit({ type: 'text', text: caption })
            // Send each segment separately; there is no growing concatenated audio response.
            const chunks = splitForTts(speakable(caption), 900)
            for (const input of chunks) {
              tts = tts.then(async () => {
                if (signal.aborted) return
                try {
                  const part = await synthesize({ input, voice, signal })
                  spoken = true
                  emit({ type: 'audio', data: part.bytes.toString('base64'), mime: part.mime })
                } catch (error) {
                  code = error.code || 'TTS_FAILED'
                  if (!ttsNotice && !signal.aborted) {
                    emit({ type: 'note', text: error.code ? error.message : '朗读暂时失败，请检查网络。' })
                    ttsNotice = true
                  }
                }
              })
            }
          }
          function flush(final = false) {
            const pattern = /[。！？!?；;\n]+[”’」』）】]*/gu
            let match
            let from = 0
            while ((match = pattern.exec(buffer))) {
              enqueue(buffer.slice(from, pattern.lastIndex))
              from = pattern.lastIndex
            }
            buffer = buffer.slice(from)
            if (final) {
              enqueue(buffer)
              buffer = ''
            } else if (Array.from(buffer).length >= 900) {
              const chunks = splitForTts(buffer, 900)
              buffer = chunks.pop() || ''
              for (const chunk of chunks) enqueue(chunk)
            }
          }

          for (let frame = await observer.next(); !frame.done; frame = await observer.next()) {
            const value = frame.value
            const event = value.type === 'event' ? value.event : null
            if (event?.type === 'user/message' && event.data?.source?.rpcId === id) matched = true
            if (!matched) continue
            if (value.type === 'assistant-stream') {
              const stream = value.frame
              if (stream.type === 'chunk' && stream.chunk?.type === 'text-delta' && typeof stream.chunk.text === 'string') {
                sawStreamText = true
                buffer += stream.chunk.text
                flush()
              } else if (stream.type === 'end') flush(true)
            } else if (event?.type === 'assistant/message' && !sawStreamText) {
              enqueue(textFromEvent(event))
            } else if (event?.type === 'turn/end') {
              flush(true)
              turnEnd = true
              activeSubmissions.delete(sessionId)
              ownsSubmission = false
              emit({ type: 'turn-end' })
              break
            }
          }
          if (!turnEnd) throw voiceError('TURN_INCOMPLETE', '没收到当前回合的结束信号，请查看原会话。')
          await tts
          signal.throwIfAborted()
          if (!spoken && !ttsNotice) emit({ type: 'note', text: '这轮没有可朗读的回答。' })
          emit({ type: 'done' })
        } catch (error) {
          code = disconnected.signal.aborted ? 'CLIENT_CLOSED' : signal.aborted ? 'TIMEOUT' : error.code || 'VOICE_FAILED'
          if (!disconnected.signal.aborted) {
            const message = code === 'TIMEOUT' ? '语音模式等待超时，请查看当前会话后重试。'
              : error.isVoiceError ? error.message : '语音请求失败，请检查 DSH 会话和网络。'
            emit({ type: code === 'SESSION_BUSY' ? 'busy' : 'error', error: message, code })
          }
        } finally {
          if (ownsSubmission) activeSubmissions.delete(sessionId)
          disconnected.abort()
          if (observer) await observer.return().catch(() => {})
          if (!res.destroyed && !res.writableEnded) res.end()
          await log(`voice id=${id} ms=${Date.now() - started} code=${code}`)
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_CLIENT_LOG,
      handler: async (req, res) => {
        if (!localRequest(req)) return sendJson(res, { error: '仅允许本机同源请求' }, 403)
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('method not allowed')
          return
        }
        try {
          const body = await readJson(req)
          await log('client status=received')
        } catch {
          // 忽略
        }
        res.end('ok')
      },
    }),
  )

  const previousSelections = new Map()

  function pickFastestEffort(model) {
    const efforts = model?.reasoning?.efforts ?? []
    if (!efforts.length) return undefined
    for (const preferred of ['off', 'none', 'low', 'minimal']) {
      const hit = efforts.find((effort) => String(effort.id).toLowerCase() === preferred)
      if (hit) return hit.id
    }
    return efforts[0].id
  }

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_FAST,
      handler: async (req, res) => {
        if (!localRequest(req)) return sendJson(res, { error: '仅允许本机同源请求' }, 403)
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('method not allowed')
          return
        }
        let body
        try {
          body = await readJson(req)
        } catch {
          sendJson(res, { ok: false, error: 'bad json' }, 400)
          return
        }
        const sessionId = body?.sessionId
        const enabled = body?.enabled === true
        const controller = sessions()
        if (!sessionId || !controller) {
          sendJson(res, { ok: false, error: 'sessionId 或 sessionController 缺失' }, 400)
          return
        }
        try {
          const catalog = await controller.modelCatalog()
          if (!enabled) {
            const previous = previousSelections.get(sessionId)
            if (!previous) {
              sendJson(res, { ok: true, restored: false })
              return
            }
            previousSelections.delete(sessionId)
            await controller.selectModel({ sessionId, ...previous })
            await log(`fast off session=${sessionId} restored ${previous.provider}/${previous.model}/${previous.reasoningEffort ?? 'default'}`)
            sendJson(res, { ok: true, restored: true })
            return
          }

          const agentDefaultModel = ctx.get('agentDefaultModel')
          const current = agentDefaultModel?.currentSelection?.() ?? catalog?.default
          if (!current?.provider || !current?.model) {
            sendJson(res, { ok: false, error: '拿不到当前模型选择' })
            return
          }
          previousSelections.set(sessionId, {
            provider: current.provider,
            model: current.model,
            ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
          })
          const group = (catalog?.groups ?? []).find((item) => item.id === current.provider)
          const model = (group?.models ?? []).find((item) => item.id === current.model)
          const effort = pickFastestEffort(model)
          const next = { sessionId, provider: current.provider, model: current.model }
          if (effort) next.reasoningEffort = effort
          await controller.selectModel(next)
          await log(`fast on session=${sessionId} ${current.provider}/${current.model} effort=${effort ?? 'default'}`)
          sendJson(res, { ok: true, effort: effort ?? null })
        } catch (error) {
          await log(`fast error code=${error.code || 'UNKNOWN'}`)
          sendJson(res, { ok: false, error: error.message })
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_PROMPT,
      handler: async (req, res) => {
        if (!localRequest(req)) return sendJson(res, { error: '仅允许本机同源请求' }, 403)
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('method not allowed')
          return
        }
        let body
        try {
          body = await readJson(req)
        } catch {
          sendJson(res, { ok: false, error: 'bad json' }, 400)
          return
        }
        const sessionId = body?.sessionId
        const text = typeof body?.text === 'string' ? body.text.trim() : ''
        if (!sessionId || !text) {
          sendJson(res, { ok: false, error: 'sessionId 和 text 都必填' }, 400)
          return
        }
        const controller = sessions()
        if (!controller) {
          sendJson(res, { ok: false, error: 'sessionController 不可用' }, 503)
          return
        }
        const signal = AbortSignal.timeout(120_000)
        try {
          const resolved = await controller.resolveAgent(sessionId)
          if (resolved?.error) {
            sendJson(res, { ok: false, error: '会话没法唤醒：' + JSON.stringify(resolved.error) })
            return
          }
          await controller.prompt({
            requestId: randomUUID(),
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
          }, signal)
          await log(`prompt session=${sessionId} chars=${text.length}`)
          sendJson(res, { ok: true })
        } catch (error) {
          sendJson(res, { ok: false, error: error.message })
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_SAY,
      handler: async (req, res) => {
        if (!localRequest(req)) return sendJson(res, { error: '仅允许本机同源请求' }, 403)
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('method not allowed')
          return
        }
        let body
        try {
          body = await readJson(req)
        } catch {
          sendJson(res, { ok: false, error: 'bad json' }, 400)
          return
        }
        const sessionId = body?.sessionId
        const text = typeof body?.text === 'string' ? body.text.trim() : ''
        if (!sessionId || !text) {
          sendJson(res, { ok: false, error: 'sessionId 和 text 都必填' }, 400)
          return
        }
        const controller = sessions()
        if (!controller) {
          sendJson(res, { ok: false, error: 'sessionController 不可用' }, 503)
          return
        }
        const signal = AbortSignal.timeout(300_000)
        let reply = ''
        try {
          await log(`say status=started chars=${text.length}`)
          const resolved = await controller.resolveAgent(sessionId)
          if (resolved?.error) {
            sendJson(res, { ok: false, stage: 'agent', error: '会话没法唤醒：' + JSON.stringify(resolved.error) })
            return
          }
          const before = await controller.state({ sessionId }, signal)
          await controller.prompt({
            requestId: randomUUID(),
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
          }, signal)
          const beforeCursor = before?.cursor ?? 0
          const deadline = Date.now() + 150_000
          while (Date.now() < deadline) {
            await sleep(700)
            const page = await controller.events({ address: { kind: 'session', sessionId }, maxMessages: 60 }, signal)
            const records = page?.records ?? []
            const fresh = records.filter((record) => (record?.event?.seq ?? 0) > beforeCursor)
            const endEvent = fresh.find((record) => record?.event?.type === 'turn/end')
            if (endEvent && endEvent?.event?.data?.reason?.kind === 'blocked') {
              sendJson(res, { ok: false, stage: 'agent', error: '这一轮被拦下了', debug: endEvent?.event?.data?.reason })
              return
            }
            reply = lastAssistantText(fresh)
            if (reply) break
          }
          if (!reply) {
            sendJson(res, { ok: false, stage: 'agent', error: '没等到回复' })
            return
          }
        } catch (error) {
          sendJson(res, { ok: false, stage: 'agent', error: error.message })
          return
        }

        let voice = DEFAULT_VOICE
        try {
          voice = (await readSettings()).voice
        } catch {
          // 用默认音色
        }
        const spoken = speakable(reply)
        if (!spoken) {
          sendJson(res, { ok: true, reply, audio: null, mime: null, note: '无可朗读文本' })
          return
        }
        try {
          const chunks = splitForTts(spoken, 900).slice(0, 6)
          const parts = []
          for (const chunk of chunks) parts.push((await synthesize({ input: chunk, voice, signal })).bytes)
          const audio = Buffer.concat(parts)
          sendJson(res, { ok: true, reply, audio: audio.toString('base64'), mime: 'audio/mpeg' })
        } catch (error) {
          await log(`say tts failed code=${error.code || 'UNKNOWN'}`)
          sendJson(res, { ok: true, reply, audio: null, mime: null, note: 'TTS 失败：' + error.message })
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_PREVIEW,
      handler: async (req, res) => {
        if (!localRequest(req)) return sendJson(res, { error: '仅允许本机同源请求' }, 403)
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('method not allowed')
          return
        }
        try {
          const body = await readJson(req)
          const voice = typeof body?.voice === 'string' && body.voice.trim() ? body.voice.trim() : DEFAULT_VOICE
          const sample = typeof body?.text === 'string' && body.text.trim() ? body.text.trim().slice(0, 200) : '哥，这是新换的音色，你听听顺不顺。'
          const audio = await synthesize({ input: sample, voice, signal: AbortSignal.timeout(60_000) })
          sendJson(res, { ok: true, audio: audio.bytes.toString('base64'), mime: audio.mime })
        } catch (error) {
          sendJson(res, { ok: false, error: error.message }, 200)
        }
      },
    }),
  )
}
