<template>
  <div class="result-view">
    <header class="result-view__header">
      <h2>Video is ready!</h2>
      <p class="result-view__subtitle">
        Your video with telemetry is ready for download
      </p>
    </header>

    <!-- Result video preview -->
    <div v-if="showInlinePreview" class="result-view__preview">
      <video
        :src="processingStore.resultUrl ?? undefined"
        controls
        class="result-view__video"
        data-testid="result-video"
      />
    </div>

    <p
      v-else-if="processingStore.resultBlob"
      class="result-view__preview-hint"
      data-testid="preview-disabled-hint"
    >
      Preview is disabled on this device to reduce memory pressure. Your file is
      ready — use the download button below.
    </p>

    <!-- File info -->
    <div v-if="processingStore.resultBlob" class="result-view__info">
      <FileInfo label="Format" value="MP4 (H.264)" />
      <FileInfo label="Size" :value="resultSize" />
    </div>

    <!-- Actions -->
    <div class="result-view__actions">
      <button
        class="result-view__btn result-view__btn--primary"
        @click="downloadResult"
        data-testid="download-btn"
      >
        <svg
          width="1em"
          height="1em"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
        Download
      </button>
      <a
        v-if="agentJobId && agentDownloadHref"
        :href="agentDownloadHref"
        :download="`telemetriq-${agentJobId}.mp4`"
        :data-agent-download="agentJobId"
        data-testid="agent-download"
        class="result-view__btn result-view__btn--agent"
      >
        Download MP4
      </a>
      <button
        class="result-view__btn"
        @click="startOver"
        data-testid="start-over-btn"
      >
        <svg
          width="1em"
          height="1em"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <polyline points="23 4 23 10 17 10" />
          <polyline points="1 20 1 14 7 14" />
          <path
            d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"
          />
        </svg>
        Start over
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted } from "vue";
import { useRouter } from "vue-router";
import {
  useFilesStore,
  useProcessingStore,
  useSettingsStore,
  useSyncStore,
} from "../stores";
import { useSeo } from "../composables/useSeo";
import { shouldAvoidInlineResultPreview } from "../modules/videoProcessing/deviceProfile";
import { useExportJob } from "../composables/useExportJob";
import FileInfo from "../components/FileInfo.vue";

// SEO
useSeo({
  title: "Download Result",
  description:
    "Download your video with telemetry overlay. Share your sports achievements with professional-looking visualizations.",
});

const router = useRouter();
const filesStore = useFilesStore();
const processingStore = useProcessingStore();
const settingsStore = useSettingsStore();
const syncStore = useSyncStore();
const avoidInlinePreview = shouldAvoidInlineResultPreview();

const resultSize = computed(() => {
  const size = processingStore.resultBlob?.size ?? 0;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024)
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
});

const showInlinePreview = computed(
  () => Boolean(processingStore.resultUrl) && !avoidInlinePreview
);

const exportJob = useExportJob();

/** Job-bound agent download exists only for the owned, ready job. */
const agentJobId = computed(() => {
  const jobId = exportJob.currentJobId();
  // Read the reactive phase so the anchor appears when a mounted view
  // observes the job finishing, not only when the job was already ready.
  const phase = exportJob.currentPhase;
  if (!jobId || phase !== "ready") return null;
  const status = exportJob.inspect(jobId);
  return status.ok && status.phase === "ready" ? jobId : null;
});

const agentDownloadHref = computed(() => {
  const jobId = agentJobId.value;
  if (!jobId) return null;
  if (exportJob.agentDownloadJobId === jobId && exportJob.agentDownloadUrl) {
    return exportJob.agentDownloadUrl;
  }
  return processingStore.resultUrl;
});

onMounted(async () => {
  // Restore persisted result if navigating directly to result page
  if (!processingStore.hasResult) {
    await processingStore.restorePersistedResult();
  }
  if (!processingStore.hasResult) {
    router.push("/");
  }
});

async function downloadResult(): Promise<void> {
  if (!processingStore.resultBlob) return;

  const originalName = filesStore.videoMeta?.fileName ?? "video";
  const baseName = originalName.replace(/\.[^.]+$/, "");
  const fileName = `${baseName}_overlay.mp4`;

  const blob = processingStore.resultBlob;

  // iOS Safari workaround: use showSaveFilePicker if available,
  // otherwise fall back to link click for blob URLs
  if ("showSaveFilePicker" in window) {
    try {
      const handle = await (window as any).showSaveFilePicker({
        suggestedName: fileName,
        types: [
          {
            description: "MP4 Video",
            accept: { "video/mp4": [".mp4"] },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return;
    } catch (err) {
      // User cancelled or API not supported, fall through to link click
      if ((err as Error).name === "AbortError") return;
    }
  }

  // Fallback: create blob URL and trigger download via link click
  const resultUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = resultUrl;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Revoke after a short delay to allow download to start
  setTimeout(() => URL.revokeObjectURL(resultUrl), 1000);
}

function startOver(): void {
  exportJob.invalidate();
  filesStore.reset();
  syncStore.reset();
  processingStore.reset();
  settingsStore.reset();
  router.push("/");
}
</script>

<style scoped>
.result-view {
  max-width: 700px;
  margin: 0 auto;
  padding: 2rem 1rem;
}

.result-view__header {
  text-align: center;
  margin-bottom: 2rem;
}

.result-view__header h2 {
  font-size: 1.8rem;
  margin: 0 0 0.5rem;
  color: var(--color-text, #fff);
}

.result-view__subtitle {
  color: var(--color-text-secondary, #aaa);
  font-size: 1rem;
  margin: 0;
}

.result-view__preview {
  border-radius: 12px;
  overflow: hidden;
  margin-bottom: 1.5rem;
  background: var(--color-bg);
}

.result-view__video {
  width: 100%;
  display: block;
}

.result-view__preview-hint {
  margin: 0 0 1.5rem;
  padding: 1rem 1.25rem;
  border-radius: 12px;
  background: var(--color-bg-secondary, #1a1a1a);
  color: var(--color-text-secondary, #aaa);
  line-height: 1.5;
}

.result-view__info {
  background: var(--color-bg-secondary, #1a1a1a);
  border-radius: 12px;
  padding: 1rem 1.25rem;
  margin-bottom: 1.5rem;
}

.result-view__actions {
  display: flex;
  gap: 1rem;
  justify-content: center;
  flex-wrap: wrap;
}

.result-view__btn {
  padding: 0.75rem 2rem;
  border: 1px solid var(--color-border, #404040);
  background: transparent;
  color: var(--color-text, #fff);
  border-radius: 8px;
  font-size: 1rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s;
}

.result-view__btn:hover {
  background: var(--color-bg-hover, #333);
}

.result-view__btn:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

.result-view__btn--primary {
  background: var(--color-success, #4caf50);
  border-color: var(--color-success, #4caf50);
  color: white;
}

.result-view__btn--primary:hover {
  background: var(--color-success);
  opacity: 0.85;
  transform: translateY(-1px);
}

.result-view__btn--agent {
  text-decoration: none;
  display: inline-flex;
  align-items: center;
}

@media (max-width: 640px) {
  .result-view {
    padding: 1.5rem 0.75rem;
  }

  .result-view__header h2 {
    font-size: 1.5rem;
  }

  .result-view__actions {
    flex-direction: column;
  }

  .result-view__btn {
    width: 100%;
    min-height: 48px;
  }

  .result-view__info {
    padding: 0.75rem 1rem;
  }
}
</style>
