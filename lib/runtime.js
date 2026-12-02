// The file is bundled into the DSH client by build-client.mjs.
const OPENING_CUE_TONE_SECONDS = 0.46
const OPENING_CUE_SILENCE_SECONDS = 0.18

function createOpeningCue(context) {
  const rate = context.sampleRate
  const toneFrames = Math.round(OPENING_CUE_TONE_SECONDS * rate)
  const silentFrames = Math.round(OPENING_CUE_SILENCE_SECONDS * rate)
  const buffer = context.createBuffer(1, toneFrames + silentFrames, rate)
  const samples = buffer.getChannelData(0)
  let phase = 0
  const ease = value => {
    const t = Math.max(0, Math.min(1, value))
    return t * t * (3 - 2 * t)
  }

  // Leave the output connected through a short, silent end of the buffer.
  for (let frame = 0; frame < toneFrames; frame += 1) {
    const time = frame / rate
    const rise = ease(time / 0.24)
    const tail = Math.max(0, Math.min(1, (time - 0.18) / (OPENING_CUE_TONE_SECONDS - 0.18)))
    const release = Math.pow(0.5 + 0.5 * Math.cos(Math.PI * tail), 1.6)
    const envelope = 0.19 * ease(time / 0.065) * release
    phase += 2 * Math.PI * (151 + 136 * rise) / rate
    const body = Math.sin(phase)
    const overtone = (0.18 + 0.07 * rise) * Math.sin(2 * phase)
    const shimmer = 0.06 * rise * Math.sin(3 * phase)
    samples[frame] = envelope * (body + overtone + shimmer)
  }
  return buffer
}

function createVoiceRuntime({ setState, snapshot, encodeWav, downsampleTo16k, toBase64 }) {
  const endpoint = '/api/dsh-stepvoice/utter-stream'
  const levels = { mic: 0, speaker: 0 }
  const sampleRate = 16000
  let session
  let mic
  let capture
  let turn
  let nextInput
  let playback
  let muted = false
  let micPaused = false
  let audioSeq = 0
  let queue = []
  let arming = false
  let preroll = []
  let loudFrames = 0

  function publish(patch = {}) {
    const status = capture ? 'recording' : playback?.node ? 'speaking' : turn?.generating ? 'thinking' : 'idle'
    setState({ status, muted, micPaused, sessionId: session?.id ?? null, ...patch })
  }

  function appendCaption(role, text) {
    const captions = [...snapshot().captions, { role, text }].slice(-2)
    publish({ captions })
  }

  function stopPlayback() {
    audioSeq += 1
    queue = []
    if (playback?.node) {
      try { playback.node.stop() } catch {}
      playback.node.disconnect()
      playback.analyser.disconnect()
    }
    playback = null
    levels.speaker = 0
  }

  function releaseMic(current) {
    if (!current) return
    current.stream?.getTracks().forEach(track => track.stop())
    current.source?.disconnect()
    current.processor?.port.close()
    current.processor?.disconnect()
    if (current.context.state !== 'closed') void current.context.close().catch(() => {})
  }

  function close() {
    if (!session) return
    const { output } = session
    session = null
    if (output?.state !== 'closed') void output?.close().catch(() => {})
    capture = null
    nextInput = null
    turn?.controller.abort()
    turn = null
    stopPlayback()
    const current = mic
    mic = null
    releaseMic(current)
    preroll = []
    loudFrames = 0
    levels.mic = 0
    arming = false
    publish({ open: false, expanded: false, hint: '', captions: [] })
  }

  function startCapture(lead = []) {
    if (!mic?.processor || capture || micPaused) return
    capture = { frames: lead, peak: 0, lastSpeech: 0, started: performance.now() }
    publish({ hint: '' })
  }

  function finish() {
    if (!capture || !mic) return
    const result = capture
    capture = null
    if (result.peak < 0.012) {
      arming = false
      publish({ hint: '没收到声音。点麦克风再试一次。' })
      return
    }
    const merged = new Float32Array(result.frames.reduce((length, frame) => length + frame.length, 0))
    let offset = 0
    for (const frame of result.frames) {
      merged.set(frame, offset)
      offset += frame.length
    }
    const wav = encodeWav(downsampleTo16k(merged, mic.context.sampleRate), sampleRate)
    submit({ audio: toBase64(wav) })
  }

  function interrupt() {
    if (turn) turn.readAloud = false
    stopPlayback()
    startCapture([...preroll])
    if (capture) {
      capture.lastSpeech = performance.now()
      capture.peak = levels.mic
    }
    publish()
  }

  function playOpeningCue(active) {
    const { output } = active
    if (!output) return
    void output.resume().then(() => {
      if (session !== active || capture?.lastSpeech) return
      const source = output.createBufferSource()
      source.buffer = createOpeningCue(output)
      source.connect(output.destination)
      source.onended = () => source.disconnect()

      // Exclude the cue and brief speaker decay from the beginning of ASR input.
      active.cueUntil = performance.now() + OPENING_CUE_TONE_SECONDS * 1000 + 35
      source.start()
    }).catch(() => {
      // Browser audio policy can suspend output; the cue is optional.
    })
  }

  function processMic(samples) {
    if (micPaused || performance.now() < (session?.cueUntil ?? 0)) return
    let sum = 0
    for (const sample of samples) sum += sample * sample
    const rms = Math.sqrt(sum / samples.length)
    const now = performance.now()
    levels.mic = rms
    const frame = new Float32Array(samples)
    preroll.push(frame)
    if (preroll.length > 6) preroll.shift()

    if (capture) {
      capture.frames.push(frame)
      capture.peak = Math.max(capture.peak, rms)
      if (rms >= (capture.lastSpeech ? 0.012 : 0.016)) capture.lastSpeech = now
      if (capture.lastSpeech && now - capture.lastSpeech >= 1500) finish()
      else if (now - capture.started >= (capture.lastSpeech ? 30000 : 8000)) finish()
      return
    }
    if (!playback?.node) return
    measureOutput()
    if (rms > Math.max(0.022, levels.speaker * 0.13)) {
      if (++loudFrames >= 3) interrupt()
    } else {
      loudFrames = 0
    }
  }

  async function grantMic() {
    if (mic) return
    const AudioContext = window.AudioContext || window.webkitAudioContext
    let current
    try {
      if (!AudioContext || !navigator.mediaDevices?.getUserMedia) throw new Error('浏览器无法访问麦克风')
      const context = new AudioContext()
      current = { context }
      mic = current
      const ready = context.resume()
      void ready.catch(() => {})
      current.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
      if (mic !== current) {
        releaseMic(current)
        return
      }
      await ready
      if (mic !== current) return
      await context.audioWorklet.addModule('/api/dsh-stepvoice/mic-worklet.js')
      if (mic !== current) return
      current.source = context.createMediaStreamSource(current.stream)
      current.processor = new AudioWorkletNode(context, 'dsh-stepvoice-mic')
      current.processor.port.onmessage = event => {
        if (mic === current) processMic(event.data)
      }
      current.source.connect(current.processor)
      current.processor.connect(context.destination)
      for (const track of current.stream.getAudioTracks()) {
        track.enabled = !micPaused
        track.addEventListener('ended', () => {
          if (mic !== current) return
          stopPlayback()
          mic = null
          capture = null
          releaseMic(current)
          publish({ hint: '麦克风已断开。可以重新启用。' })
        }, { once: true })
      }
      if (arming && !turn) startCapture()
    } catch (error) {
      if (current && mic !== current) return
      mic = null
      releaseMic(current)
      arming = false
      const hint = error?.name === 'NotAllowedError' ? '麦克风权限未获准。可以用下方输入框。' : '麦克风无法启动。请检查输入设备。'
      publish({ hint })
    }
  }

  function maybeListen() {
    if (session && !micPaused && arming && !capture && !turn && !playback && !queue.length) startCapture()
  }

  function measureOutput() {
    if (!playback?.analyser) return levels
    playback.analyser.getFloatTimeDomainData(playback.samples)
    let sum = 0
    for (const sample of playback.samples) sum += sample * sample
    levels.speaker = Math.sqrt(sum / playback.samples.length)
    return levels
  }

  async function playNext() {
    if (!session || playback || muted || !queue.length) return
    const context = mic?.context ?? session.output
    if (!context) {
      queue = []
      publish({ hint: '音频不可用。点击麦克风重新启用音频。' })
      return
    }
    const seq = ++audioSeq
    playback = { seq }
    const item = queue.shift()
    try {
      await context.resume()
      const bytes = Uint8Array.from(atob(item.data), code => code.charCodeAt(0))
      const buffer = await context.decodeAudioData(bytes.buffer)
      if (seq !== audioSeq) return
      const node = context.createBufferSource()
      const analyser = context.createAnalyser()
      analyser.fftSize = 512
      node.buffer = buffer
      node.connect(analyser)
      analyser.connect(context.destination)
      playback = { seq, node, analyser, samples: new Float32Array(analyser.fftSize) }
      node.onended = () => {
        node.disconnect()
        analyser.disconnect()
        if (seq !== audioSeq) return
        playback = null
        levels.speaker = 0
        publish()
        void playNext()
        maybeListen()
      }
      node.start()
      publish({ status: 'speaking' })
    } catch {
      if (seq !== audioSeq) return
      playback = null
      publish({ hint: '这段音频无法播放。' })
      void playNext()
      maybeListen()
    }
  }

  async function readStream(input, active) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...input, sessionId: session.id }),
      signal: active.controller.signal,
    })
    if (!response.ok || !response.body) throw new Error(`语音请求失败（HTTP ${response.status}）`)
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let tail = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done || turn !== active) break
        const lines = (tail + value).split('\n')
        tail = lines.pop()
        for (const line of lines) {
          if (!line.trim() || turn !== active) continue
          const event = JSON.parse(line)
          if (event.type === 'heard') {
            active.generating = true
            publish({ hint: '' })
            appendCaption('你', event.text)
          }
          else if (event.type === 'text') {
            if (active.readAloud || !capture) appendCaption('Helena', event.text)
          } else if (event.type === 'audio' && active.readAloud && !muted) {
            queue.push(event)
            void playNext()
          } else if (event.type === 'turn-end') {
            active.generationDone = true
            active.generating = false
            if (nextInput) replaceTurn()
            else publish()
          } else if (event.type === 'error' || event.type === 'busy') {
            throw new Error(event.error)
          } else if (event.type === 'note') {
            arming = false
            publish({ hint: event.text })
          } else if (event.type === 'done') active.completed = true
        }
      }
      if (turn === active && !active.completed) throw new Error('语音连接已断开，请重试。')
    } finally {
      void reader.cancel().catch(() => {})
    }
  }

  function replaceTurn() {
    const input = nextInput
    nextInput = null
    turn?.controller.abort()
    turn = null
    stopPlayback()
    submit(input)
  }

  function submit(input) {
    if (!session) return false
    if (turn && !turn.generationDone) {
      if (nextInput) return false
      nextInput = input
      publish()
      return true
    }
    turn?.controller.abort()
    capture = null
    stopPlayback()
    const active = { controller: new AbortController(), generating: Boolean(input.text), readAloud: true }
    turn = active
    publish({ hint: input.audio ? '正在转写…' : '' })
    void readStream(input, active).catch(error => {
      if (turn !== active) return
      arming = false
      publish({ hint: error instanceof TypeError ? '网络连接失败，请重试。' : error.message })
    }).finally(() => {
      if (turn !== active) return
      turn = null
      if (nextInput) replaceTurn()
      else {
        publish()
        maybeListen()
      }
    })
    return true
  }

  function togglePause() {
    if (!session) return
    micPaused = !micPaused
    for (const track of mic?.stream?.getAudioTracks() ?? []) track.enabled = !micPaused
    if (micPaused) {
      capture = null
      preroll = []
      loudFrames = 0
      levels.mic = 0
      arming = false
      publish({ hint: '麦克风已暂停。' })
    } else {
      arming = true
      publish({ hint: '' })
      if (!mic) void grantMic()
      else if (!turn && !playback) startCapture()
    }
  }

  function toggleMic() {
    if (micPaused) {
      togglePause()
    } else if (capture) {
      finish()
    } else if (!mic) {
      arming = true
      void grantMic()
    } else {
      arming = true
      if (playback || turn) interrupt()
      else startCapture()
    }
  }

  return {
    close,
    open(id) {
      if (!id || session?.id === id) return
      if (session) close()
      const AudioContext = window.AudioContext || window.webkitAudioContext
      // A separate output context keeps typed replies audible if mic permission is denied.
      let output
      try {
        if (AudioContext) output = new AudioContext()
      } catch {}
      const active = { id, output }
      session = active
      muted = false
      micPaused = false
      arming = true
      publish({ open: true, expanded: false, captions: [], hint: '正在启用麦克风…' })
      playOpeningCue(active)
      void grantMic()
    },
    closeFor(id) { if (session?.id === id) close() },
    toggleExpanded() { if (session) publish({ expanded: !snapshot().expanded }) },
    togglePause,
    toggleMic,
    toggleSpeaker() {
      muted = !muted
      if (muted) stopPlayback()
      publish()
      maybeListen()
    },
    submitText(text) { return submit({ text }) },
    levels: measureOutput,
  }
}
