import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import type { GpxData, VideoMeta, FileValidation } from '../core/types';
import { validateGpxFile, readAndParseGpx } from '../modules/gpxParser';
import {
    validateVideoFile,
    extractVideoMeta,
    WARN_DURATION_SECONDS,
} from '../modules/fileValidation';
import { formatErrorMessage } from './storeUtils';

export type FileSlotStatus = 'empty' | 'loading' | 'valid' | 'invalid';

interface LoadFileConfig<F extends File, T> {
    file: F;
    validate: (file: F) => FileValidation;
    parse: (file: F) => Promise<T>;
    onSuccess: (file: F, result: T) => void;
    onError: () => void;
    setLoading: (value: boolean) => void;
    setError: (error: string | null) => void;
    setValidation: (validation: FileValidation | null) => void;
    /** False once a newer selection, removal, or reset superseded this load. */
    isCurrent: () => boolean;
}

async function loadFile<F extends File, T>({
    file,
    validate,
    parse,
    onSuccess,
    onError,
    setLoading,
    setError,
    setValidation,
    isCurrent,
}: LoadFileConfig<F, T>): Promise<void> {
    setError(null);
    setLoading(true);

    try {
        const validation = validate(file);
        if (!isCurrent()) return;
        setValidation(validation);

        if (!validation.valid) {
            setError(validation.errors.join('; '));
            onError();
            return;
        }

        const result = await parse(file);
        if (!isCurrent()) return;
        onSuccess(file, result);
    } catch (err) {
        if (!isCurrent()) return;
        setError(formatErrorMessage(err));
        onError();
    } finally {
        if (isCurrent()) {
            setLoading(false);
        }
    }
}

function enhanceVideoValidation(
    meta: VideoMeta,
    validation: FileValidation | null,
): FileValidation {
    const warnings = [...(validation?.warnings ?? [])];

    if (meta.duration > WARN_DURATION_SECONDS) {
        warnings.push(
            `Video is longer than 30 minutes (${Math.round(meta.duration / 60)} min). Processing may take a long time.`,
        );
    }

    return { valid: true, errors: [], warnings };
}

export const useFilesStore = defineStore('files', () => {
    // State
    const videoFile = ref<File | null>(null);
    const gpxFile = ref<File | null>(null);
    const videoMeta = ref<VideoMeta | null>(null);
    const gpxData = ref<GpxData | null>(null);
    const videoValidation = ref<FileValidation | null>(null);
    const gpxValidation = ref<FileValidation | null>(null);
    const isLoadingVideo = ref(false);
    const isLoadingGpx = ref(false);
    const error = ref<string | null>(null);
    const videoError = ref<string | null>(null);
    const gpxError = ref<string | null>(null);

    // One generation per slot: a newer selection, removal, or reset
    // supersedes any in-flight parse so it can never resurrect old media.
    let videoGeneration = 0;
    let gpxGeneration = 0;

    // Computed
    const hasVideo = computed(() => videoFile.value !== null && videoMeta.value !== null);
    const hasGpx = computed(() => gpxFile.value !== null && gpxData.value !== null);
    const isReady = computed(() => hasVideo.value && hasGpx.value);

    function slotStatus(
        loading: boolean,
        valid: boolean,
        slotError: string | null,
    ): FileSlotStatus {
        if (loading) return 'loading';
        if (valid) return 'valid';
        if (slotError !== null) return 'invalid';
        return 'empty';
    }

    const videoFileStatus = computed(() =>
        slotStatus(isLoadingVideo.value, hasVideo.value, videoError.value),
    );
    const gpxFileStatus = computed(() =>
        slotStatus(isLoadingGpx.value, hasGpx.value, gpxError.value),
    );

    // Actions
    async function setVideoFile(file: File): Promise<void> {
        videoGeneration += 1;
        const generation = videoGeneration;
        // Invalidate any previous pair member immediately: a failed
        // replacement must not leave the old file usable.
        videoFile.value = null;
        videoMeta.value = null;
        videoValidation.value = null;

        await loadFile<File, VideoMeta>({
            file,
            validate: validateVideoFile,
            parse: extractVideoMeta,
            onSuccess: (file, meta) => {
                videoFile.value = file;
                videoMeta.value = meta;
                videoValidation.value = enhanceVideoValidation(meta, videoValidation.value);
            },
            onError: () => {
                videoFile.value = null;
                videoMeta.value = null;
            },
            setLoading: (v) => { isLoadingVideo.value = v; },
            setError: (e) => {
                error.value = e;
                videoError.value = e;
            },
            setValidation: (v) => { videoValidation.value = v; },
            isCurrent: () => generation === videoGeneration,
        });
    }

    async function setGpxFile(file: File): Promise<void> {
        gpxGeneration += 1;
        const generation = gpxGeneration;
        gpxFile.value = null;
        gpxData.value = null;
        gpxValidation.value = null;

        await loadFile<File, GpxData>({
            file,
            validate: validateGpxFile,
            parse: readAndParseGpx,
            onSuccess: (file, data) => {
                gpxFile.value = file;
                gpxData.value = data;
            },
            onError: () => {
                gpxFile.value = null;
                gpxData.value = null;
            },
            setLoading: (v) => { isLoadingGpx.value = v; },
            setError: (e) => {
                error.value = e;
                gpxError.value = e;
            },
            setValidation: (v) => { gpxValidation.value = v; },
            isCurrent: () => generation === gpxGeneration,
        });
    }

    function removeVideo(): void {
        videoGeneration += 1;
        videoFile.value = null;
        videoMeta.value = null;
        videoValidation.value = null;
        videoError.value = null;
        isLoadingVideo.value = false;
    }

    function removeGpx(): void {
        gpxGeneration += 1;
        gpxFile.value = null;
        gpxData.value = null;
        gpxValidation.value = null;
        gpxError.value = null;
        isLoadingGpx.value = false;
    }

    function reset(): void {
        videoGeneration += 1;
        gpxGeneration += 1;
        videoFile.value = null;
        gpxFile.value = null;
        videoMeta.value = null;
        gpxData.value = null;
        videoValidation.value = null;
        gpxValidation.value = null;
        isLoadingVideo.value = false;
        isLoadingGpx.value = false;
        error.value = null;
        videoError.value = null;
        gpxError.value = null;
    }

    return {
        videoFile,
        gpxFile,
        videoMeta,
        gpxData,
        videoValidation,
        gpxValidation,
        isLoadingVideo,
        isLoadingGpx,
        error,
        videoError,
        gpxError,
        videoFileStatus,
        gpxFileStatus,
        hasVideo,
        hasGpx,
        isReady,
        setVideoFile,
        setGpxFile,
        removeVideo,
        removeGpx,
        reset,
    };
});
