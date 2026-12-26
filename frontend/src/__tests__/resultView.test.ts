/// <reference path="../../env.d.ts" />
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

const push = vi.fn();

vi.mock("vue-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vue-router")>();
  return { ...actual, useRouter: () => ({ push }) };
});
vi.mock("../composables/useSeo", () => ({ useSeo: () => { } }));

const processorInstances = vi.hoisted(() => {
  const instances: Array<{
    deferred: { resolve: (b: Blob) => void; reject: (e: unknown) => void };
  }> = [];
  return { instances };
});

function makeDeferred() {
  let resolve!: (v: Blob) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<Blob>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

vi.mock("../modules/videoProcessor", () => ({
  VideoProcessor: class MockVideoProcessor {
    deferred = makeDeferred();
    constructor() {
      processorInstances.instances.push(this);
    }
    process(): Promise<Blob> {
      return this.deferred.promise;
    }
    cancel(): void {
      this.deferred.reject(new Error("cancelled"));
    }
    pause(): void {}
    resume(): void {}
  },
}));

vi.mock("../modules/videoProcessing/workerRunner", () => ({
  canUseVideoProcessingWorker: () => false,
  WorkerVideoProcessor: class {
    constructor() {
      throw new Error("worker not used in tests");
    }
  },
}));

vi.mock("../router", () => ({
  default: {
    push: () => Promise.resolve(undefined),
    currentRoute: { value: { name: "processing" } },
  },
}));

// In-memory IndexedDB stub for BrowserFileSystem mock
const persistedFiles = new Map<string, Blob>();
const indexedDbStub = {} as IDBFactory;

vi.mock("../modules/fileSystem", () => ({
  BrowserFileSystem: class {
    async writeFile(key: string, data: Blob): Promise<void> {
      persistedFiles.set(key, data);
    }

    async readFile(key: string): Promise<Blob | null> {
      return persistedFiles.get(key) ?? null;
    }

    async deleteFile(key: string): Promise<void> {
      persistedFiles.delete(key);
    }

    async listFiles(): Promise<string[]> {
      return [...persistedFiles.keys()];
    }
  },
}));

import ResultView from "../views/ResultView.vue";
import * as browserCapabilities from "../modules/videoProcessing/deviceProfile";
import { useFilesStore } from "../stores/filesStore";
import { useProcessingStore } from "../stores/processingStore";
import { useSettingsStore } from "../stores/settingsStore";
import { useSyncStore } from "../stores/syncStore";
import { useExportJob } from "../composables/useExportJob";
import { createProjectSession } from "../modules/webmcp/project";
import { useProjectPreview } from "../composables/useProjectPreview";
import { createRouter, createMemoryHistory } from "vue-router";

const tick = () => new Promise((r) => setTimeout(r, 0));
async function flush(times = 5) {
  for (let i = 0; i < times; i += 1) await tick();
}

function seedReadyFiles() {
  const files = useFilesStore();
  files.videoFile = new File(["x"], "video.mp4");
  files.videoMeta = {
    duration: 60, width: 640, height: 360, fps: 30, codec: "avc1",
    fileSize: 1000, fileName: "video.mp4",
  } as never;
  files.gpxFile = new File(["<gpx/>"], "track.gpx");
  files.gpxData = {
    name: "T",
    points: [
      { lat: 0, lon: 0, time: new Date(0) },
      { lat: 0.001, lon: 0, time: new Date(60_000) },
    ],
    metadata: {},
  };
  useSyncStore().setManualOffset(0);
}

describe("ResultView", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    push.mockReset();
    vi.spyOn(browserCapabilities, "shouldAvoidInlineResultPreview").mockReturnValue(false);
    persistedFiles.clear();
    vi.stubGlobal("indexedDB", indexedDbStub);
    setActivePinia(createPinia());
  });

  describe("result restoration", () => {
    it("does not redirect when result blob already exists in store", async () => {
      const processingStore = useProcessingStore();
      processingStore.setResult(
        new Blob(["processed-video"], { type: "video/mp4" }),
      );

      mount(ResultView, {
        global: { stubs: { FileInfo: true } },
      });

      await flushPromises();

      expect(push).not.toHaveBeenCalled();
    });

    it("redirects to home when no result and no persisted blob in IndexedDB", async () => {
      const processingStore = useProcessingStore();
      processingStore.reset();

      mount(ResultView, {
        global: { stubs: { FileInfo: true } },
      });

      await flushPromises();

      expect(push).toHaveBeenCalledWith("/");
    });

    it("restores result from IndexedDB when blob is missing from memory but persisted", async () => {
      const processingStore = useProcessingStore();
      const resultBlob = new Blob(["persisted-result"], {
        type: "video/mp4",
      });

      // Simulate persist like finalizeResult does
      processingStore.startProcessing(24);
      await processingStore.finalizeResult(resultBlob);

      // Simulate page reload: reset Pinia store
      setActivePinia(createPinia());
      const freshStore = useProcessingStore();

      // Blob should not be in memory yet
      expect(freshStore.hasResult).toBe(false);

      mount(ResultView, {
        global: { stubs: { FileInfo: true } },
      });

      await flushPromises();

      // Should have restored from IndexedDB and not redirected
      expect(push).not.toHaveBeenCalled();
      expect(freshStore.hasResult).toBe(true);
      expect(freshStore.resultBlob).not.toBeNull();
    });
  });

  describe("downloadResult", () => {
    it("uses showSaveFilePicker when available and writes blob", async () => {
      const processingStore = useProcessingStore();
      processingStore.finalizeResult(
        new Blob(["processed-video"], { type: "video/mp4" }),
      );

      const filesStore = useFilesStore();
      // Mock videoMeta for filename
      (filesStore as any).videoMeta = { fileName: "test.mp4" };

      const mockWritable = {
        write: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      };
      const mockHandle = {
        createWritable: vi.fn().mockResolvedValue(mockWritable),
      };
      const mockShowSaveFilePicker = vi.fn().mockResolvedValue(mockHandle);

      // Inject showSaveFilePicker into window
      (window as any).showSaveFilePicker = mockShowSaveFilePicker;

      const wrapper = mount(ResultView, {
        global: { stubs: { FileInfo: true } },
      });

      await flushPromises();

      const downloadBtn = wrapper.find('[data-testid="download-btn"]');
      await downloadBtn.trigger("click");
      await flushPromises();

      expect(mockShowSaveFilePicker).toHaveBeenCalledWith(
        expect.objectContaining({
          suggestedName: "test_overlay.mp4",
          types: [
            {
              description: "MP4 Video",
              accept: { "video/mp4": [".mp4"] },
            },
          ],
        }),
      );
      expect(mockHandle.createWritable).toHaveBeenCalled();
      expect(mockWritable.write).toHaveBeenCalledWith(expect.any(Blob));
      expect(mockWritable.close).toHaveBeenCalled();

      delete (window as any).showSaveFilePicker;
    });

    it("falls back to link click when showSaveFilePicker throws non-AbortError", async () => {
      const processingStore = useProcessingStore();
      await processingStore.finalizeResult(
        new Blob(["processed-video"], { type: "video/mp4" }),
      );

      const filesStore = useFilesStore();
      (filesStore as any).videoMeta = { fileName: "test.mp4" };

      const mockedClick = vi.fn();
      const originalCreateElement = document.createElement.bind(document);
      const createElementSpy = vi
        .spyOn(document, "createElement")
        .mockImplementation((tag: string, _options?: any) => {
          const el = originalCreateElement(tag);
          if (tag === "a") {
            // Override click to prevent navigation
            Object.defineProperty(el, "click", {
              value: mockedClick,
              writable: false,
            });
          }
          return el;
        });

      // showSaveFilePicker throws a non-AbortError
      const mockShowSaveFilePicker = vi
        .fn()
        .mockRejectedValue(new Error("Not supported"));
      (window as any).showSaveFilePicker = mockShowSaveFilePicker;

      const wrapper = mount(ResultView, {
        global: { stubs: { FileInfo: true } },
      });

      await flushPromises();

      const downloadBtn = wrapper.find('[data-testid="download-btn"]');
      await downloadBtn.trigger("click");
      await flushPromises();

      expect(mockShowSaveFilePicker).toHaveBeenCalled();
      // Fallback: link was clicked
      expect(mockedClick).toHaveBeenCalled();

      createElementSpy.mockRestore();
      delete (window as any).showSaveFilePicker;
    });

    it("aborts silently when user cancels showSaveFilePicker (AbortError)", async () => {
      const processingStore = useProcessingStore();
      await processingStore.finalizeResult(
        new Blob(["processed-video"], { type: "video/mp4" }),
      );

      const filesStore = useFilesStore();
      (filesStore as any).videoMeta = { fileName: "test.mp4" };

      const mockedClick = vi.fn();
      const originalCreateElement = document.createElement.bind(document);
      const createElementSpy = vi
        .spyOn(document, "createElement")
        .mockImplementation((tag: string, _options?: any) => {
          const el = originalCreateElement(tag);
          if (tag === "a") {
            Object.defineProperty(el, "click", {
              value: mockedClick,
              writable: false,
            });
          }
          return el;
        });

      const abortError = new Error("User cancelled");
      abortError.name = "AbortError";
      const mockShowSaveFilePicker = vi.fn().mockRejectedValue(abortError);
      (window as any).showSaveFilePicker = mockShowSaveFilePicker;

      const wrapper = mount(ResultView, {
        global: { stubs: { FileInfo: true } },
      });

      await flushPromises();

      const downloadBtn = wrapper.find('[data-testid="download-btn"]');
      await downloadBtn.trigger("click");
      await flushPromises();

      expect(mockShowSaveFilePicker).toHaveBeenCalled();
      // Fallback should NOT be called on AbortError
      expect(mockedClick).not.toHaveBeenCalled();

      createElementSpy.mockRestore();
      delete (window as any).showSaveFilePicker;
    });

    it("generates correct filename from videoMeta", async () => {
      const processingStore = useProcessingStore();
      await processingStore.finalizeResult(
        new Blob(["processed-video"], { type: "video/mp4" }),
      );

      const filesStore = useFilesStore();
      (filesStore as any).videoMeta = {
        fileName: "my_run_2024.mp4",
      };

      const mockShowSaveFilePicker = vi.fn().mockResolvedValue({
        createWritable: vi.fn().mockResolvedValue({
          write: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
        }),
      });
      (window as any).showSaveFilePicker = mockShowSaveFilePicker;

      const wrapper = mount(ResultView, {
        global: { stubs: { FileInfo: true } },
      });

      await flushPromises();

      const downloadBtn = wrapper.find('[data-testid="download-btn"]');
      await downloadBtn.trigger("click");
      await flushPromises();

      expect(mockShowSaveFilePicker).toHaveBeenCalledWith(
        expect.objectContaining({
          suggestedName: "my_run_2024_overlay.mp4",
        }),
      );

      delete (window as any).showSaveFilePicker;
    });

    it('uses fallback "video" when videoMeta has no fileName', async () => {
      const processingStore = useProcessingStore();
      await processingStore.finalizeResult(
        new Blob(["processed-video"], { type: "video/mp4" }),
      );

      // videoMeta without fileName
      (useFilesStore() as any).videoMeta = {};

      const mockShowSaveFilePicker = vi.fn().mockResolvedValue({
        createWritable: vi.fn().mockResolvedValue({
          write: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
        }),
      });
      (window as any).showSaveFilePicker = mockShowSaveFilePicker;

      const wrapper = mount(ResultView, {
        global: { stubs: { FileInfo: true } },
      });

      await flushPromises();

      const downloadBtn = wrapper.find('[data-testid="download-btn"]');
      await downloadBtn.trigger("click");
      await flushPromises();

      expect(mockShowSaveFilePicker).toHaveBeenCalledWith(
        expect.objectContaining({
          suggestedName: "video_overlay.mp4",
        }),
      );

      delete (window as any).showSaveFilePicker;
    });
  });

  describe("startOver", () => {
    it("resets all stores and redirects to home", async () => {
      const processingStore = useProcessingStore();
      await processingStore.finalizeResult(
        new Blob(["processed-video"], { type: "video/mp4" }),
      );

      const filesStore = useFilesStore();
      const syncStore = useSyncStore();
      const settingsStore = useSettingsStore();

      const filesResetSpy = vi.spyOn(filesStore, "reset");
      const syncResetSpy = vi.spyOn(syncStore, "reset");
      const procResetSpy = vi.spyOn(processingStore, "reset");
      const settingsResetSpy = vi.spyOn(settingsStore, "reset");

      const wrapper = mount(ResultView, {
        global: { stubs: { FileInfo: true } },
      });

      await flushPromises();

      const startOverBtn = wrapper.find('[data-testid="start-over-btn"]');
      await startOverBtn.trigger("click");

      expect(filesResetSpy).toHaveBeenCalled();
      expect(syncResetSpy).toHaveBeenCalled();
      expect(procResetSpy).toHaveBeenCalled();
      expect(settingsResetSpy).toHaveBeenCalled();
      expect(push).toHaveBeenCalledWith("/");
    });
  });

  describe("preview visibility", () => {
    it("shows video preview when resultUrl exists and device supports inline preview", async () => {
      const processingStore = useProcessingStore();
      processingStore.setResult(
        new Blob(["processed-video"], { type: "video/mp4" }),
      );

      const wrapper = mount(ResultView, {
        global: { stubs: { FileInfo: true } },
      });

      await flushPromises();

      expect(wrapper.find('[data-testid="result-video"]').exists()).toBe(true);
    });

    it("shows the low-memory hint when preview is disabled even without a blob URL", async () => {
      vi.spyOn(browserCapabilities, "shouldAvoidInlineResultPreview").mockReturnValue(true);

      const processingStore = useProcessingStore();
      processingStore.setResult(
        new Blob(["processed-video"], { type: "video/mp4" }),
      );
      processingStore.resultUrl = null;

      const wrapper = mount(ResultView, {
        global: { stubs: { FileInfo: true } },
      });

      await flushPromises();

      expect(wrapper.find('[data-testid="preview-disabled-hint"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="download-btn"]').exists()).toBe(true);
    });
  });

  describe("agent download delivery", () => {
    beforeEach(() => {
      processorInstances.instances.length = 0;
    });

    async function completeJob(blob: Blob) {
      seedReadyFiles();
      const jobs = useExportJob();
      const receipt = jobs.startFromCurrentStores();
      expect(receipt.ok).toBe(true);
      await flush();
      processorInstances.instances.at(-1)!.deferred.resolve(blob);
      await flush();
      return { jobs, jobId: receipt.ok ? receipt.jobId : "" };
    }

    it("shows only the manual download until a link is requested, then reuses the inline URL", async () => {
      const blob = new Blob(["rendered-video"], { type: "video/mp4" });
      const { jobs, jobId } = await completeJob(blob);
      const processingStore = useProcessingStore();

      const wrapper = mount(ResultView, {
        global: { stubs: { FileInfo: true } },
        attachTo: document.body,
      });
      await flushPromises();

      expect(wrapper.find("[data-agent-download]").exists()).toBe(false);
      expect(processingStore.resultBlob).toBe(blob);
      expect(jobs.prepareDownloadUrl(jobId)).toMatchObject({ url: processingStore.resultUrl });
      await flushPromises();
      const anchor = wrapper.find(`[data-agent-download="${jobId}"]`);
      expect(anchor.exists()).toBe(true);
      expect(anchor.attributes("download")).toBe(`telemetriq-${jobId}.mp4`);
      expect(anchor.attributes("href")).toBe(processingStore.resultUrl);
      wrapper.unmount();
    });

    it("allows preparation once an owned job becomes ready after mount", async () => {
      seedReadyFiles();
      const jobs = useExportJob();
      const receipt = jobs.startFromCurrentStores();
      expect(receipt.ok).toBe(true);
      const jobId = receipt.ok ? receipt.jobId : "";
      await flush();

      const wrapper = mount(ResultView, {
        global: { stubs: { FileInfo: true } },
        attachTo: document.body,
      });
      await flushPromises();
      expect(wrapper.find(`[data-agent-download="${jobId}"]`).exists()).toBe(false);

      processorInstances.instances.at(-1)!.deferred.resolve(
        new Blob(["rendered-video"], { type: "video/mp4" }),
      );
      await flush();
      await flushPromises();

      expect(wrapper.find("[data-agent-download]").exists()).toBe(false);
      jobs.prepareDownloadUrl(jobId);
      await flushPromises();
      const anchor = wrapper.find(`[data-agent-download="${jobId}"]`);
      expect(anchor.exists()).toBe(true);
      expect(anchor.attributes("download")).toBe(`telemetriq-${jobId}.mp4`);
      wrapper.unmount();
    });

    it("prepares the same link repeatedly without invoking the picker", async () => {
      const blob = new Blob(["rendered-video"], { type: "video/mp4" });
      const { jobs, jobId } = await completeJob(blob);
      const picker = vi.fn();
      (window as unknown as Record<string, unknown>).showSaveFilePicker = picker;

      const first = jobs.prepareDownloadUrl(jobId);
      const second = jobs.prepareDownloadUrl(jobId);
      expect(first).toMatchObject({ url: expect.any(String), bytes: blob.size });
      expect(second).toEqual(first);
      expect(picker).not.toHaveBeenCalled();
      delete (window as unknown as Record<string, unknown>).showSaveFilePicker;
    });

    it("never exposes an unowned restored result through agent delivery", async () => {
      const processingStore = useProcessingStore();
      processingStore.setResult(new Blob(["restored"], { type: "video/mp4" }));

      const wrapper = mount(ResultView, {
        global: { stubs: { FileInfo: true } },
      });
      await flushPromises();

      expect(wrapper.find("[data-agent-download]").exists()).toBe(false);
      const jobs = useExportJob();
      expect(jobs.prepareDownloadUrl("anything")).toMatchObject({
        ok: false, code: "JOB_NOT_FOUND",
      });
    });

    it("rejects zero-byte and stale jobs", async () => {
      const { jobs, jobId } = await completeJob(new Blob([], { type: "video/mp4" }));
      expect(jobs.prepareDownloadUrl(jobId)).toMatchObject({
        ok: false, code: "PROCESSING_FAILED",
      });
      // failed inspection carries the code; delivery must not succeed
      expect(jobs.inspect(jobId)).toMatchObject({ phase: "failed" });

      seedReadyFiles();
      const second = jobs.startFromCurrentStores();
      expect(second.ok).toBe(true);
      expect(jobs.prepareDownloadUrl(jobId)).toMatchObject({
        ok: false, code: "JOB_EXPIRED",
      });
    });

    it("creates one owned URL when inline preview is disabled and revokes it once", async () => {
      vi.spyOn(browserCapabilities, "shouldAvoidInlineResultPreview").mockReturnValue(true);
      const createSpy = vi.spyOn(URL, "createObjectURL");
      const revokeSpy = vi.spyOn(URL, "revokeObjectURL");

      const blob = new Blob(["rendered-video"], { type: "video/mp4" });
      const { jobs, jobId } = await completeJob(blob);
      expect(useProcessingStore().resultUrl).toBeNull();

      const prepared = jobs.prepareDownloadUrl(jobId);
      expect(prepared.ok).toBeUndefined();
      const url = (prepared as { url: string }).url;
      const createdForJob = createSpy.mock.calls.length;

      jobs.invalidate();
      jobs.invalidate();
      const revocations = revokeSpy.mock.calls.filter(([u]) => u === url);
      expect(revocations).toHaveLength(1);
      expect(createdForJob).toBeGreaterThan(0);
    });

    it("releases a temporary link on route exit without discarding the MP4", async () => {
      vi.spyOn(browserCapabilities, "shouldAvoidInlineResultPreview").mockReturnValue(true);
      const revoke = vi.spyOn(URL, "revokeObjectURL");
      const { jobs, jobId } = await completeJob(new Blob(["video"]));
      const wrapper = mount(ResultView, { global: { stubs: { FileInfo: true } } });
      jobs.prepareDownloadUrl(jobId);
      const url = jobs.agentDownloadUrl;
      wrapper.unmount();
      expect(revoke).toHaveBeenCalledWith(url);
      expect(jobs.agentDownloadUrl).toBeNull();
      expect(jobs.inspect(jobId)).toMatchObject({ phase: "ready" });
      expect(jobs.prepareDownloadUrl(jobId)).toHaveProperty("url");
    });

    it("session prepare_download navigates and returns the selector receipt", async () => {
      const blob = new Blob(["rendered-video"], { type: "video/mp4" });
      const { jobs, jobId } = await completeJob(blob);

      const wrapper = mount(ResultView, {
        global: { stubs: { FileInfo: true } },
        attachTo: document.body,
      });
      await flushPromises();

      const stub = { render: () => null };
      const memoryRouter = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: "/", name: "upload", component: stub },
          { path: "/preview", name: "preview", component: stub },
          { path: "/processing", name: "processing", component: stub },
          { path: "/result", name: "result", component: stub },
        ],
      });
      await memoryRouter.push("/");
      const session = createProjectSession({
        router: memoryRouter,
        files: useFilesStore(),
        settings: useSettingsStore(),
        sync: useSyncStore(),
        processing: useProcessingStore(),
        preview: useProjectPreview(),
        jobs,
      });

      const unblock = memoryRouter.beforeEach(() => false);
      expect(await session.dispatch("prepare_download", { jobId })).toMatchObject({
        ok: false, code: "RESULT_UNAVAILABLE",
      });
      expect(jobs.agentDownloadUrl).toBeNull();
      unblock();
      const result = await session.dispatch("prepare_download", { jobId });
      expect(result).toEqual({
        ok: true,
        jobId,
        selector: `[data-agent-download="${jobId}"]`,
        bytes: blob.size,
        mime: "video/mp4",
      });
      expect(memoryRouter.currentRoute.value.name).toBe("result");
      expect(document.querySelector(`[data-agent-download="${jobId}"]`)).not.toBeNull();
      wrapper.unmount();
    });
  });
});
