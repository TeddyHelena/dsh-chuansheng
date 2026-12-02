// Canvas rendering ported from the monochrome voice-orb.html. Independent of DSH.
const orbStates = {
  idle:   { speed: 0.55, wave: 0.71, glow: 0.96, lift: 0,     breath: 0.009 },
  recording: { speed: 1.08, wave: 1.06, glow: 1.05, lift: 0.04,  breath: 0.015 },
  thinking:  { speed: 1.45, wave: 1.21, glow: 0.85, lift: 0.105, breath: 0.012 },
  speaking:   { speed: 1.65, wave: 1.22, glow: 1.16, lift: 0.065, breath: 0.024 }
};

function mountVoiceOrb(canvas, state, levels) {
  const painter = canvas.getContext('2d')
  if (!painter) return () => {}
  const shell = canvas.parentElement
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  let raf
  let phase = 0
  let previous
  let previousMode
  let strength = 0
  const motion = { ...orbStates.idle }
  const size = canvas.width;
  const frame = painter?.createImageData(size, size);
  const base = new Float32Array(size * size);
  const grain = new Float32Array(size * size);
  const crest = new Float32Array(size);
  const halo = new Float32Array(size);
  const bell = new Float32Array(512);
  let seed = 7319;
  for (let i = 0; i < bell.length; i++) {
    const distance = i / 110;
    bell[i] = Math.exp(-distance * distance);
  }
  for (let row = 0; row < size; row++) {
    const y = (row + 0.5) / size;
    for (let col = 0; col < size; col++) {
      const x = (col + 0.5) / size;
      const i = row * size + col;
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      grain[i] = (seed / 4294967296 - 0.5) * 2;
      base[i] = 21 * y + 7 * Math.sin((x + y * 0.15) * Math.PI);
    }
  }

  const clamp = value => Math.min(1, Math.max(0, value));
  function softBand(distance) {
    return bell[Math.min(511, Math.round(Math.abs(distance) * 110))];
  }

  function draw(time, input, beat) {
    if (!frame) return;

    for (let col = 0; col < size; col++) {
      const x = (col + 0.5) / size;
      const fold = Math.sin(x * 5.9 + time * 0.61 + 3.95);
      const ripple = Math.sin(x * 10.1 - time * 0.83 + 0.7);
      crest[col] = 0.73 - motion.lift +
        (motion.wave + 0.61 * input + 0.29 * beat) * (0.085 * fold + 0.028 * ripple) -
        0.045 * input - 0.023 * beat;
      halo[col] = softBand((x - 0.22 - 0.09 * Math.sin(time * 0.63)) / 0.29);
    }

    const pixels = frame.data;
    for (let row = 0; row < size; row++) {
      const y = (row + 0.5) / size;
      for (let col = 0; col < size; col++) {
        const i = row * size + col;
        const j = i * 4;
        const delta = y - crest[col];
        const blend = clamp((delta + 0.07) / 0.17);
        const pale = blend * blend * (3 - 2 * blend);
        const band = softBand(delta / (0.064 + 0.023 * input));
        const mist = halo[col] * softBand((y - 0.56) / 0.19) * (1 - pale);
        const light = band * (0.41 * motion.glow + 0.16 * input + 0.09 * beat);
        const noise = grain[i] * (0.75 + 3.1 * band + 1.8 * mist);
        const shade = 16 + base[i] * 0.95 + 155 * pale + 235 * light + 75 * mist + noise;
        pixels[j] = shade;
        pixels[j + 1] = shade;
        pixels[j + 2] = shade;
        pixels[j + 3] = 255;
      }
    }
    painter.putImageData(frame, 0, 0);
  }

  function render(now) {
    const mode = state().status
    const target = orbStates[mode]
    const input = levels()
    const dt = Math.min(0.08, (now - (previous ?? (now - 16))) / 1000)
    if (dt < 0.025 && previousMode === mode) {
      raf = requestAnimationFrame(render)
      return
    }
    previous = now
    const follow = 1 - Math.exp(-dt * 9)
    for (const prop of Object.keys(target)) motion[prop] += (target[prop] - motion[prop]) * follow
    phase += dt * motion.speed
    const rms = mode === 'speaking' ? input.speaker : mode === 'recording' ? input.mic : 0
    strength += (clamp(rms * 7) - strength) * follow
    if (reduced.matches) {
      if (previousMode !== mode || shell.style.transform) {
        Object.assign(motion, target)
        shell.style.transform = ''
        draw(0, 0, 0)
      }
    } else {
      const beat = mode === 'speaking' ? strength * Math.max(0, Math.sin(phase * 5.7)) : 0
      shell.style.transform = `scale(${1 + motion.breath * Math.sin(phase * 1.7) + 0.035 * strength})`
      draw(phase, strength, beat)
    }
    previousMode = mode
    raf = requestAnimationFrame(render)
  }
  raf = requestAnimationFrame(render)
  return () => cancelAnimationFrame(raf)
}
