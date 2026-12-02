const icons = {
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3',
  stop: 'M7 7h10v10H7z',
  speaker: 'M11 5 6 9H3v6h3l5 4zM15 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12',
  mute: 'M11 5 6 9H3v6h3l5 4zM16 10l5 5m0-5-5 5',
  waveform: 'M3 12h2l2-4 3 8 3-12 3 14 2-6h3',
  pausedMic: 'M9 9v3a3 3 0 0 0 4.5 2.6M15 10V6a3 3 0 0 0-4.4-2.7M5 11v1a7 7 0 0 0 11 5.7M19 11v1c0 .7-.1 1.3-.3 1.9M12 19v3M3 3l18 18',
  expand: 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5',
  collapse: 'M4 9h5V4m11 5h-5V4M9 20v-5H4m11 5v-5h5',
  close: 'm6 6 12 12M18 6 6 18',
}
function icon(name, size = 20) {
  return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: icons[name] }))
}


function VoiceButton({ sessionId, locked }) {
  const state = useStore()
  const active = state.sessionId === sessionId && state.open
  React.useEffect(() => () => runtime.closeFor(sessionId), [sessionId])
  if (!sessionId) return null
  return h('button', {
    type: 'button',
    className: 'stepvoice-entry',
    'aria-label': active ? '退出语音模式' : '进入阶跃语音模式',
    'aria-pressed': active,
    title: active ? '退出语音模式' : '打开语音模式',
    disabled: locked && !active,
    onClick: () => active ? runtime.close() : runtime.open(sessionId),
  }, h('span', { className: 'stepvoice-entry-disc', 'aria-hidden': true },
    icon(active ? 'close' : 'waveform', active ? 15 : 18)))
}

function Orb() {
  const canvas = React.useRef(null)
  React.useEffect(() => mountVoiceOrb(canvas.current, () => snapshot, runtime.levels), [])
  return h('div', { className: 'stepvoice-orb', 'aria-hidden': true },
    h('canvas', { ref: canvas, width: 224, height: 224 }))
}

function InlineVoice({ sessionId }) {
  const state = useStore()
  if (!state.open || state.expanded || state.sessionId !== sessionId) return null
  const [name, defaultDetail] = statusText[state.status]
  const detail = state.status === 'recording' ? '说完停顿一下，语音会自动发送。' : defaultDetail
  const micLabel = state.micPaused ? '恢复麦克风' : '暂停麦克风'
  const speakerLabel = state.muted ? '开启扬声器' : '静音扬声器'
  return h('section', { className: 'stepvoice-inline', 'aria-label': '聊天内语音模式' },
    h(Orb),
    h('div', { className: 'stepvoice-inline-caption' },
      h('p', { className: 'stepvoice-inline-status', role: 'status' }, state.micPaused ? '麦克风暂停' : name),
      h('p', { className: 'stepvoice-inline-detail', role: 'status' }, state.hint || state.captions.at(-1)?.text || detail)),
    h('div', { className: 'stepvoice-inline-controls', role: 'group', 'aria-label': '语音控制' },
      h('button', { type: 'button', title: micLabel, 'aria-label': micLabel, 'aria-pressed': state.micPaused, onClick: runtime.togglePause }, icon(state.micPaused ? 'pausedMic' : 'mic', 17)),
      h('button', { type: 'button', title: speakerLabel, 'aria-label': speakerLabel, 'aria-pressed': state.muted, onClick: runtime.toggleSpeaker }, icon(state.muted ? 'mute' : 'speaker', 17)),
      h('button', { type: 'button', title: '进入全屏语音', 'aria-label': '进入全屏语音', onClick: runtime.toggleExpanded }, icon('expand', 16))))
}

const statusText = {
  idle: ['静默', '点击麦克风，或输入一条消息。'],
  recording: ['聆听', '说完停顿一下，或点一下麦克风。'],
  thinking: ['思考', 'Helena 正在回应。'],
  speaking: ['说话', '开口即可打断朗读。'],
}
const voiceStyles = `
.stepvoice-entry {
  appearance:none;
  display:inline-grid;
  place-items:center;
  box-sizing:border-box;
  width:30px;
  height:30px;
  flex:0 0 30px;
  padding:0;
  margin:0;
  border:0;
  border-radius:50%;
  corner-shape:round;
  background:none;
  box-shadow:none;
  overflow:visible;
  cursor:pointer;
}
.stepvoice-entry-disc {
  display:grid;
  place-items:center;
  width:100%;
  height:100%;
  clip-path:circle(50% at 50% 50%);
  background:#000;
  color:#fff;
  pointer-events:none;
}
.stepvoice-entry:hover .stepvoice-entry-disc { background:#232323; }
.stepvoice-entry[aria-pressed=true] .stepvoice-entry-disc { background:#ededed; color:#252525; }
.stepvoice-entry[aria-pressed=true]:hover .stepvoice-entry-disc { background:#ddd; }
.stepvoice-entry:disabled { opacity:.5; cursor:default; }
.stepvoice-inline {
  box-sizing:border-box;
  width:min(calc(100% - 24px), 714px);
  margin:0 auto 9px;
  padding:9px 0 0;
  display:grid;
  justify-items:center;
  gap:9px;
  text-align:center;
  animation:stepvoice-open 190ms ease-out both;
}
.stepvoice-inline .stepvoice-orb {
  width:clamp(72px, 12vh, 112px);
  filter:drop-shadow(0 8px 13px #00000024);
}
.stepvoice-inline-caption { width:100%; min-width:0; }
.stepvoice-inline-status, .stepvoice-inline-detail { margin:0; }
.stepvoice-inline-status { font-size:12px; font-weight:650; }
.stepvoice-inline-detail { margin-top:3px; font-size:12px; opacity:.72; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.stepvoice-inline-controls { display:flex; gap:4px; }
.stepvoice-inline-controls button {
  width:30px;
  height:28px;
  display:grid;
  place-items:center;
  border:0;
  border-radius:8px;
  color:inherit;
  background:transparent;
  cursor:pointer;
}
.stepvoice-inline-controls button:hover, .stepvoice-inline-controls button[aria-pressed=true] {
  background:color-mix(in srgb, currentColor 10%, transparent);
}
.stepvoice-inline-controls button:focus-visible, .stepvoice-entry:focus-visible { outline:2px solid currentColor; outline-offset:2px; }
@keyframes stepvoice-open { from { opacity:0; transform:translateY(5px); } to { opacity:1; transform:translateY(0); } }
@media (prefers-reduced-motion: reduce) { .stepvoice-inline { animation:none; } }
@media (max-height:590px) {
  .stepvoice-inline { padding-top:4px; gap:5px; }
  .stepvoice-inline .stepvoice-orb { width:62px; }
}
.stepvoice-dialog { position:fixed; inset:0; width:100%; height:100%; max-width:none; max-height:none; margin:0; padding:0; border:0; color:#191919; background:#fff; font:inherit; color-scheme:light; }
.stepvoice-dialog::backdrop { background:white; }
.stepvoice-layout { box-sizing:border-box; min-height:100%; display:grid; grid-template-rows:minmax(0,1fr) auto; justify-items:center; padding:24px 20px clamp(24px,6vh,64px); }
.stepvoice-stage { display:grid; place-content:center; justify-items:center; width:100%; padding:24px 0; }
.stepvoice-orb {
  width:clamp(116px, 40vmin, 420px);
  aspect-ratio:1;
  filter:drop-shadow(0 20px 25px #00000036);
}
.stepvoice-orb canvas {
  width:100%;
  height:100%;
  display:block;
  border-radius:50%;
  corner-shape:round;
  clip-path:circle(50% at 50% 50%);
  background:linear-gradient(170deg,#151515,#353535 58%,#ececec 76%,#bfbfbf);
}
.stepvoice-status { min-height:55px; margin-top:25px; text-align:center; }
.stepvoice-status p { margin:0; font-size:14px; font-weight:600; }
.stepvoice-status small { display:block; color:#616161; font-size:12px; margin-top:5px; }
.stepvoice-bottom { width:min(100%,530px); }
.stepvoice-captions { min-height:60px; display:grid; align-content:end; gap:4px; padding:0 8px 10px; text-align:center; overflow:hidden; color:#525252; }
.stepvoice-captions p { margin:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:13px; }
.stepvoice-captions b { font-weight:600; margin-inline-end:6px; }
.stepvoice-controls {
  display:flex;
  align-items:center;
  gap:clamp(4px, 1.4vw, 7px);
  box-sizing:border-box;
  width:100%;
  min-width:0;
  padding:6px;
  border:1px solid #e1e1e1;
  border-radius:999px;
  corner-shape:round;
  background:#fff;
  box-shadow:0 8px 30px #0000000d;
}
.stepvoice-controls:has(input:focus) {
  border-color:#b9b9b9;
  box-shadow:0 0 0 2px #00000012, 0 8px 30px #0000000d;
}
.stepvoice-controls input {
  appearance:none;
  flex:1 1 0;
  min-width:0;
  padding:9px 0 9px 12px;
  border:0;
  outline:none;
  background:transparent;
  color:#161616;
  font:inherit;
}
.stepvoice-controls input::placeholder { color:#686868; opacity:1; }
.stepvoice-controls button {
  appearance:none;
  display:grid;
  place-items:center;
  width:clamp(32px, 8vw, 40px);
  aspect-ratio:1;
  flex:none;
  padding:0;
  border:0;
  border-radius:50%;
  corner-shape:round;
  color:#242424;
  background:#f2f2f2;
  cursor:pointer;
}
.stepvoice-controls button:hover { background:#e3e3e3; }
.stepvoice-controls button[aria-pressed=true], .stepvoice-controls .stepvoice-close { color:white; background:#232323; }
.stepvoice-controls button:focus-visible { outline:2px solid #5f5f5f; outline-offset:2px; }
@media (max-width:380px) { .stepvoice-controls input { padding-left:8px; } }
@media (max-height:480px) { .stepvoice-layout { padding-block:10px; } .stepvoice-stage { padding-block:14px; } .stepvoice-status { margin-top:14px; min-height:34px; } .stepvoice-captions { min-height:32px; } }
`

function VoiceDialog({ state }) {
  const dialog = React.useRef(null)
  const [text, setText] = React.useState('')
  const [sendHint, setSendHint] = React.useState('')
  React.useEffect(() => {
    const element = dialog.current
    element.showModal()
    return () => { if (element.open) element.close() }
  }, [])
  const recording = state.status === 'recording'
  const micLabel = state.micPaused ? '恢复麦克风' : recording ? '结束这句' : '开始收音'
  const speakerLabel = state.muted ? '开启扬声器' : '静音'
  const [name, detail] = statusText[state.status]
  function send(event) {
    event.preventDefault()
    if (!text.trim()) return
    if (runtime.submitText(text.trim())) {
      setText('')
      setSendHint('')
    } else {
      setSendHint('已有一条待发送消息。')
    }
  }

  return h('dialog', {
    ref: dialog,
    className: 'stepvoice-dialog',
    'aria-label': '语音模式',
    onCancel(event) { event.preventDefault(); event.stopPropagation(); runtime.close() },
  },
  h('div', { className: 'stepvoice-layout' },
    h('div', { className: 'stepvoice-stage' },
      h(Orb),
      h('div', { className: 'stepvoice-status', role: 'status' }, h('p', null, name), h('small', null, sendHint || state.hint || detail))),
    h('div', { className: 'stepvoice-bottom' },
      h('div', { className: 'stepvoice-captions', role: 'log', 'aria-live': 'polite', 'aria-label': '最近字幕' },
        state.captions.map(({ role, text }, index) => h('p', { key: index, title: text }, h('b', null, role), text))),
      h('form', { className: 'stepvoice-controls', onSubmit: send },
        h('input', {
          value: text,
          placeholder: '输入消息，按回车发送',
          'aria-label': '发送到当前会话',
          enterKeyHint: 'send',
          onChange(event) { setText(event.target.value) },
          onKeyDown(event) {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
            event.stopPropagation()
            send(event)
          },
        }),
        h('button', { type: 'button', autoFocus: true, title: micLabel, 'aria-label': micLabel, 'aria-pressed': recording, onClick: runtime.toggleMic }, icon(recording ? 'stop' : 'mic')),
        h('button', { type: 'button', title: speakerLabel, 'aria-label': speakerLabel, 'aria-pressed': state.muted, onClick: runtime.toggleSpeaker }, icon(state.muted ? 'mute' : 'speaker')),
        h('button', { type: 'button', className: 'stepvoice-close', title: '返回聊天语音', 'aria-label': '返回聊天语音', onClick: runtime.toggleExpanded }, icon('collapse'))))))
}

function VoiceOverlay() {
  const state = useStore()
  return state.open && state.expanded ? h(VoiceDialog, { state }) : null
}
