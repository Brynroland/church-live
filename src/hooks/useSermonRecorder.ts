import { useCallback, useEffect, useRef, useState } from 'react';
import {
  RecordingDestination,
  RecordingFormat,
  RecordingItem,
  RecordingMode,
  RecordingResolution,
  RecordingConfiguration,
} from '../types/broadcast';
import { generateId } from '../utils/formatters';
import {
  getRecordingDimensions,
  getRecordingFormatFromMimeType,
} from '../utils/recordingQuality';

export type RecorderStatus = 'idle' | 'recording' | 'paused' | 'saving';

interface UseSermonRecorderOptions {
  getLandscapeCanvas: () => HTMLCanvasElement | null;
  getPortraitCanvas: () => HTMLCanvasElement | null;
  getAudioTrack: () => MediaStreamTrack | null;
  createAudioTrack?: () => { track: MediaStreamTrack; cleanup: () => void } | null;
  onRecordingComplete: (item: RecordingItem) => void;
  defaultTitle: string;
  defaultSpeaker: string;
  videoBitrateKbps?: number;
  audioBitrateKbps?: number;
  recordingMode: RecordingMode;
  recordingResolution: RecordingResolution;
  recordingFormat: RecordingFormat;
  recordingConfig: RecordingConfiguration;
  recordingDestination: RecordingDestination;
  recordingFilePrefix: string;
  folderHandle: FileSystemDirectoryHandle | null;
  folderName: string | null;
  serverSubfolder?: string;
}

interface ActiveTrackRecorder {
  recorder: MediaRecorder;
  stopCapture: () => void;
  chunks: Blob[];
  mimeType: string;
  aspectRatio: '16:9' | '9:16';
  bytes: number;
  audioCleanup: (() => void) | null;
  finalized: boolean;
}

interface RecordedSessionMeta {
  mode: RecordingMode;
  format: RecordingFormat;
  destination: RecordingDestination;
  filePrefix: string;
  title: string;
  speaker: string;
  folderHandle: FileSystemDirectoryHandle | null;
  folderName: string | null;
  serverSubfolder: string;
  durationSeconds: number;
  downloadIndex: number;
  resolution: RecordingResolution;
}

function getPreferredMimeTypes(format: RecordingFormat): string[] {
  if (format === 'mp4') {
    return [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4;codecs=avc1,mp4a.40.2',
      'video/mp4;codecs=h264,aac',
      'video/mp4;codecs=avc1',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
  }
  if (format === 'mkv') {
    return [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4;codecs=avc1,mp4a.40.2',
      'video/mp4;codecs=h264,aac',
      'video/mp4;codecs=avc1',
      'video/mp4',
      'video/x-matroska;codecs=vp9,opus',
      'video/x-matroska;codecs=vp8,opus',
      'video/x-matroska',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
  }
  return [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9',
    'video/webm',
  ];
}

function pickSupportedMimeType(format: RecordingFormat): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const list = getPreferredMimeTypes(format);
  return list.find((type) => {
    try {
      return MediaRecorder.isTypeSupported(type);
    } catch {
      return false;
    }
  }) ?? '';
}

function sanitizeFileBase(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'sanctuary-recording';
}

function buildTimestampStamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(
    d.getHours()
  )}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

function triggerBrowserDownload(blobUrl: string, fileName: string, delayMs = 0) {
  window.setTimeout(() => {
    try {
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = fileName;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      window.setTimeout(() => {
        a.remove();
      }, 250);
    } catch {
      // ignore download cancellation
    }
  }, delayMs);
}

async function writeBlobToFolder(
  handle: FileSystemDirectoryHandle,
  fileName: string,
  blob: Blob
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    // Request write permission if browser supports queryPermission/requestPermission
    const permHandle = handle as unknown as {
      queryPermission?: (opts: { mode: string }) => Promise<string>;
      requestPermission?: (opts: { mode: string }) => Promise<string>;
    };
    if (typeof permHandle.queryPermission === 'function') {
      let state = await permHandle.queryPermission({ mode: 'readwrite' });
      if (state !== 'granted' && typeof permHandle.requestPermission === 'function') {
        state = await permHandle.requestPermission({ mode: 'readwrite' });
      }
      if (state !== 'granted') {
        return { ok: false, error: 'Folder write permission was denied.' };
      }
    }
    const fileHandle = await handle.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to write file to selected folder.',
    };
  }
}

function createMediaRecorderWithFallback(
  stream: MediaStream,
  chosenMime: string,
  videoBitrate: number,
  audioBitrate: number
): MediaRecorder {
  const attempts: MediaRecorderOptions[] = [];
  if (chosenMime) {
    attempts.push({
      mimeType: chosenMime,
      videoBitsPerSecond: videoBitrate,
      audioBitsPerSecond: audioBitrate,
    });
    attempts.push({ mimeType: chosenMime });
  }
  attempts.push({ videoBitsPerSecond: videoBitrate, audioBitsPerSecond: audioBitrate });
  attempts.push({});

  let lastErr: unknown;
  for (const opts of attempts) {
    try {
      return new MediaRecorder(stream, opts);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('MediaRecorder could not be created.');
}

function createRecordingCapture(
  sourceCanvas: HTMLCanvasElement,
  aspectRatio: '16:9' | '9:16',
  resolution: RecordingResolution,
  fps: number
): { stream: MediaStream; stop: () => void } {
  const { width, height } = getRecordingDimensions(resolution, aspectRatio);
  const captureCanvas = document.createElement('canvas');
  captureCanvas.width = width;
  captureCanvas.height = height;
  const context = captureCanvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Could not create the recording video canvas.');

  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  const copyFrame = () => context.drawImage(sourceCanvas, 0, 0, width, height);
  copyFrame();

  const stream = captureCanvas.captureStream(fps);
  let frameRequestId = 0;
  let lastCopyAt = performance.now();
  const copyIntervalMs = 1000 / Math.max(1, fps);
  const drawNextFrame = () => {
    const now = performance.now();
    if (now - lastCopyAt >= copyIntervalMs - 1) {
      copyFrame();
      lastCopyAt = now;
    }
    frameRequestId = window.requestAnimationFrame(drawNextFrame);
  };
  frameRequestId = window.requestAnimationFrame(drawNextFrame);

  return {
    stream,
    stop: () => {
      window.cancelAnimationFrame(frameRequestId);
      stream.getVideoTracks().forEach((track) => track.stop());
    },
  };
}

async function convertBlobFormat(
  blob: Blob,
  targetFormat: RecordingFormat,
  recordingConfig: RecordingConfiguration
): Promise<{ blob: Blob; format: RecordingFormat; mimeType: string; warning?: string }> {
  const actualFormat = getRecordingFormatFromMimeType(blob.type) ?? 'webm';
  if (targetFormat === actualFormat) {
    return { blob, format: actualFormat, mimeType: blob.type || `video/${actualFormat}` };
  }

  try {
    const params = new URLSearchParams({
      format: targetFormat,
      preset: recordingConfig.presetMode,
      encoder: recordingConfig.encoder,
      rateControl: recordingConfig.rateControl,
      bitrate: String(recordingConfig.bitrateKbps),
      quality: String(recordingConfig.qualityLevel),
      targetUsage: recordingConfig.targetUsage,
      profile: recordingConfig.profile,
      keyframeSeconds: String(recordingConfig.keyframeIntervalSeconds),
      latency: recordingConfig.latency,
      bFrames: String(recordingConfig.bFrames),
      audioTrack: String(recordingConfig.audioTrack),
      audioBitrate: String(recordingConfig.audioBitrateKbps),
      resolution: recordingConfig.resolution,
      fps: String(recordingConfig.fps),
    });
    const resp = await fetch(`/api/recordings/convert?${params.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'application/octet-stream' },
      body: blob,
    });
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      const msg =
        typeof data?.error === 'string'
          ? data.error
          : resp.status === 413
          ? 'Recording exceeded the server conversion size limit.'
          : `Server conversion returned ${resp.status}.`;
      return {
        blob,
        format: actualFormat,
        mimeType: blob.type || `video/${actualFormat}`,
        warning: `Saved as ${actualFormat.toUpperCase()} (conversion skipped: ${msg})`,
      };
    }
    if (resp.headers.get('X-Converted-Format') !== targetFormat) {
      throw new Error(`The server did not return the requested ${targetFormat.toUpperCase()} format.`);
    }
    const converted = await resp.blob();
    const mimeType =
      targetFormat === 'mp4'
        ? 'video/mp4'
        : targetFormat === 'mkv'
        ? 'video/x-matroska'
        : 'video/webm';
    const recordingWarning = resp.headers.get('X-Recording-Warning');
    return {
      blob: converted.type ? converted : new Blob([converted], { type: mimeType }),
      format: targetFormat,
      mimeType,
      warning: recordingWarning || undefined,
    };
  } catch (err) {
    return {
      blob,
      format: actualFormat,
      mimeType: blob.type || `video/${actualFormat}`,
      warning: `Saved as ${actualFormat.toUpperCase()} (${err instanceof Error ? err.message : 'conversion failed'}).`,
    };
  }
}

export function useSermonRecorder({
  getLandscapeCanvas,
  getPortraitCanvas,
  getAudioTrack,
  createAudioTrack,
  onRecordingComplete,
  defaultTitle,
  defaultSpeaker,
  videoBitrateKbps = 6000,
  audioBitrateKbps = 192,
  recordingMode,
  recordingFormat,
  recordingConfig,
  recordingDestination,
  recordingFilePrefix,
  folderHandle,
  folderName,
  serverSubfolder = '',
  recordingResolution,
}: UseSermonRecorderOptions) {
  const [status, setStatus] = useState<RecorderStatus>('idle');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [recordedBytes, setRecordedBytes] = useState(0);
  const [landscapeBytes, setLandscapeBytes] = useState(0);
  const [portraitBytes, setPortraitBytes] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [lastSavedMessage, setLastSavedMessage] = useState<string | null>(null);

  const activeRecordersRef = useRef<ActiveTrackRecorder[]>([]);
  const timerRef = useRef<number | null>(null);
  const elapsedRef = useRef(0);
  const stopSafetyTimerRef = useRef<number | null>(null);
  const sessionMetaRef = useRef<RecordedSessionMeta | null>(null);
  const pendingStopsRef = useRef(0);
  const savedFilesRef = useRef<string[]>([]);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const clearSafetyTimer = useCallback(() => {
    if (stopSafetyTimerRef.current !== null) {
      window.clearTimeout(stopSafetyTimerRef.current);
      stopSafetyTimerRef.current = null;
    }
  }, []);

  const startTimer = useCallback(() => {
    clearTimer();
    timerRef.current = window.setInterval(() => {
      elapsedRef.current += 1;
      setElapsedSeconds(elapsedRef.current);
    }, 1000);
  }, [clearTimer]);

  const recalcBytes = useCallback(() => {
    let hBytes = 0;
    let vBytes = 0;
    for (const r of activeRecordersRef.current) {
      if (r.aspectRatio === '9:16') vBytes += r.bytes;
      else hBytes += r.bytes;
    }
    setLandscapeBytes(hBytes);
    setPortraitBytes(vBytes);
    setRecordedBytes(hBytes + vBytes);
  }, []);

  const finishTrackEntry = useCallback(
    async (entry: ActiveTrackRecorder, meta: RecordedSessionMeta) => {
      if (entry.finalized) return;
      entry.finalized = true;

      if (entry.audioCleanup) {
        entry.audioCleanup();
        entry.audioCleanup = null;
      }
      entry.stopCapture();

      const rawBlob = new Blob(entry.chunks, { type: entry.mimeType });
      // Release raw chunk array immediately to halve peak RAM during conversion/save on low-spec PCs
      entry.chunks = [];
      if (rawBlob.size > 0) {
        const { blob: finalBlob, format: finalFormat, mimeType: finalMime, warning } =
          await convertBlobFormat(rawBlob, meta.format, recordingConfig);

        if (warning) setError(warning);

        const stamp = buildTimestampStamp();
        const ratioSlug = entry.aspectRatio === '9:16' ? '9x16' : '16x9';
        const basePrefix = sanitizeFileBase(meta.filePrefix || meta.title);
        const fileName =
          meta.mode === 'dual'
            ? `${basePrefix}_${ratioSlug}_${stamp}.${finalFormat}`
            : `${basePrefix}_${ratioSlug}_${stamp}.${finalFormat}`;

        const blobUrl = URL.createObjectURL(finalBlob);
        let savedToLabel = 'Archive';

        if (meta.destination === 'folder') {
          if (meta.folderHandle) {
            const writeRes = await writeBlobToFolder(meta.folderHandle, fileName, finalBlob);
            if (writeRes.ok) {
              savedToLabel = meta.folderName || 'Selected Folder';
            } else {
              // Fall back to browser download so the user never loses a recording
              triggerBrowserDownload(blobUrl, fileName, meta.downloadIndex * 450);
              meta.downloadIndex += 1;
              savedToLabel = 'Downloads (fallback)';
              setError(`Folder save failed (${writeRes.error}). Downloaded to browser Downloads instead.`);
            }
          } else {
            triggerBrowserDownload(blobUrl, fileName, meta.downloadIndex * 450);
            meta.downloadIndex += 1;
            savedToLabel = 'Downloads (no folder picked)';
          }
        } else if (meta.destination === 'server') {
          try {
            const params = new URLSearchParams({
              filename: fileName,
              ...(meta.serverSubfolder ? { subfolder: meta.serverSubfolder } : {}),
            });
            const resp = await fetch(`/api/recordings/save?${params.toString()}`, {
              method: 'POST',
              headers: { 'Content-Type': finalMime || 'application/octet-stream' },
              body: finalBlob,
            });
            if (!resp.ok) {
              const errData = await resp.json().catch(() => ({}));
              throw new Error(errData?.error || `Server save returned ${resp.status}`);
            }
            const data = (await resp.json()) as { relativePath?: string };
            savedToLabel = data.relativePath || `recordings/${fileName}`;
          } catch (err) {
            triggerBrowserDownload(blobUrl, fileName, meta.downloadIndex * 450);
            meta.downloadIndex += 1;
            savedToLabel = 'Downloads (fallback)';
            setError(
              `Server save failed (${err instanceof Error ? err.message : 'error'}). Downloaded instead.`
            );
          }
        } else if (meta.destination === 'download') {
          triggerBrowserDownload(blobUrl, fileName, meta.downloadIndex * 450);
          meta.downloadIndex += 1;
          savedToLabel = 'Downloads';
        }

        const suffix =
          meta.mode === 'dual'
            ? entry.aspectRatio === '9:16'
              ? ' (9:16 Portrait)'
              : ' (16:9 Landscape)'
            : entry.aspectRatio === '9:16'
            ? ' (9:16)'
            : '';

        const item: RecordingItem = {
          id: generateId(entry.aspectRatio === '9:16' ? 'rec-v' : 'rec-h'),
          title: `${meta.title}${suffix}`,
          speaker: meta.speaker || 'Guest Speaker',
          createdAt: new Date().toISOString(),
          durationSeconds: Math.max(1, meta.durationSeconds),
          sizeBytes: finalBlob.size,
          mimeType: finalMime,
          blobUrl,
          hasLiveBlob: true,
          aspectRatio: entry.aspectRatio,
          resolution: meta.resolution,
          format: finalFormat,
          fileName,
          destination: meta.destination,
          savedToLabel,
        };
        onRecordingComplete(item);
        savedFilesRef.current.push(`${ratioSlug} ${finalFormat.toUpperCase()} → ${savedToLabel}`);
      } else {
        setError(`No video data was captured for the ${entry.aspectRatio} track.`);
      }

      pendingStopsRef.current -= 1;
      if (pendingStopsRef.current <= 0) {
        clearTimer();
        clearSafetyTimer();
        activeRecordersRef.current = [];
        sessionMetaRef.current = null;
        if (savedFilesRef.current.length > 0) {
          setLastSavedMessage(`Saved: ${savedFilesRef.current.join(' · ')}`);
        }
        setStatus('idle');
        setElapsedSeconds(0);
        setRecordedBytes(0);
        setLandscapeBytes(0);
        setPortraitBytes(0);
      }
    },
    [clearSafetyTimer, clearTimer, onRecordingComplete]
  );

  const startRecording = useCallback(() => {
    setError(null);
    setLastSavedMessage(null);
    savedFilesRef.current = [];

    const targets: Array<{ canvas: HTMLCanvasElement; aspectRatio: '16:9' | '9:16' }> = [];

    if (recordingMode === 'single-landscape' || recordingMode === 'dual') {
      const c = getLandscapeCanvas();
      if (c && typeof c.captureStream === 'function') {
        targets.push({ canvas: c, aspectRatio: '16:9' });
      }
    }

    if (recordingMode === 'single-portrait' || recordingMode === 'dual') {
      const c = getPortraitCanvas();
      if (c && typeof c.captureStream === 'function') {
        targets.push({ canvas: c, aspectRatio: '9:16' });
      }
    }

    if (targets.length === 0) {
      setError('Canvas recording is not supported in this browser.');
      return;
    }

    if (recordingMode === 'dual' && targets.length < 2) {
      setError('Dual recording needs both 16:9 and 9:16 canvases ready.');
      return;
    }

    const created: ActiveTrackRecorder[] = [];
    const meta: RecordedSessionMeta = {
      mode: recordingMode,
      format: recordingFormat,
      destination: recordingDestination,
      filePrefix: recordingFilePrefix,
      title: defaultTitle || `Sunday Service ${new Date().toLocaleDateString()}`,
      speaker: defaultSpeaker || 'Guest Speaker',
      folderHandle,
      folderName,
      serverSubfolder,
      durationSeconds: 1,
      downloadIndex: 0,
      resolution: recordingConfig.resolution,
    };

    try {
      const chosenMime = pickSupportedMimeType(recordingFormat);

      elapsedRef.current = 0;
      setElapsedSeconds(0);
      setRecordedBytes(0);
      setLandscapeBytes(0);
      setPortraitBytes(0);
      sessionMetaRef.current = meta;
      pendingStopsRef.current = targets.length;

      const captureFps = recordingConfig.fps;
      for (const { canvas, aspectRatio } of targets) {
        const capture = createRecordingCapture(canvas, aspectRatio, recordingConfig.resolution, captureFps);
        const stream = capture.stream;
        let audioCleanup: (() => void) | null = null;

        try {
          // Give each recorder its own independent Web Audio track (crucial for Dual mode)
          const dedicated = createAudioTrack?.() ?? null;
          if (dedicated && dedicated.track.readyState === 'live') {
            stream.addTrack(dedicated.track);
            audioCleanup = dedicated.cleanup;
          } else {
            const fallbackTrack = getAudioTrack();
            if (fallbackTrack && fallbackTrack.readyState === 'live') {
              if (targets.length > 1) {
                try {
                  const cloned = fallbackTrack.clone();
                  stream.addTrack(cloned);
                  audioCleanup = () => cloned.stop();
                } catch {
                  stream.addTrack(fallbackTrack);
                }
              } else {
                stream.addTrack(fallbackTrack);
              }
            }
          }

          const videoBitrate = recordingConfig.bitrateKbps * 1000;
          const audioBitrate = recordingConfig.audioBitrateKbps * 1000;

          const recorder = createMediaRecorderWithFallback(
            stream,
            chosenMime,
            videoBitrate,
            audioBitrate
          );

          const entry: ActiveTrackRecorder = {
            recorder,
            stopCapture: capture.stop,
            chunks: [],
            mimeType: recorder.mimeType || chosenMime || 'video/webm',
            aspectRatio,
            bytes: 0,
            audioCleanup,
            finalized: false,
          };

          recorder.ondataavailable = (ev) => {
            if (ev.data && ev.data.size > 0) {
              entry.chunks.push(ev.data);
              entry.bytes += ev.data.size;
              recalcBytes();
            }
          };

          recorder.onstop = () => {
            void finishTrackEntry(entry, meta);
          };

          recorder.onerror = () => {
            setError(`Recording error on ${aspectRatio} track.`);
          };

          recorder.start(1000);
          created.push(entry);
        } catch (err) {
          capture.stop();
          audioCleanup?.();
          throw err;
        }
      }

      activeRecordersRef.current = created;
      setStatus('recording');
      startTimer();
    } catch (err) {
      // Clean up any already-started track if the second track failed
      for (const entry of created) {
        try {
          if (entry.recorder.state !== 'inactive') entry.recorder.stop();
        } catch {}
        entry.audioCleanup?.();
      }
      activeRecordersRef.current = [];
      sessionMetaRef.current = null;
      const msg = err instanceof Error ? err.message : 'Unable to start recording.';
      setError(msg);
      setStatus('idle');
    }
  }, [
    createAudioTrack,
    defaultSpeaker,
    defaultTitle,
    audioBitrateKbps,
    finishTrackEntry,
    folderHandle,
    folderName,
    getAudioTrack,
    getLandscapeCanvas,
    getPortraitCanvas,
    recalcBytes,
    recordingDestination,
    recordingFilePrefix,
    recordingFormat,
    recordingConfig,
    recordingMode,
    recordingResolution,
    serverSubfolder,
    startTimer,
    videoBitrateKbps,
  ]);

  const pauseRecording = useCallback(() => {
    activeRecordersRef.current.forEach(({ recorder }) => {
      try {
        if (recorder.state === 'recording') recorder.pause();
      } catch {}
    });
    clearTimer();
    setStatus('paused');
  }, [clearTimer]);

  const resumeRecording = useCallback(() => {
    activeRecordersRef.current.forEach(({ recorder }) => {
      try {
        if (recorder.state === 'paused') recorder.resume();
      } catch {}
    });
    startTimer();
    setStatus('recording');
  }, [startTimer]);

  const stopRecording = useCallback(() => {
    const entries = activeRecordersRef.current;
    if (entries.length === 0) return;

    clearTimer();
    if (sessionMetaRef.current) {
      sessionMetaRef.current.durationSeconds = Math.max(1, elapsedRef.current);
    }
    setStatus('saving');

    const meta = sessionMetaRef.current;
    entries.forEach((entry) => {
      try {
        if (entry.recorder.state !== 'inactive') {
          entry.recorder.stop();
        } else if (meta) {
          void finishTrackEntry(entry, meta);
        }
      } catch {
        if (meta) void finishTrackEntry(entry, meta);
      }
    });

    // Safety fallback so UI never hangs in 'saving' if a browser stalls an onstop event
    clearSafetyTimer();
    stopSafetyTimerRef.current = window.setTimeout(() => {
      const m = sessionMetaRef.current;
      if (!m) return;
      activeRecordersRef.current.forEach((entry) => {
        if (!entry.finalized) {
          void finishTrackEntry(entry, m);
        }
      });
    }, 8000);
  }, [clearSafetyTimer, clearTimer, finishTrackEntry]);

  useEffect(() => {
    return () => {
      clearTimer();
      clearSafetyTimer();
      activeRecordersRef.current.forEach((entry) => {
        try {
          if (entry.recorder.state !== 'inactive') entry.recorder.stop();
        } catch {}
        entry.audioCleanup?.();
      });
    };
  }, [clearSafetyTimer, clearTimer]);

  return {
    status,
    elapsedSeconds,
    recordedBytes,
    landscapeBytes,
    portraitBytes,
    error,
    lastSavedMessage,
    clearError: () => setError(null),
    startRecording,
    pauseRecording,
    resumeRecording,
    stopRecording,
  };
}
