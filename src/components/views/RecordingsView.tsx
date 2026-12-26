import { useState } from 'react';
import { Download, Film, Trash2, Video } from 'lucide-react';
import { RecordingItem } from '../../types/broadcast';
import { RecorderStatus } from '../../hooks/useSermonRecorder';
import { formatBytes, formatDateShort, formatTimecode } from '../../utils/formatters';

interface RecordingsViewProps {
  recordings: RecordingItem[];
  onRenameRecording: (id: string, title: string, speaker: string) => void;
  onDeleteRecording: (id: string) => void;
  onStartRecordingFromArchive: () => void;
  recordingStatus: RecorderStatus;
  compact?: boolean;
}

function getRecordingExtension(rec: RecordingItem): string {
  if (rec.format) return rec.format;
  const mt = (rec.mimeType || '').toLowerCase();
  if (mt.includes('mp4')) return 'mp4';
  if (mt.includes('matroska') || mt.includes('mkv')) return 'mkv';
  return 'webm';
}

export function RecordingsView({
  recordings,
  onRenameRecording,
  onDeleteRecording,
  onStartRecordingFromArchive,
  recordingStatus,
  compact = false,
}: RecordingsViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(
    recordings[0]?.id ?? null
  );

  const selected = recordings.find((r) => r.id === selectedId) ?? recordings[0];

  const handleDownload = (rec: RecordingItem) => {
    if (!rec.blobUrl) return;
    const a = document.createElement('a');
    a.href = rec.blobUrl;
    const ext = getRecordingExtension(rec);
    const safeName = rec.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    a.download = rec.fileName || `${safeName || 'sermon-recording'}.${ext}`;
    a.click();
  };

  if (compact) {
    if (recordings.length === 0) {
      return (
        <div className="bg-[#0B0E14] border border-white/[0.08] rounded-md px-4 py-5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-full bg-white/[0.05] flex items-center justify-center text-slate-400 shrink-0">
              <Film className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-slate-100">
                No sermon recordings yet
              </div>
              <p className="text-[11.5px] text-slate-400 truncate">
                Start recording from Audio &amp; Rec or the monitor bar to save broadcast recordings with overlays.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onStartRecordingFromArchive}
            className="h-8 px-3.5 rounded bg-red-600 hover:bg-red-500 text-white text-[12px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <Video className="w-3.5 h-3.5" />
            <span>{recordingStatus !== 'idle' ? 'Open Recorder' : 'New Recording'}</span>
          </button>
        </div>
      );
    }

    return (
      <div className="grid grid-cols-1 lg:grid-cols-[220px_320px_minmax(0,1fr)] gap-3 items-stretch">
        {/* Preview video */}
        <div className="bg-black rounded-md overflow-hidden border border-white/[0.08] h-[124px] flex items-center justify-center">
          {selected?.hasLiveBlob && selected.blobUrl ? (
            <video
              key={selected.blobUrl}
              src={selected.blobUrl}
              controls
              className="w-full h-full object-contain"
            />
          ) : (
            <div className="text-center px-3 text-[11px] text-slate-400 flex flex-col items-center gap-1">
              <Film className="w-4 h-4 text-slate-500" />
              <span>Buffer cleared on reload</span>
            </div>
          )}
        </div>

        {/* Metadata & actions */}
        {selected && (
          <div className="bg-[#0B0E14] border border-white/[0.08] rounded-md p-2.5 flex flex-col justify-between gap-2">
            <div className="grid grid-cols-2 gap-1.5">
              <input
                type="text"
                value={selected.title}
                onChange={(e) =>
                  onRenameRecording(selected.id, e.target.value, selected.speaker)
                }
                aria-label="Sermon title"
                placeholder="Sermon Title"
                className="h-7 px-2 rounded bg-[#131720] border border-white/10 text-[11.5px] text-slate-100 min-w-0"
              />
              <input
                type="text"
                value={selected.speaker}
                onChange={(e) =>
                  onRenameRecording(selected.id, selected.title, e.target.value)
                }
                aria-label="Speaker"
                placeholder="Speaker"
                className="h-7 px-2 rounded bg-[#131720] border border-white/10 text-[11.5px] text-slate-100 min-w-0"
              />
            </div>

            <div className="text-[10.5px] font-mono tabular-nums text-slate-400 truncate">
              {selected.aspectRatio ?? '16:9'}
              {selected.resolution ? ` · ${selected.resolution.replace('x', '×')}` : ''}
              {' · '}{getRecordingExtension(selected).toUpperCase()} · {formatTimecode(selected.durationSeconds)} · {formatBytes(selected.sizeBytes)}
              {selected.savedToLabel ? ` · ${selected.savedToLabel}` : ''}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={!selected.hasLiveBlob || !selected.blobUrl}
                onClick={() => handleDownload(selected)}
                className="flex-1 h-7 px-2.5 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-[11px] font-semibold inline-flex items-center justify-center gap-1 whitespace-nowrap"
              >
                <Download className="w-3 h-3" />
                <span>Download</span>
              </button>
              <button
                type="button"
                onClick={() => onDeleteRecording(selected.id)}
                className="h-7 px-2 rounded bg-white/[0.06] hover:bg-red-600/20 text-slate-300 hover:text-red-400 inline-flex items-center gap-1 text-[11px]"
              >
                <Trash2 className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={onStartRecordingFromArchive}
                className="h-7 px-2.5 rounded bg-red-600 hover:bg-red-500 text-white text-[11px] font-semibold inline-flex items-center gap-1 whitespace-nowrap"
              >
                <Video className="w-3 h-3" />
                <span>New</span>
              </button>
            </div>
          </div>
        )}

        {/* Horizontal recording strip */}
        <div className="flex items-stretch gap-2 overflow-x-auto studio-scroll pb-1 min-w-0">
          {recordings.map((rec) => {
            const active = selected?.id === rec.id;
            return (
              <button
                key={rec.id}
                type="button"
                onClick={() => setSelectedId(rec.id)}
                className={`w-[180px] shrink-0 text-left p-2.5 rounded-md border flex flex-col justify-between transition-colors ${
                  active
                    ? 'bg-blue-500/15 border-blue-500/60'
                    : 'bg-[#0B0E14] border-white/[0.08] hover:border-white/25'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-[12px] font-semibold text-slate-100 truncate">
                    {rec.title}
                  </div>
                  <div className="text-[10.5px] text-slate-400 truncate mt-0.5">
                    {rec.speaker}
                  </div>
                </div>
                <div className="flex items-center justify-between text-[10px] font-mono tabular-nums text-slate-500 pt-2 border-t border-white/[0.06]">
                  <span>
                    {rec.aspectRatio ?? '16:9'} · {formatTimecode(rec.durationSeconds)}
                  </span>
                  <span>{formatBytes(rec.sizeBytes)}</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-[1280px] mx-auto w-full p-4 lg:p-6 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.08] pb-4">
        <div>
          <h1 className="font-display text-[22px] font-semibold tracking-tight text-slate-100">
            Sermon Recordings
          </h1>
          <p className="text-[13px] text-slate-400 mt-0.5">
            Preview, label, and download recorded service broadcasts
          </p>
        </div>

        <button
          type="button"
          onClick={onStartRecordingFromArchive}
          className="px-4 py-2 rounded-md bg-red-600 hover:bg-red-500 text-white text-[13px] font-semibold inline-flex items-center gap-2 whitespace-nowrap"
        >
          <Video className="w-4 h-4" />
          <span>
            {recordingStatus !== 'idle' ? 'Return to Live Recording' : 'New Recording'}
          </span>
        </button>
      </div>

      {recordings.length === 0 ? (
        <div className="bg-[#131720] border border-white/[0.08] rounded-md py-16 px-6 text-center space-y-3">
          <div className="w-11 h-11 rounded-full bg-white/[0.05] flex items-center justify-center mx-auto text-slate-400">
            <Film className="w-5 h-5" />
          </div>
          <h2 className="font-display text-[17px] font-semibold text-slate-100">
            No sermon recordings yet
          </h2>
          <p className="text-[13px] text-slate-400 max-w-md mx-auto">
            Click Record in the Switcher monitor bar to capture your live cameras, worship lyrics, Bible verses, and microphone audio directly to WebM.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_360px] gap-6 items-start">
          {/* Player + metadata editor */}
          {selected && (
            <div className="space-y-4">
              <div
                className={`w-full bg-black rounded-md overflow-hidden border border-white/[0.08] flex items-center justify-center ${
                  selected.aspectRatio === '9:16' ? 'h-[480px]' : 'aspect-video'
                }`}
              >
                {selected.hasLiveBlob && selected.blobUrl ? (
                  <video
                    key={selected.blobUrl}
                    src={selected.blobUrl}
                    controls
                    className="w-full h-full object-contain"
                  />
                ) : (
                  <div className="w-full h-full flex flex-col items-center justify-center gap-2 text-slate-400 px-6 text-center">
                    <Film className="w-6 h-6 text-slate-500" />
                    <p className="text-[13px]">
                      Video file buffer cleared after page reload. Metadata is preserved below.
                    </p>
                  </div>
                )}
              </div>

              <div className="bg-[#131720] border border-white/[0.08] rounded-md p-4 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-400">Sermon Title</label>
                    <input
                      type="text"
                      value={selected.title}
                      onChange={(e) =>
                        onRenameRecording(selected.id, e.target.value, selected.speaker)
                      }
                      className="w-full h-9 px-3 rounded bg-[#0B0E14] border border-white/10 text-[13px] text-slate-100"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-400">Speaker</label>
                    <input
                      type="text"
                      value={selected.speaker}
                      onChange={(e) =>
                        onRenameRecording(selected.id, selected.title, e.target.value)
                      }
                      className="w-full h-9 px-3 rounded bg-[#0B0E14] border border-white/10 text-[13px] text-slate-100"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-white/[0.06] text-[12px] text-slate-400">
                  <div className="font-mono tabular-nums">
                    {selected.aspectRatio ?? '16:9'} · {getRecordingExtension(selected).toUpperCase()} · {formatTimecode(selected.durationSeconds)} · {formatBytes(selected.sizeBytes)} · {formatDateShort(selected.createdAt)}
                    {selected.savedToLabel ? ` · ${selected.savedToLabel}` : ''}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={!selected.hasLiveBlob || !selected.blobUrl}
                      onClick={() => handleDownload(selected)}
                      className="h-8 px-3 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-[12px] font-semibold inline-flex items-center gap-1.5"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Download {getRecordingExtension(selected).toUpperCase()}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeleteRecording(selected.id)}
                      className="h-8 px-2.5 rounded bg-white/[0.06] hover:bg-red-600/20 text-slate-300 hover:text-red-400 inline-flex items-center gap-1 text-[12px]"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Delete</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* List */}
          <div className="bg-[#131720] border border-white/[0.08] rounded-md divide-y divide-white/[0.06] overflow-hidden">
            {recordings.map((rec) => {
              const active = selected?.id === rec.id;
              return (
                <button
                  key={rec.id}
                  type="button"
                  onClick={() => setSelectedId(rec.id)}
                  className={`w-full text-left p-3.5 transition-colors ${
                    active ? 'bg-white/[0.07]' : 'hover:bg-white/[0.03]'
                  }`}
                >
                  <div className="text-[13px] font-medium text-slate-100 truncate">
                    {rec.title}
                  </div>
                  <div className="text-[11px] text-slate-400 mt-0.5 truncate">
                    {rec.speaker}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500">
                    <span>
                      {rec.aspectRatio ?? '16:9'} · {formatTimecode(rec.durationSeconds)}
                    </span>
                    <span>{formatBytes(rec.sizeBytes)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
