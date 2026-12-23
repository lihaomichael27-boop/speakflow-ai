declare module 'mpg123-decoder' {
  export interface MPEGDecodedAudio {
    channelData: Float32Array[]
    samplesDecoded: number
    sampleRate: number
  }
  export class MPEGDecoder {
    constructor(options?: { enableGapless?: boolean })
    ready: Promise<void>
    reset(): Promise<void>
    free(): void
    decode(mpegData: Uint8Array): MPEGDecodedAudio
  }
}
