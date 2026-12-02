window.__ModuleLoader__.load({
  id: '@local/dsh-stepvoice',
  factory(require) {
    const React = require('react')
    const h = React.createElement


    let snapshot = { open: false, expanded: false, sessionId: null, micPaused: false, status: 'idle', captions: [], hint: '', muted: false }
    const listeners = new Set()
    function setState(patch) {
      snapshot = { ...snapshot, ...patch }
      for (const listener of listeners) listener()
    }
    function subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    function useStore() {
      return React.useSyncExternalStore(subscribe, () => snapshot)
    }

    // ---------- 音频工具 ----------
    function downsampleTo16k(input, inputRate) {
      const TARGET_RATE = 16000
      if (inputRate === TARGET_RATE) return input
      const ratio = inputRate / TARGET_RATE
      const length = Math.floor(input.length / ratio)
      const output = new Float32Array(length)
      for (let i = 0; i < length; i += 1) {
        const start = Math.floor(i * ratio)
        const end = Math.min(Math.floor((i + 1) * ratio), input.length)
        let sum = 0
        for (let j = start; j < end; j += 1) sum += input[j]
        output[i] = end > start ? sum / (end - start) : 0
      }
      return output
    }

    function encodeWav(samples, sampleRate) {
      const buffer = new ArrayBuffer(44 + samples.length * 2)
      const view = new DataView(buffer)
      const write = (offset, text) => {
        for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
      }
      write(0, 'RIFF')
      view.setUint32(4, 36 + samples.length * 2, true)
      write(8, 'WAVE')
      write(12, 'fmt ')
      view.setUint32(16, 16, true)
      view.setUint16(20, 1, true)
      view.setUint16(22, 1, true)
      view.setUint32(24, sampleRate, true)
      view.setUint32(28, sampleRate * 2, true)
      view.setUint16(32, 2, true)
      view.setUint16(34, 16, true)
      write(36, 'data')
      view.setUint32(40, samples.length * 2, true)
      let offset = 44
      for (let i = 0; i < samples.length; i += 1) {
        const clamped = Math.max(-1, Math.min(1, samples[i]))
        view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
        offset += 2
      }
      return new Uint8Array(buffer)
    }

    function toBase64(bytes) {
      let binary = ''
      const chunk = 0x8000
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
      }
      return btoa(binary)
    }

    // @voice-runtime
    const runtime = createVoiceRuntime({ setState, snapshot: () => snapshot, downsampleTo16k, encodeWav, toBase64 })

    // @voice-orb

    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }
      static getDerivedStateFromError() {
        return { failed: true }
      }
      componentDidCatch(error) {
        try {
          console.error('[dsh-stepvoice] component failed:', error)
        } catch {}
      }
      render() {
        if (this.state.failed) return null
        return this.props.children
      }
    }

    function Safe(props) {
      return h(Boundary, null, h(props.Component, props))
    }

    // @voice-overlay

    function VoiceSettings() {
      const [voices, setVoices] = React.useState([])
      const [voice, setVoice] = React.useState('')
      const [filter, setFilter] = React.useState('')
      const [status, setStatus] = React.useState('')
      const [playing, setPlaying] = React.useState('')
      const audioRef = React.useRef(null)

      React.useEffect(() => {
        let alive = true
        fetch('/api/dsh-stepvoice/settings')
          .then((r) => r.json())
          .then((json) => {
            if (!alive) return
            setVoices(json?.voices ?? [])
            setVoice(json?.voice ?? '')
            if (json?.error) setStatus(json.error)
          })
          .catch((error) => alive && setStatus(error?.message ?? '读取失败'))
        return () => {
          alive = false
          if (audioRef.current) audioRef.current.pause()
        }
      }, [])

      const choose = async (id) => {
        setVoice(id)
        setStatus('保存中…')
        try {
          const response = await fetch('/api/dsh-stepvoice/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ voice: id }),
          })
          const json = await response.json()
          setStatus(json?.ok ? '已保存' : json?.error ?? '保存失败')
        } catch (error) {
          setStatus(error?.message ?? '保存失败')
        }
      }

      const preview = async (id) => {
        setPlaying(id)
        setStatus('合成试听…')
        try {
          const response = await fetch('/api/dsh-stepvoice/preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ voice: id }),
          })
          const json = await response.json()
          if (!json?.ok) {
            setStatus(json?.error ?? '试听失败')
            return
          }
          if (audioRef.current) audioRef.current.pause()
          const audio = new Audio(`data:${json.mime ?? 'audio/mpeg'};base64,${json.audio}`)
          audioRef.current = audio
          audio.onended = () => setPlaying('')
          await audio.play()
          setStatus('')
        } catch (error) {
          setStatus(error?.message ?? '试听失败')
        } finally {
          setPlaying((current) => (current === id ? '' : current))
        }
      }

      const shown = voices.filter((item) => {
        if (!filter.trim()) return true
        const q = filter.trim().toLowerCase()
        return item.id.toLowerCase().includes(q) || item.name.includes(q) || item.description.includes(q)
      })
      const currentName = voices.find((item) => item.id === voice)?.name ?? voice ?? '默认'

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', { style: { fontSize: 13, opacity: 0.8 } }, `当前音色：${currentName || '默认'}`),
        h('input', {
          value: filter,
          onChange: (event) => setFilter(event.target.value),
          placeholder: '搜音色名，例如 御姐 / 少女 / 温婉',
          style: {
            padding: '6px 10px',
            borderRadius: 8,
            border: '1px solid rgba(120,120,120,0.35)',
            background: 'transparent',
            color: 'inherit',
            fontSize: 12,
            outline: 'none',
          },
        }),
        h(
          'div',
          {
            style: {
              maxHeight: 320,
              overflowY: 'auto',
              border: '1px solid rgba(120,120,120,0.2)',
              borderRadius: 10,
            },
          },
          shown.map((item) =>
            h(
              'div',
              {
                key: item.id,
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '8px 10px',
                  borderBottom: '1px solid rgba(120,120,120,0.12)',
                  background: item.id === voice ? 'rgba(61,117,93,0.10)' : 'transparent',
                },
              },
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => void choose(item.id),
                  style: {
                    flex: 1,
                    textAlign: 'left',
                    background: 'transparent',
                    border: 'none',
                    color: 'inherit',
                    cursor: 'pointer',
                    padding: 0,
                    fontSize: 13,
                  },
                },
                h('div', { style: { fontWeight: item.id === voice ? 600 : 400 } }, item.name),
                h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 2 } }, item.description || item.id),
              ),
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => void preview(item.id),
                  style: {
                    padding: '3px 10px',
                    borderRadius: 999,
                    border: '1px solid rgba(120,120,120,0.35)',
                    background: 'transparent',
                    color: 'inherit',
                    cursor: 'pointer',
                    fontSize: 11,
                    whiteSpace: 'nowrap',
                  },
                },
                playing === item.id ? '播放中' : '试听',
              ),
            ),
          ),
          shown.length === 0 ? h('div', { style: { padding: 12, fontSize: 12, opacity: 0.6 } }, '没匹配到音色') : null,
        ),
        status ? h('div', { style: { fontSize: 11, opacity: 0.7 } }, status) : null,
        h('div', { style: { fontSize: 11, opacity: 0.55 } }, '改完下一句话生效，不用重启。'),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          const sheet = document.createElement('style')
          sheet.textContent = voiceStyles
          document.head.append(sheet)
          // 发送键配色：空输入浅灰、有内容或生成中深灰黑
          const tone = () => {
            const byLabel = [...document.querySelectorAll('button[aria-label]')].find(b => /发送|Send|停止|Stop/i.test(b.getAttribute('aria-label') || ''))
            const trailing = document.querySelector('[class*="trailing"]')
            const send = byLabel || (trailing ? [...trailing.querySelectorAll('button')].pop() : null)
            if (!send) return
            const idle = send.disabled || send.getAttribute('aria-disabled') === 'true'
            send.style.setProperty('background', idle ? '#5f5f5f' : '#30363b', 'important')
            send.style.setProperty('color', '#ffffff', 'important')
            send.style.setProperty('border-color', 'transparent', 'important')
            send.style.setProperty('box-shadow', 'none', 'important')
            if (!send.dataset.toneProbed) {
              send.dataset.toneProbed = '1'
              fetch('/api/dsh-stepvoice/debug', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sendButton: { label: send.getAttribute('aria-label'), cls: String(send.className).slice(0, 60), disabled: send.disabled } }) }).catch(() => {})
            }
          }
          const mo = new MutationObserver(tone)
          mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled', 'aria-label', 'class'] })
          tone()
          const exitInline = event => {
            if (event.key === 'Escape' && snapshot.open && !snapshot.expanded && !event.defaultPrevented) runtime.close()
          }
          window.addEventListener('keydown', exitInline)
          return () => {
            mo.disconnect()
            sheet.remove()
            window.removeEventListener('keydown', exitInline)
            runtime.close()
          }
        })

        ctx.slots.inject('settings.section', () =>
          ctx.slots.register({ name: 'settings.section', id: 'stepvoice', order: 26, label: '语音设置' }, VoiceSettings),
        )
        ctx.slots.inject('conversation.input.activity', () =>
          ctx.slots.register({ name: 'conversation.input.activity', id: 'stepvoice-mic', priority: 90 }, (props) => h(Safe, { Component: VoiceButton, ...props })),
        )
        ctx.slots.inject('conversation.input.dock', () =>
          ctx.slots.register({ name: 'conversation.input.dock', id: 'stepvoice-inline', order: 80 }, (props) => h(Safe, { Component: InlineVoice, ...props })),
        )
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'stepvoice-overlay', order: 200, priority: 200 }, (props) => h(Safe, { Component: VoiceOverlay, ...props })),
        )
      },
    }
  },
})
