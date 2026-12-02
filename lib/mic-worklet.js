class StepVoiceMic extends AudioWorkletProcessor {
  constructor() {
    super()
    this.frame = new Float32Array(2048)
    this.offset = 0
  }

  process(inputs) {
    const input = inputs[0]?.[0]
    if (!input) return true
    let offset = 0
    while (offset < input.length) {
      const count = Math.min(input.length - offset, this.frame.length - this.offset)
      this.frame.set(input.subarray(offset, offset + count), this.offset)
      offset += count
      this.offset += count
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame, [this.frame.buffer])
        this.frame = new Float32Array(2048)
        this.offset = 0
      }
    }
    return true
  }
}

registerProcessor('dsh-stepvoice-mic', StepVoiceMic)
