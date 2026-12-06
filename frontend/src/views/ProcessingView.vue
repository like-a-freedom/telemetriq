<template>
  <div class="processing-view">
    <header class="processing-view__header">
      <h2>Video processing</h2>
      <p class="processing-view__subtitle">
        Please keep this tab in the foreground until processing completes
      </p>
    </header>

    <!-- Interrupted processing state -->
    <div
      v-if="interruptedProcessing"
      class="processing-view__interrupted"
      data-testid="interrupted-processing"
    >
      <p>
        ⚠️ Processing was interrupted
        <span v-if="interruptedProcessing.totalFrames > 0">
          ({{ interruptedProcessing.framesProcessed }} / {{ interruptedProcessing.totalFrames }} frames)
        </span>
      </p>
      <p class="processing-view__interrupted-hint">
        The previous processing session did not complete. This can happen if the browser tab was backgrounded or closed.
      </p>
      <div class="processing-view__actions">
        <button
          class="processing-view__btn processing-view__btn--primary"
          @click="handleInterruptedStartOver"
          data-testid="start-over-btn"
        >
          Start over
        </button>
      </div>
    </div>

    <!-- Background warning -->
    <div v-if="!pageVisible && processingStore.isProcessing" class="processing-view__bg-warning">
      <p>⚠️ Tab in background — browser may suspend processing. Return to this tab to continue.</p>
    </div>

    <!-- WakeLock indicator -->
    <div v-if="wakeLock.isActive" class="processing-view__wakelock-badge">
      <span>🔒 Screen wake lock active</span>
    </div>

    <!-- WebGPU Status -->
    <div v-if="webGPUStatus" class="processing-view__webgpu-status">
      <div
        class="webgpu-badge"
        :class="{
          'webgpu-badge--active':
            webGPUStatus.enabled && webGPUStatus.supported,
        }"
      >
        <span class="webgpu-badge__icon">{{
          webGPUStatus.enabled && webGPUStatus.supported ? "⚡" : "🐢"
        }}</span>
        <span class="webgpu-badge__text">
          {{
            webGPUStatus.enabled && webGPUStatus.supported
              ? "GPU Acceleration"
              : "CPU Mode"
          }}
        </span>
        <span
          v-if="webGPUStatus.supported"
          class="webgpu-badge__toggle"
          @click="toggleWebGPUMode"
        >
          {{ webGPUStatus.enabled ? "Disable" : "Enable" }}
        </span>
      </div>
    </div>

    <ProgressBar
      :progress="processingStore.progress"
      :has-error="!!processingStore.processingError"
    />

    <div
      v-if="processingStore.processingWarning"
      class="processing-view__warning"
      data-testid="processing-warning"
    >
      <p>⚠️ {{ processingStore.processingWarning }}</p>
    </div>

    <div
      v-if="processingStore.processingError"
      class="processing-view__error"
      data-testid="processing-error"
    >
      <p>❌ {{ processingStore.processingError }}</p>

      <div
        v-if="
          processingStore.processingError &&
          (processingStore.processingError.includes('ffmpeg core') ||
            processingStore.processingError.includes('ffmpeg-core.js'))
        "
        class="processing-view__hint"
      >
        <p>
          <strong>Hint:</strong> The browser failed to load the FFmpeg core
          JS/WASM. This is usually a network/CORS issue or missing local core
          files.
        </p>
        <p>Fix options:</p>
        <ol>
          <li>
            Run <code>bun run fetch-ffmpeg-core</code> in the
            <code>frontend</code> folder to download core files to
            <code>public/vendor/ffmpeg</code>, then reload the page.
          </li>
          <li>
            Or ensure your network/CORS settings allow fetching from the CDN
            (check devtools Network tab for the requests to
            <code>@ffmpeg/core</code>).
          </li>
        </ol>
      </div>

      <button class="processing-view__btn" @click="goBack">Back</button>
    </div>

    <div v-if="processingStore.isProcessing" class="processing-view__actions">
      <button
        class="processing-view__btn processing-view__btn--cancel"
        @click="cancelProcessing"
        data-testid="cancel-btn"
      >
        Cancel
      </button>
    </div>

    <!-- Auto-redirect when complete -->
    <div
      v-if="processingStore.isComplete"
      class="processing-view__complete"
      data-testid="processing-complete"
    >
      <p>✅ Processing complete!</p>
      <button
        class="processing-view__btn processing-view__btn--primary"
        @click="goToResult"
      >
        Go to result
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, watch, ref } from "vue";
import { useRouter } from "vue-router";
import {
  useFilesStore,
  useProcessingStore,
  useSettingsStore,
  useSyncStore,
} from "../stores";
import { normalizeProcessingError } from "../stores/storeUtils";
import { buildTelemetryTimeline } from "../modules/telemetryCore";
import { VideoProcessor } from "../modules/videoProcessor";
import {
  WorkerVideoProcessor,
  canUseVideoProcessingWorker,
  type VideoProcessingRunner,
} from "../modules/videoProcessing/workerRunner";
import { preparePointsWithPower } from "../modules/telemetry/powerEstimator";
import { getWebGPUStatus, toggleWebGPU } from "../modules/webgpu";
import { useSeo } from "../composables/useSeo";
import { useWakeLock } from "../composables/useWakeLock";

import ProgressBar from "../components/ProgressBar.vue";

// SEO
useSeo({
  title: "Processing Video",
  description:
    "Your video is being processed with telemetry overlay. Browser-based encoding with WebGPU acceleration.",
});

const router = useRouter();
const filesStore = useFilesStore();
const processingStore = useProcessingStore();
const settingsStore = useSettingsStore();
const syncStore = useSyncStore();
const processorRef = ref<VideoProcessingRunner | null>(null);
const isE2E =
  new URLSearchParams(window.location.search).has("e2e") ||
  window.sessionStorage.getItem("e2e-mode") === "1";
const hasStarted = ref(false);
const webGPUStatus = ref<{
  supported: boolean;
  enabled: boolean;
  available: boolean;
} | null>(null);
const pageVisible = ref(document.visibilityState === 'visible');
const wakeLock = useWakeLock();

// Check WebGPU status
function checkWebGPUStatus() {
  webGPUStatus.value = getWebGPUStatus();
}

// Toggle WebGPU mode
function toggleWebGPUMode() {
  if (!webGPUStatus.value) return;
  const newEnabled = !webGPUStatus.value.enabled;
  toggleWebGPU(newEnabled);
  checkWebGPUStatus();
}

async function startProcessingFlow(): Promise<void> {
  if (hasStarted.value || !filesStore.isReady) return;
  hasStarted.value = true;

  const videoMeta = filesStore.videoMeta!;
  const totalFrames = Math.ceil(videoMeta.duration * videoMeta.fps);

  processingStore.setLastPersistedVideoFileName(videoMeta.fileName);
  processingStore.startProcessing(totalFrames);
  await wakeLock.request();

  try {
    if (isE2E) {
      await simulateProcessing(totalFrames);
      processingStore.setResult(new Blob([], { type: "video/mp4" }));
      return;
    }

    const points = preparePointsWithPower(filesStore.gpxData!.points, settingsStore.runnerWeightKg);
    const telemetryFrames = buildTelemetryTimeline(points);
    const safeSyncOffset = Number.isFinite(syncStore.offsetSeconds)
      ? syncStore.offsetSeconds
      : 0;
    const processorOptions = {
      videoFile: filesStore.videoFile!,
      videoMeta,
      telemetryFrames,
      syncOffsetSeconds: safeSyncOffset,
      overlayConfig: settingsStore.overlayConfig,
      onProgress: (progress: Parameters<typeof processingStore.updateProgress>[0]) =>
        processingStore.updateProgress(progress),
      useFfmpegMux: typeof SharedArrayBuffer !== "undefined",
    };
    const processor: VideoProcessingRunner = canUseVideoProcessingWorker()
      ? new WorkerVideoProcessor(processorOptions)
      : new VideoProcessor(processorOptions);
    processorRef.value = processor;

    const result = await processor.process();
    await processingStore.finalizeResult(result);
  } catch (err) {
    processingStore.setError(normalizeProcessingError(err));
  } finally {
    await wakeLock.release();
  }
}

function onVisibilityChange(): void {
  pageVisible.value = !document.hidden;

  if (!processorRef.value || !processingStore.isProcessing) return;

  if (document.hidden) {
    processorRef.value.pause();
  } else {
    processorRef.value.resume();
  }
}

const interruptedProcessing = ref<{
  phase: string;
  framesProcessed: number;
  totalFrames: number;
  videoFileName: string;
} | null>(null);

onMounted(async () => {
  document.addEventListener("visibilitychange", onVisibilityChange);
  wakeLock.ensureVisibilityListener();

  checkWebGPUStatus();

  // Restore persisted result — user might have refreshed after processing completed
  if (!processingStore.hasResult) {
    await processingStore.restorePersistedResult();
  }

  if (processingStore.hasResult && !isE2E) {
    if (filesStore.isReady) {
      // Stale result from a previous session but user has new files — clear and re-process
      processingStore.reset();
    } else {
      goToResult();
      return;
    }
  }

  if (!filesStore.isReady && !isE2E) {
    // Check if there was an interrupted processing session
    const interrupted = await processingStore.restorePersistedProcessingState();
    if (interrupted) {
      // Show interrupted state — user can decide to start over
      interruptedProcessing.value = {
        phase: interrupted.phase,
        framesProcessed: interrupted.framesProcessed,
        totalFrames: interrupted.totalFrames,
        videoFileName: interrupted.videoFileName,
      };
      return;
    }
    router.push("/");
    return;
  }

  if (filesStore.isReady) {
    void startProcessingFlow();
  }
});

onUnmounted(() => {
  document.removeEventListener("visibilitychange", onVisibilityChange);
});

watch(
  () => filesStore.isReady,
  (ready) => {
    if (ready) {
      void startProcessingFlow();
    }
  }
);

async function simulateProcessing(totalFrames: number): Promise<void> {
  const steps = 20;
  const delayMs = 100;

  for (let step = 1; step <= steps; step += 1) {
    if (!processingStore.isProcessing) break;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    const framesProcessed = Math.min(
      Math.round((step / steps) * totalFrames),
      totalFrames
    );
    processingStore.updateProgress({
      phase: "processing",
      percent: Math.min(99, Math.round((step / steps) * 100)),
      framesProcessed,
      totalFrames,
    });
  }
}

function cancelProcessing(): void {
  processorRef.value?.cancel();
  processingStore.cancelProcessing();
  goBack();
}

function goBack(): void {
  settingsStore.setScreen("preview");
  router.push("/preview");
}

function goToResult(): void {
  settingsStore.setScreen("result");
  router.push("/result");
}

function handleInterruptedStartOver(): void {
  interruptedProcessing.value = null;
  void processingStore.deletePersistedProcessingState();
  filesStore.reset();
  router.push("/");
}

// Auto-redirect when complete
watch(
  () => processingStore.isComplete,
  (complete) => {
    if (complete && !isE2E) {
      setTimeout(() => {
        goToResult();
      }, 1500);
    }
  }
);
</script>

<style scoped>
.processing-view {
  max-width: 600px;
  margin: 0 auto;
  padding: 2rem 1rem;
}

.processing-view__header {
  text-align: center;
  margin-bottom: 2rem;
}

.processing-view__header h2 {
  font-size: 1.5rem;
  margin: 0 0 0.5rem;
  color: var(--color-text, #fff);
}

.processing-view__subtitle {
  color: var(--color-text-secondary, #aaa);
  font-size: 0.9rem;
  margin: 0;
}

.processing-view__interrupted {
  margin-bottom: 1.5rem;
  padding: 1.25rem;
  background: rgba(255, 152, 0, 0.1);
  border: 1px solid rgba(255, 152, 0, 0.3);
  border-radius: 8px;
  text-align: center;
}

.processing-view__interrupted p {
  color: var(--color-warning-text, #ffb74d);
  margin: 0 0 0.5rem;
}

.processing-view__interrupted p:last-child {
  margin-bottom: 0;
}

.processing-view__interrupted-hint {
  color: var(--color-text-secondary, #aaa);
  font-size: 0.85rem;
}

.processing-view__error {
  margin-top: 1.5rem;
  padding: 1rem;
  background: rgba(244, 67, 54, 0.1);
  border: 1px solid rgba(244, 67, 54, 0.3);
  border-radius: 8px;
  text-align: center;
  color: var(--color-error, #f44336);
}

.processing-view__warning {
  margin-top: 1rem;
  padding: 0.75rem 1rem;
  background: rgba(255, 152, 0, 0.1);
  border: 1px solid rgba(255, 152, 0, 0.3);
  border-radius: 8px;
  text-align: center;
  color: var(--color-warning-text, #ffb74d);
  font-size: 0.85rem;
}

.processing-view__actions {
  display: flex;
  justify-content: center;
  margin-top: 1.5rem;
}

.processing-view__complete {
  margin-top: 1.5rem;
  text-align: center;
  font-size: 1.1rem;
  color: var(--color-success, #4caf50);
}

.processing-view__btn {
  padding: 0.6rem 1.5rem;
  border: 1px solid var(--color-border, #404040);
  background: transparent;
  color: var(--color-text, #fff);
  border-radius: 8px;
  cursor: pointer;
  font-size: 0.9rem;
  transition: all 0.2s;
  margin-top: 0.75rem;
}

.processing-view__btn:hover {
  background: var(--color-bg-hover, #333);
}

.processing-view__btn:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

.processing-view__btn--cancel {
  border-color: var(--color-error, #f44336);
  color: var(--color-error, #f44336);
}

.processing-view__btn--primary {
  background: var(--color-primary, #646cff);
  border-color: var(--color-primary, #646cff);
  color: white;
}

.processing-view__btn--primary:hover {
  background: var(--color-primary-hover);
}

.processing-view__webgpu-status {
  display: flex;
  justify-content: center;
  margin-bottom: 1rem;
}

.webgpu-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.4rem 0.8rem;
  background: var(--color-bg-hover);
  border: 1px solid var(--color-border);
  border-radius: 20px;
  font-size: 0.85rem;
  color: var(--color-text-secondary);
}

.webgpu-badge--active {
  background: rgba(100, 108, 255, 0.15);
  border-color: var(--color-primary);
  color: var(--color-primary);
}

.webgpu-badge__icon {
  font-size: 1rem;
}

.webgpu-badge__text {
  font-weight: 500;
}

.webgpu-badge__toggle {
  margin-left: 0.5rem;
  padding: 0.15rem 0.5rem;
  background: rgba(255, 255, 255, 0.1);
  border-radius: 12px;
  font-size: 0.75rem;
  cursor: pointer;
  transition: background 0.2s;
}

.webgpu-badge__toggle:hover {
  background: rgba(255, 255, 255, 0.2);
}

.webgpu-badge--active .webgpu-badge__toggle {
  background: rgba(100, 108, 255, 0.3);
}

.webgpu-badge--active .webgpu-badge__toggle:hover {
  background: rgba(100, 108, 255, 0.5);
}

.processing-view__bg-warning {
  text-align: center;
  padding: 0.75rem;
  margin-bottom: 1rem;
  background: rgba(255, 152, 0, 0.12);
  border: 1px solid rgba(255, 152, 0, 0.3);
  border-radius: 8px;
  color: var(--color-warning-text);
  font-size: 0.85rem;
  animation: pulse-warning 2s ease-in-out infinite;
}

@keyframes pulse-warning {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.6; }
}

.processing-view__wakelock-badge {
  text-align: center;
  margin-bottom: 0.5rem;
  font-size: 0.8rem;
  color: var(--color-text-secondary, #aaa);
}

@media (max-width: 640px) {
  .processing-view {
    padding: 1.5rem 0.75rem;
  }

  .processing-view__hint {
    padding: 0.75rem;
  }

  .processing-view__hint ol {
    padding-left: 1.25rem;
  }

  .processing-view__hint code {
    font-size: 0.8rem;
    word-break: break-all;
  }

  .processing-view__btn {
    min-height: 44px;
    padding: 0.75rem 1rem;
  }
}
</style>
