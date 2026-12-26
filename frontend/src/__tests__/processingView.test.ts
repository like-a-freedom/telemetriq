/// <reference path="../../env.d.ts" />
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

const push = vi.fn();

const { mockWakeLock, processorControl } = vi.hoisted(() => {
  const isActive = { value: false };
  return {
    mockWakeLock: {
      isSupported: true,
      isActive,
      request: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
      ensureVisibilityListener: vi.fn(),
    },
    processorControl: {
      pending: null as Promise<Blob> | null,
      resolve: null as null | ((blob: Blob) => void),
      cancel: null as null | (() => void),
    },
  };
});

vi.mock("vue-router", () => ({
  useRouter: () => ({ push }),
}));

vi.mock("../router", () => ({
  default: {
    push: vi.fn(() => Promise.resolve(undefined)),
    currentRoute: { value: { name: "processing" } },
  },
}));

vi.mock("../composables/useSeo", () => ({ useSeo: () => {} }));
vi.mock("../composables/useWakeLock", () => ({
  useWakeLock: () => mockWakeLock,
}));
vi.mock("../modules/videoProcessor", () => ({
  VideoProcessor: class MockVideoProcessor {
    cancel(): void {
      processorControl.cancel?.();
    }
    async process(): Promise<Blob> {
      if (processorControl.pending) return processorControl.pending;
      return new Blob(["processed-video"], { type: "video/mp4" });
    }
  },
}));
vi.mock("../modules/webgpu", () => ({
  getWebGPUStatus: () => ({
    supported: false,
    enabled: false,
    available: false,
  }),
  toggleWebGPU: () => {},
}));
vi.mock("../modules/telemetryCore", () => ({
  buildTelemetryTimeline: () => [],
}));

import ProcessingView from "../views/ProcessingView.vue";
import { useExportJob } from "../composables/useExportJob";
import { useFilesStore } from "../stores/filesStore";
import { useProcessingStore } from "../stores/processingStore";

describe("ProcessingView", () => {
  beforeEach(() => {
    push.mockReset();
    mockWakeLock.request.mockReset();
    mockWakeLock.release.mockReset();
    mockWakeLock.ensureVisibilityListener.mockReset();
    mockWakeLock.isActive.value = false;
    processorControl.pending = null;
    processorControl.resolve = null;
    processorControl.cancel = null;
    setActivePinia(createPinia());
  });

  describe("recovery flow", () => {
    it("redirects to result when a processed result was restored after reload", () => {
      const filesStore = useFilesStore();
      filesStore.reset();

      const processingStore = useProcessingStore();
      processingStore.setResult(
        new Blob(["processed-video"], { type: "video/mp4" }),
      );

      mount(ProcessingView, {
        global: {
          stubs: {
            ProgressBar: true,
          },
        },
      });

      expect(push).toHaveBeenCalledWith("/result");
      expect(push).not.toHaveBeenCalledWith("/");
    });

    it("redirects to upload when neither source files nor processed result exist", async () => {
      const filesStore = useFilesStore();
      filesStore.reset();

      const processingStore = useProcessingStore();
      processingStore.reset();

      mount(ProcessingView, {
        global: {
          stubs: {
            ProgressBar: true,
          },
        },
      });

      await flushPromises();

      expect(push).toHaveBeenCalledWith("/");
    });
  });

  describe("smarter guard: stale result + new files", () => {
    function setupFilesReady(): void {
      const filesStore = useFilesStore();
      filesStore.videoMeta = {
        duration: 60,
        fps: 30,
        width: 1920,
        height: 1080,
        codec: "avc1",
        fileSize: 1_000_000,
        fileName: "test.mp4",
      };
      filesStore.videoFile = new File([""], "test.mp4", { type: "video/mp4" });
      filesStore.gpxData = {
        name: "test",
        points: [
          {
            lat: 55.0,
            lon: 37.0,
            time: new Date("2024-01-15T10:00:00Z"),
          },
        ],
        metadata: { creator: "test" },
      };
      filesStore.gpxFile = new File([""], "test.gpx", {
        type: "application/gpx+xml",
      });
    }

    it("does not start a new export if recovery finishes after unmount", async () => {
      setupFilesReady();
      const wrapper = mount(ProcessingView, { global: { stubs: { ProgressBar: true } } });
      wrapper.unmount();
      await flushPromises();
      expect(useExportJob().hasCurrentJob()).toBe(false);
    });

    it("cancels the queued result redirect when the agent leaves first", async () => {
      vi.useFakeTimers();
      try {
        setupFilesReady();
        const wrapper = mount(ProcessingView, { global: { stubs: { ProgressBar: true } } });
        await flushPromises();
        expect(useExportJob().currentPhase).toBe("ready");
        wrapper.unmount();
        await vi.advanceTimersByTimeAsync(1600);
        expect(push).not.toHaveBeenCalledWith("/result");
      } finally {
        vi.useRealTimers();
      }
    });

    it("should reset stale result and NOT redirect when files are ready", () => {
      const processingStore = useProcessingStore();
      processingStore.setResult(
        new Blob(["old-result"], { type: "video/mp4" }),
      );
      expect(processingStore.hasResult).toBe(true);

      setupFilesReady();

      mount(ProcessingView, {
        global: {
          stubs: {
            ProgressBar: true,
          },
        },
      });

      expect(push).not.toHaveBeenCalledWith("/result");
      expect(push).not.toHaveBeenCalledWith("/");
      expect(processingStore.hasResult).toBe(false);
    });

    it("should start and complete processing (mock resolves immediately) when stale result is cleared", async () => {
      const processingStore = useProcessingStore();
      processingStore.setResult(
        new Blob(["old-result"], { type: "video/mp4" }),
      );

      setupFilesReady();

      mount(ProcessingView, {
        global: {
          stubs: {
            ProgressBar: true,
          },
        },
      });

      // The mock VideoProcessor returns a blob immediately, so processing starts
      // and completes in the same microtask cycle
      await flushPromises();

      // Stale result was cleared and new result produced
      expect(processingStore.hasResult).toBe(true);
      // Processing is no longer active (completed)
      expect(processingStore.isProcessing).toBe(false);
      // Wake lock was requested and released
      expect(mockWakeLock.request).toHaveBeenCalled();
      expect(mockWakeLock.release).toHaveBeenCalled();
      // No redirect occurred — smart guard prevented stale-result redirect
      expect(push).not.toHaveBeenCalled();
    });
  });

  describe("wake lock integration", () => {
    function setupFilesReady(): void {
      const filesStore = useFilesStore();
      filesStore.videoMeta = {
        duration: 60,
        fps: 30,
        width: 1920,
        height: 1080,
        codec: "avc1",
        fileSize: 1_000_000,
        fileName: "test.mp4",
      };
      filesStore.videoFile = new File([""], "test.mp4", { type: "video/mp4" });
      filesStore.gpxData = {
        name: "test",
        points: [
          {
            lat: 55.0,
            lon: 37.0,
            time: new Date("2024-01-15T10:00:00Z"),
          },
        ],
        metadata: { creator: "test" },
      };
      filesStore.gpxFile = new File([""], "test.gpx", {
        type: "application/gpx+xml",
      });
    }

    it("should request wake lock when processing starts", async () => {
      setupFilesReady();

      mount(ProcessingView, {
        global: {
          stubs: {
            ProgressBar: true,
          },
        },
      });

      await flushPromises();

      expect(mockWakeLock.request).toHaveBeenCalled();
    });

    it("should register visibility listener on mount", async () => {
      setupFilesReady();

      mount(ProcessingView, {
        global: {
          stubs: {
            ProgressBar: true,
          },
        },
      });

      await flushPromises();
      expect(mockWakeLock.ensureVisibilityListener).toHaveBeenCalled();
    });

    it("should release wake lock when processing completes", async () => {
      setupFilesReady();

      mount(ProcessingView, {
        global: {
          stubs: {
            ProgressBar: true,
          },
        },
      });

      await flushPromises();

      expect(mockWakeLock.release).toHaveBeenCalled();
    });
  });

  describe("cancellation from another caller", () => {
    function setupReadyFiles(): void {
      const filesStore = useFilesStore();
      filesStore.videoMeta = {
        duration: 60,
        fps: 30,
        width: 1920,
        height: 1080,
        codec: "avc1",
        fileSize: 1_000_000,
        fileName: "test.mp4",
      };
      filesStore.videoFile = new File([""], "test.mp4", { type: "video/mp4" });
      filesStore.gpxData = {
        name: "test",
        points: [
          { lat: 55.0, lon: 37.0, time: new Date("2024-01-15T10:00:00Z") },
        ],
        metadata: { creator: "test" },
      };
      filesStore.gpxFile = new File([""], "test.gpx", {
        type: "application/gpx+xml",
      });
    }

    function startPendingJob(): string {
      const exportJob = useExportJob();
      const snapshot = exportJob.snapshotFromCurrentStores();
      if (!snapshot) throw new Error("expected a snapshot");
      processorControl.pending = new Promise<Blob>((_resolve, reject) => {
        processorControl.resolve = _resolve;
        processorControl.cancel = () => reject(new Error("cancelled"));
      });
      const receipt = exportJob.start(snapshot, {
        requestId: "view-cancel",
        allowPartial: false,
        allowSyncWarning: false,
        allowMissing: false,
      });
      if (!receipt.ok) throw new Error("expected a job receipt");
      return receipt.jobId;
    }

    it("returns to preview when an active job is cancelled by a tool", async () => {
      setupReadyFiles();
      const jobId = startPendingJob();
      mount(ProcessingView, {
        global: { stubs: { ProgressBar: true } },
      });
      await flushPromises();

      expect(useExportJob().cancel(jobId)).toMatchObject({ ok: true, phase: "cancelling" });
      await flushPromises();
      await flushPromises();

      expect(push).toHaveBeenCalledWith("/preview");
    });

    it("returns to preview when mounting an already cancelled job", async () => {
      setupReadyFiles();
      const jobId = startPendingJob();
      const exportJob = useExportJob();
      expect(exportJob.cancel(jobId)).toMatchObject({ ok: true, phase: "cancelling" });

      mount(ProcessingView, {
        global: { stubs: { ProgressBar: true } },
      });
      await flushPromises();
      await flushPromises();

      expect(push).toHaveBeenCalledWith("/preview");
    });

    it("does not redirect when the user cancels with the view button", async () => {
      setupReadyFiles();
      startPendingJob();
      const wrapper = mount(ProcessingView, {
        global: { stubs: { ProgressBar: true } },
      });
      await flushPromises();

      await wrapper.get('[data-testid="cancel-btn"]').trigger("click");
      await flushPromises();
      await flushPromises();

      expect(push.mock.calls.filter(([path]) => path === "/preview")).toHaveLength(1);
    });

    it("waits for the job to become ready before auto-redirecting to the result", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      const processingStore = useProcessingStore();
      const exportJob = useExportJob();
      try {
        setupReadyFiles();
        startPendingJob();
        let releaseFinalize!: () => void;
        const finalizeGate = new Promise<void>((resolve) => {
          releaseFinalize = resolve;
        });
        vi.spyOn(processingStore, "finalizeResult").mockImplementation(
          async (blob, shouldPublish) => {
            if (shouldPublish && !shouldPublish()) return;
            processingStore.setResult(blob);
            await finalizeGate;
          },
        );

        const wrapper = mount(ProcessingView, {
          global: { stubs: { ProgressBar: true } },
        });
        await flushPromises();

        processorControl.resolve!(new Blob(["processed-video"], { type: "video/mp4" }));
        await flushPromises();
        expect(processingStore.isComplete).toBe(true);
        expect(exportJob.currentPhase).toBe("finalizing");

        await vi.advanceTimersByTimeAsync(2000);
        expect(push).not.toHaveBeenCalledWith("/result");

        releaseFinalize();
        await flushPromises();
        expect(exportJob.currentPhase).toBe("ready");

        await vi.advanceTimersByTimeAsync(1500);
        await flushPromises();
        expect(push).toHaveBeenCalledWith("/result");
        wrapper.unmount();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
