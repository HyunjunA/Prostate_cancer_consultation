/**
 * Speech-to-text worker for Re-write Practice.
 *
 * Owns both models and all inference, off the UI thread:
 *   1. Silero VAD scores every 512-sample frame for "is this speech?", which is
 *      how a spoken sentence's start and end are found.
 *   2. Moonshine transcribes each completed sentence.
 *
 * Audio never leaves this worker — the only thing that crosses back to the page
 * is the recognised text, and nothing is sent to the backend or to any third
 * party. See src/lib/sttConstants.ts for why that matters here.
 *
 * Ported from the Transformers.js `moonshine-web` example (src/worker.js). The
 * example's top-level `await` is wrapped in an init function instead, so the
 * module does not depend on the bundler enabling top-level await.
 */

import { AutoModel, Tensor, env, pipeline } from "@huggingface/transformers";

import {
  EXIT_THRESHOLD,
  MAX_BUFFER_DURATION,
  MAX_NUM_PREV_BUFFERS,
  MIN_SILENCE_DURATION_SAMPLES,
  MIN_SPEECH_DURATION_SAMPLES,
  SAMPLE_RATE,
  SPEECH_PAD_SAMPLES,
  SPEECH_THRESHOLD,
  STT_MODEL_ID,
  STT_SMALL_MODEL_ID,
  STT_MODEL_PATH,
  STT_WASM_PATH,
  VAD_MODEL_ID,
  maxNewTokensFor,
  type SttAssetId,
  type SttWorkerMessage,
} from "@/lib/sttConstants";

// The worker global. Typed locally rather than via lib "webworker", which this
// project's tsconfig does not include (lib is dom/dom.iterable/esnext).
type WorkerScope = {
  postMessage(message: SttWorkerMessage): void;
  onmessage: ((event: MessageEvent) => void) | null;
};
const ctx = self as unknown as WorkerScope;

const post = (message: SttWorkerMessage) => ctx.postMessage(message);

// ── Asset origin ─────────────────────────────────────────────────────────────

// Serve every byte this feature needs from the COMPASS server. By default
// Transformers.js fetches weights from huggingface.co and tells ONNX Runtime to
// fetch its WASM binaries from cdn.jsdelivr.net — two third-party origins that
// have to be reachable through the hospital firewall, that receive the
// clinician's IP and user agent, and that are not pinned to a hash.
//
// `allowRemoteModels = false` is the part that makes this structural rather
// than a preference: a file missing from public/stt-models/ now raises an
// error instead of quietly reaching the internet, so the guarantee cannot
// decay into "it worked in testing".
//
// Populate both directories with `bash scripts/fetch-stt-assets.sh`.
env.allowLocalModels = true;
env.localModelPath = STT_MODEL_PATH;
env.allowRemoteModels = false;
// The origin sets browser cache headers on the pinned assets. Avoid building
// a second Response containing an entire model for the Cache Storage API.
env.useBrowserCache = false;

// Transformers.js calls fetch in this dedicated worker. Verify pinned weights
// before ONNX sees them, including HTTP cache hits. Retry once on a fresh URL.
// Update these digests alongside the model manifest in fetch-stt-assets.sh.
type Weight = { id: SttAssetId; total: number; digest: string };
const modelIntegrity = new Map<string, Weight>([
  [`${STT_MODEL_PATH}${STT_SMALL_MODEL_ID}/onnx/encoder_model_quantized.onnx`, { id: "encoder", total: 7937661, digest: "xvxLe8WvdcBZH9FXofOCm1M9GOl2moiP2Vpi5HDdT0o=" }],
  [`${STT_MODEL_PATH}${STT_SMALL_MODEL_ID}/onnx/decoder_model_merged_quantized.onnx`, { id: "decoder", total: 20243286, digest: "7th4McOmEDU0qufUel1IUCXGWaEyOQFROWHDn+iho2c=" }],
  ["/stt-models/onnx-community/moonshine-base-ONNX/onnx/decoder_model_merged_q4.onnx", { id: "decoder", total: 72781828, digest: "nybbUMnzsusZYquT6XU/kIxWNngX15EDKvWMv326OAM=" }],
  ["/stt-models/onnx-community/moonshine-base-ONNX/onnx/decoder_model_merged_quantized.onnx", { id: "decoder", total: 42498870, digest: "zJ881mmKNpxgCLQapgqj+zMi5/A8m98Z2Oa3IAr8pPM=" }],
  ["/stt-models/onnx-community/moonshine-base-ONNX/onnx/encoder_model.onnx", { id: "encoder", total: 80818781, digest: "FT4Sjnq9ZKdO5H8sP1hcMXHE1Gy7NosDKCeTTE4B53k=" }],
  ["/stt-models/onnx-community/silero-vad/onnx/model.onnx", { id: "vad", total: 2243022, digest: "pKBozWzx6oNVuEMnWVg4ynSOwpolvJH8gubCmczcWAg=" }],
]);
const fetchAsset = self.fetch.bind(self);
let failedModel: string | undefined;

// Fetch integrity buffers the entire response before exposing the first byte.
// Count streamed bytes instead, then verify the completed buffer before use.
async function downloadWeight(url: URL, { id, total, digest }: Weight, cache: RequestCache) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  let timer = setTimeout(abort, 30_000);
  let loaded = 0;
  let lastUpdate = 0;
  const report = (done: boolean) => post({ type: "asset", asset: { id, loaded, total, done } });
  report(false);
  try {
    const response = await fetchAsset(url, { cache, redirect: "error", signal: controller.signal });
    if (response.status !== 200 || !response.body) throw new Error("Missing speech model");
    const reader = response.body.getReader();
    const bytes = new Uint8Array(total);
    while (true) {
      clearTimeout(timer);
      timer = setTimeout(abort, 30_000);
      const { value, done } = await reader.read();
      if (done) break;
      bytes.set(value, loaded);
      loaded += value.length;
      if (performance.now() - lastUpdate >= 100) {
        report(false);
        lastUpdate = performance.now();
      }
    }
    clearTimeout(timer);
    if (loaded !== total) throw new Error("Incomplete speech model");
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (btoa(String.fromCharCode(...hash)) !== digest) throw new Error("Invalid speech model");
    report(true);
    return new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(bytes);
        stream.close();
      },
    }), { headers: { "Content-Length": String(total) } });
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

self.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input, self.location.href);
  const weight = modelIntegrity.get(url.pathname);
  if (!weight || url.origin !== self.location.origin) return fetchAsset(input, init);
  try {
    return await downloadWeight(url, weight, "default");
  } catch {
    url.searchParams.set("retry", String(Date.now()));
    try {
      return await downloadWeight(url, weight, "reload");
    } catch (error) {
      failedModel = url.pathname.split("/").pop();
      throw error;
    }
  }
};

// Guarded the same way the library guards its own default: the wasm backend is
// absent in environments that never reach it.
if (env.backends.onnx?.wasm) {
  env.backends.onnx.wasm.numThreads = 1;
  env.backends.onnx.wasm.wasmPaths = STT_WASM_PATH;
}

// ── Models ───────────────────────────────────────────────────────────────────

/** Silero VAD returns the updated recurrent state alongside the speech score. */
type VadOutput = { stateN: Tensor; output: Tensor };
type VadModel = (inputs: Record<string, Tensor>) => Promise<VadOutput>;
type Transcriber = (
  audio: Float32Array,
  options?: { max_new_tokens?: number },
) => Promise<{ text: string }>;

let vad: VadModel | null = null;
let transcriber: Transcriber | null = null;
let loading: Promise<void> | null = null;
// Set once both models are live. The worker outlives a single dictation, so a
// later "load" has to be answered with "ready" rather than silently doing
// nothing — the page is waiting on that message to enable the button.
let isLoaded = false;

let stage = "voice detector";
async function load(small: boolean): Promise<void> {
  failedModel = undefined;
  post({ type: "loading", message: "Loading speech model" });

  vad = (await AutoModel.from_pretrained(VAD_MODEL_ID, {
    config: { model_type: "custom" } as never,
    device: "wasm",
    session_options: { enableCpuMemArena: false, enableMemPattern: false, graphOptimizationLevel: "basic" },
    dtype: "fp32", // Full precision: the model is 2 MB, quantizing buys nothing.
  })) as unknown as VadModel;

  stage = small ? "compact speech model" : "speech model";
  transcriber = (await pipeline("automatic-speech-recognition", small ? STT_SMALL_MODEL_ID : STT_MODEL_ID, {
    // Some available WebGPU adapters reject the Moonshine MatMulNBits pipeline.
    device: "wasm",
    session_options: { enableCpuMemArena: false, enableMemPattern: false, graphOptimizationLevel: "basic" },
    dtype: { encoder_model: small ? "q8" : "fp32", decoder_model_merged: "q8" },
  })) as unknown as Transcriber;

  stage = "speech warm-up";
  // Run one silent inference before accepting speech.
  post({ type: "asset", asset: { id: "warmup", loaded: 0, total: 0, done: false } });
  await transcriber(new Float32Array(SAMPLE_RATE), { max_new_tokens: 1 });
  post({ type: "asset", asset: { id: "warmup", loaded: 0, total: 0, done: true } });

  isLoaded = true;
  post({ type: "ready" });
}

// ── Rolling state ────────────────────────────────────────────────────────────

// Transformers.js cannot run two inferences at once, so they are chained.
let inferenceChain: Promise<unknown> = Promise.resolve();

// The most recent transcription handed off by dispatchSentence(). `flush()`
// waits on it so that pressing Stop delivers the final sentence rather than
// throwing it away — inferences are serialized, so the last one settles last.
let pendingTranscription: Promise<void> = Promise.resolve();

const BUFFER = new Float32Array(MAX_BUFFER_DURATION * SAMPLE_RATE);
let bufferPointer = 0;

const sr = new Tensor("int64", [SAMPLE_RATE], []);
let state = new Tensor("float32", new Float32Array(2 * 1 * 128), [2, 1, 128]);

let isRecording = false;
let postSpeechSamples = 0;
let prevBuffers: Float32Array[] = [];

// Counts dictations, not sentences. Everything above is rolling state that must
// not survive from one dictation into the next: half a sentence still in the
// buffer, the pre-speech frames, the VAD's recurrent state. Bumping this both
// marks the old state stale and lets a transcription that is still running be
// discarded when it finally returns, instead of appearing in the box seconds
// after the doctor pressed Stop.
let sessionEpoch = 0;

/** Voice activity detection on one frame. */
async function isSpeechFrame(buffer: Float32Array): Promise<boolean> {
  if (!vad) return false;
  const input = new Tensor("float32", buffer, [1, buffer.length]);
  const { stateN, output } = (await (inferenceChain = inferenceChain.then(() =>
    vad!({ input, sr, state }),
  ))) as VadOutput;
  state = stateN;

  const score = output.data[0] as number;
  return (
    // Above the threshold: definitely speech.
    score > SPEECH_THRESHOLD ||
    // Mid-sentence: hold on until the score drops past the lower exit threshold.
    (isRecording && score >= EXIT_THRESHOLD)
  );
}

async function transcribe(buffer: Float32Array): Promise<void> {
  if (!transcriber) return;
  const epoch = sessionEpoch;
  // Without an explicit bound Transformers.js allows floor(seconds) * 6 tokens,
  // which is zero for a capture under a second and too tight for a fast
  // speaker — the doctor's last words go missing. See maxNewTokensFor().
  const max_new_tokens = maxNewTokensFor(buffer.length);
  const { text } = (await (inferenceChain = inferenceChain.then(() =>
    transcriber!(buffer, { max_new_tokens }),
  ))) as { text: string };
  if (epoch !== sessionEpoch) return; // Dictation ended while this was running.
  if (text?.trim()) post({ type: "text", text });
}

function reset(offset = 0) {
  BUFFER.fill(0, offset);
  bufferPointer = offset;
  isRecording = false;
  postSpeechSamples = 0;
  post({ type: "speech", active: false });
}

/**
 * Forget the previous dictation entirely.
 *
 * Sent at both ends of a dictation, because the worker is now reused: without
 * this, the frames kept for front-padding and any half-captured sentence would
 * be prepended to the doctor's next one. The VAD's recurrent state goes back to
 * zero too — it is a running summary of the audio it has heard, and the audio it
 * heard belongs to a different sitting.
 */
function resetSession() {
  sessionEpoch += 1;
  BUFFER.fill(0);
  bufferPointer = 0;
  isRecording = false;
  postSpeechSamples = 0;
  prevBuffers = [];
  state = new Tensor("float32", new Float32Array(2 * 1 * 128), [2, 1, 128]);
}

/** Ship the sentence we just captured, front-padded with the pre-speech frames. */
function dispatchSentence(overflow?: Float32Array) {
  const captured = BUFFER.slice(0, bufferPointer + SPEECH_PAD_SAMPLES);
  const padLength = prevBuffers.reduce((acc, b) => acc + b.length, 0);
  const padded = new Float32Array(padLength + captured.length);

  let offset = 0;
  for (const prev of prevBuffers) {
    padded.set(prev, offset);
    offset += prev.length;
  }
  padded.set(captured, offset);
  prevBuffers = [];

  pendingTranscription = transcribe(padded).catch(reportInferenceError);

  if (overflow) BUFFER.set(overflow, 0);
  reset(overflow?.length ?? 0);
}

/**
 * Finish the dictation without losing its tail.
 *
 * A sentence is only dispatched once `MIN_SILENCE_DURATION_MS` of silence has
 * followed it, and transcription then takes another second or so. A doctor who
 * stops talking and immediately presses Stop is inside that window, so the
 * previous behaviour — reset, which clears the buffer and bumps the epoch —
 * discarded the last thing they said. Here the buffer is handed to the
 * transcriber first and `flushed` is posted only once the text has gone out,
 * which is the signal the page waits for before detaching.
 *
 * Deliberately does not touch `sessionEpoch`: bumping it is what would make
 * `transcribe()` drop the very result being waited for.
 */
async function flush(): Promise<void> {
  // Mid-sentence, or holding one whose closing silence never arrived.
  if (isRecording || bufferPointer >= MIN_SPEECH_DURATION_SAMPLES) {
    dispatchSentence();
  }
  // Serialized inference means the last transcription settles last, so this one
  // promise covers every sentence still in flight.
  await pendingTranscription.catch(() => undefined);
  post({ type: "flushed" });
}

// ── Message handling ─────────────────────────────────────────────────────────

let inferenceFailed = false;
function reportInferenceError() {
  if (inferenceFailed) return;
  inferenceFailed = true;
  post({ type: "error", message: "Speech recognition stopped during transcription. Restart Speak and repeat the last sentence." });
}

ctx.onmessage = (event: MessageEvent) => {
  void handleMessage(event).catch(reportInferenceError);
};

async function handleMessage(event: MessageEvent) {
  const data = event.data as { type?: string; buffer?: Float32Array; small?: boolean };

  if (data.type === "load") {
    // Already holding both models from an earlier dictation: answer at once.
    if (isLoaded) {
      post({ type: "ready" });
      return;
    }
    const small = data.small === true;
    loading ??= load(small).catch(() => {
      loading = null;
      post({
        type: "error",
        retrySmall: !small && stage !== "voice detector",
        message: failedModel
          ? `Could not download and verify ${failedModel}. Check your connection and retry Speak.`
          : `Could not start the ${stage}. Close other tabs and retry Speak.`,
      });
    });
    return;
  }

  if (data.type === "flush") {
    void flush();
    return;
  }

  if (data.type === "reset") {
    resetSession();
    return;
  }

  const buffer = data.buffer;
  if (!buffer || !isLoaded) return;

  const wasRecording = isRecording;
  const speech = await isSpeechFrame(buffer);

  if (!wasRecording && !speech) {
    // Silence before any speech: keep a short FIFO of frames so the eventual
    // sentence can be padded at the front and not clip its own first syllable.
    if (prevBuffers.length >= MAX_NUM_PREV_BUFFERS) prevBuffers.shift();
    prevBuffers.push(buffer);
    return;
  }

  const remaining = BUFFER.length - bufferPointer;
  if (buffer.length >= remaining) {
    // Hit the 30-second ceiling — transcribe what we have and carry the rest.
    BUFFER.set(buffer.subarray(0, remaining), bufferPointer);
    bufferPointer += remaining;
    dispatchSentence(buffer.subarray(remaining));
    return;
  }

  BUFFER.set(buffer, bufferPointer);
  bufferPointer += buffer.length;

  if (speech) {
    if (!isRecording) post({ type: "speech", active: true });
    isRecording = true;
    postSpeechSamples = 0;
    return;
  }

  postSpeechSamples += buffer.length;

  // We were recording and this frame is not speech. Is the pause long enough to
  // count as the end of the sentence, or is the speaker just drawing breath?
  if (postSpeechSamples < MIN_SILENCE_DURATION_SAMPLES) return;

  if (bufferPointer < MIN_SPEECH_DURATION_SAMPLES) {
    reset(); // Too short to be a sentence — a cough, a chair, a door.
    return;
  }

  dispatchSentence();
}
