import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'http';
import path from 'path';
import fs from 'fs';
import os from 'os';
import net from 'net';
import tls from 'tls';
import { spawn, type ChildProcessByStdio } from 'child_process';
import { Transform, type Readable, type Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { WebSocketServer, WebSocket } from 'ws';
import QRCode from 'qrcode';
import {
  DEFAULT_TIKTOK_AUTO_SETTINGS,
  SESSION_COOKIE_NAME,
  STATE_COOKIE_NAME,
  constantTimeMatch,
  consumeOAuthState,
  createTikTokAuthorizationUrl,
  createOAuthState,
  createQrSession,
  deleteQrSession,
  deleteTikTokSession,
  getTikTokRedirectConfiguration,
  getTikTokSession,
  getVerifiedQrSession,
  isAllowedOAuthOrigin,
  renderOAuthCallbackHtml,
  safeHttpsUrl,
  saveTikTokSession,
} from './server/oauthHelpers.ts';
import type { TikTokSessionEntry } from './server/oauthHelpers.ts';
import { createBibleRouter } from './server/bibleRoutes.ts';
import { validatePgmOutputConfig } from './server/pgmOutputHelpers.ts';
import type { PgmOutputId } from './server/pgmOutputHelpers.ts';

const PORT = Number(process.env['PORT'] || 3000);
const HOST = process.env['HOST'] || '0.0.0.0';
const isDesktopMode = process.env['DESKTOP_MODE'] === '1';
const isProduction = process.env['NODE_ENV'] === 'production' || isDesktopMode;
const FFMPEG_BIN = process.env['FFMPEG_PATH'] || 'ffmpeg';

type StreamState = 'idle' | 'connecting' | 'live' | 'stopping' | 'error';
type StreamPlatform = 'youtube' | 'tiktok';
type StreamEncoder = 'auto' | 'software' | 'nvenc' | 'qsv' | 'amf';
type StreamEncoderPreset = 'fast' | 'balanced' | 'quality';

interface FfmpegEncoders {
  software: boolean;
  nvenc: boolean;
  qsv: boolean;
  amf: boolean;
}

interface TargetRelay {
  platform: StreamPlatform;
  proc: ChildProcessByStdio<Writable, null, Readable> | null;
  streamKey: string;
  sanitizedHost: string;
  state: StreamState;
  frames: number;
  frameOffset: number;
  fps: number;
  bitrateKbps: number;
  droppedFrames: number;
  droppedFrameOffset: number;
  encoder: string;
  resolution: string;
  targetFps: number;
  targetBitrateKbps: number;
  retryCount: number;
  retryLimit: number;
  retryPending: boolean;
  startFfmpeg: (() => void) | null;
  message: string;
  error: string | null;
}

interface StreamTelemetry {
  state: StreamState;
  bytesSent: number;
  fps: number;
  bitrateKbps: number;
  elapsedSeconds: number;
  frames: number;
  droppedFrames: number;
  message: string;
  error: string | null;
  targets: Array<{
    platform: StreamPlatform;
    state: StreamState;
    fps: number;
    bitrateKbps: number;
    frames: number;
    droppedFrames: number;
    encoder: string;
    resolution: string;
    targetFps: number;
    targetBitrateKbps: number;
    message: string;
    error: string | null;
  }>;
}

const YOUTUBE_RTMP_HOST_REGEX = /^[a-z0-9-]+\.rtmps?\.youtube\.com$/i;
const TIKTOK_RTMP_HOST_REGEX = /^[a-z0-9.-]+\.(tiktokcdn|tiktokv)\.com$/i;
const STREAM_KEY_REGEX = /^[A-Za-z0-9_.,?&=%:-]{6,256}$/;

const BASE_COOKIE_OPTIONS = isDesktopMode
  ? {
      httpOnly: true,
      secure: false,
      sameSite: 'lax' as const,
      path: '/',
    }
  : {
      httpOnly: true,
      secure: true,
      sameSite: 'none' as const,
      path: '/',
    };

const STATE_COOKIE_BASE = isDesktopMode
  ? {
      httpOnly: true,
      secure: false,
      sameSite: 'lax' as const,
      path: '/auth/callback',
    }
  : {
      httpOnly: true,
      secure: true,
      sameSite: 'none' as const,
      path: '/auth/callback',
    };

interface RelaySession {
  ws: WebSocket;
  relays: TargetRelay[];
  startedAtMs: number;
  bytesSent: number;
}

interface PgmOutputSession {
  ws: WebSocket;
  id: PgmOutputId;
  proc: ChildProcessByStdio<Writable, null, Readable> | null;
  state: StreamState;
  startedAtMs: number;
  bytesSent: number;
  frames: number;
  frameOffset: number;
  fps: number;
  bitrateKbps: number;
  droppedFrames: number;
  droppedFrameOffset: number;
  secret: string;
  encoder: string;
  resolution: string;
  targetFps: number;
  targetBitrateKbps: number;
  retryCount: number;
  retryLimit: number;
  retryPending: boolean;
  stopping: boolean;
  outputUrl: string;
  outputFormat: 'flv' | 'mpegts';
  startFfmpeg: (() => void) | null;
  message: string;
  error: string | null;
}

let ffmpegAvailable = false;
let ffmpegVersion = '';
let ffmpegRtmpAvailable = false;
let ffmpegSrtAvailable = false;
let ffmpegEncoders: FfmpegEncoders = {
  software: false,
  nvenc: false,
  qsv: false,
  amf: false,
};
const activeSessions = new Map<WebSocket, RelaySession>();
const activePgmOutputs = new Map<PgmOutputId, PgmOutputSession>();
const pgmOutputsBySocket = new Map<WebSocket, PgmOutputSession>();
const playoutOutputFrames = new Map<string, Buffer>();
const playoutOutputReaders = new Map<string, number>();
const PLAYOUT_OUTPUT_MODES = new Set(['projector', 'overlays', 'clean']);

function getTikTokCredentials(): { clientKey: string; clientSecret: string } {
  return {
    clientKey: process.env['TIKTOK_CLIENT_KEY']?.trim() || '',
    clientSecret: process.env['TIKTOK_CLIENT_SECRET']?.trim() || '',
  };
}

function logTikTokOAuthFailure(
  operation: string,
  errorCode?: unknown,
  logId?: unknown,
  errorName?: string
): void {
  const details: Record<string, string> = {};
  if (typeof errorCode === 'string' && errorCode.length > 0) {
    details.errorCode = errorCode.slice(0, 80);
  }
  if (typeof logId === 'string' && logId.length > 0) {
    details.logId = logId.slice(0, 100);
  }
  if (errorName) details.errorName = errorName.slice(0, 80);
  console.error(`[TikTok OAuth] ${operation}`, details);
}

function safeTikTokErrorText(value: unknown, redact: string[] = []): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  let message = value.trim().slice(0, 500);
  const credentials = getTikTokCredentials();
  for (const secret of [...redact, credentials.clientSecret, credentials.clientKey]) {
    if (secret) message = message.split(secret).join('[redacted]');
  }
  return message;
}

function checkFfmpeg(): Promise<void> {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG_BIN, ['-version'], { shell: false });
    let out = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    proc.on('error', () => {
      ffmpegAvailable = false;
      resolve();
    });
    proc.on('close', (code) => {
      if (code === 0) {
        ffmpegAvailable = true;
        ffmpegVersion = (out.split('\n')[0] || '').trim();
        const encoderProc = spawn(FFMPEG_BIN, ['-hide_banner', '-encoders'], {
          shell: false,
        });
        let encoderOutput = '';
        encoderProc.stdout.on('data', (chunk: Buffer) => {
          if (encoderOutput.length < 2_000_000) encoderOutput += chunk.toString('utf8');
        });
        encoderProc.stderr.on('data', (chunk: Buffer) => {
          if (encoderOutput.length < 2_000_000) encoderOutput += chunk.toString('utf8');
        });
        encoderProc.on('error', () => {
          ffmpegEncoders = { software: false, nvenc: false, qsv: false, amf: false };
          resolve();
        });
        encoderProc.on('close', (encoderCode) => {
          if (encoderCode === 0) {
            const compiled = {
              software: /\blibx264\b/.test(encoderOutput),
              nvenc: /\bh264_nvenc\b/.test(encoderOutput),
              qsv: /\bh264_qsv\b/.test(encoderOutput),
              amf: /\bh264_amf\b/.test(encoderOutput),
            };
            void Promise.all([
              compiled.nvenc ? probeHardwareEncoder('h264_nvenc') : false,
              compiled.qsv ? probeHardwareEncoder('h264_qsv') : false,
              compiled.amf ? probeHardwareEncoder('h264_amf') : false,
            ]).then(([nvenc, qsv, amf]) => {
              ffmpegEncoders = { ...compiled, nvenc, qsv, amf };
              resolve();
            });
            return;
          }
          ffmpegEncoders = { software: false, nvenc: false, qsv: false, amf: false };
          resolve();
        });
      } else {
        ffmpegAvailable = false;
        resolve();
      }
    });
  });
}

function checkFfmpegProtocols(): Promise<void> {
  if (!ffmpegAvailable) return Promise.resolve();
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG_BIN, ['-hide_banner', '-protocols'], { shell: false });
    let output = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      if (output.length < 500_000) output += chunk.toString('utf8');
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      if (output.length < 500_000) output += chunk.toString('utf8');
    });
    proc.on('error', () => {
      ffmpegRtmpAvailable = false;
      ffmpegSrtAvailable = false;
      resolve();
    });
    proc.on('close', (code) => {
      const outputSection = output.split(/\bOutput:\s*/).pop() ?? '';
      ffmpegRtmpAvailable = code === 0 && /^\s*rtmp\s*$/m.test(outputSection);
      ffmpegSrtAvailable = code === 0 && /^\s*srt\s*$/m.test(outputSection);
      resolve();
    });
  });
}

function probeHardwareEncoder(name: 'h264_nvenc' | 'h264_qsv' | 'h264_amf'): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn(
      FFMPEG_BIN,
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-f', 'lavfi',
        '-i', 'color=c=black:s=128x128:r=1',
        '-frames:v', '1',
        '-c:v', name,
        '-f', 'null',
        '-',
      ],
      { shell: false, stdio: ['ignore', 'ignore', 'ignore'] }
    );
    const timeout = setTimeout(() => proc.kill('SIGKILL'), 8000);
    proc.on('error', () => {
      clearTimeout(timeout);
      resolve(false);
    });
    proc.on('close', (code) => {
      clearTimeout(timeout);
      resolve(code === 0);
    });
  });
}

function validateStreamTarget(
  platform: StreamPlatform,
  rawUrl: unknown,
  rawKey: unknown
): { ok: true; fullUrl: string; sanitizedHost: string } | { ok: false; error: string } {
  if (typeof rawUrl !== 'string' || typeof rawKey !== 'string') {
    return { ok: false, error: `${platform} server URL and stream key are required.` };
  }

  const trimmedUrl = rawUrl.trim().replace(/\/+$/, '');
  const trimmedKey = rawKey.trim().replace(/^\/+/, '');

  if (!STREAM_KEY_REGEX.test(trimmedKey)) {
    return {
      ok: false,
      error: `Invalid ${platform} stream key format. Copy it directly from your creator studio.`,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    return { ok: false, error: `Invalid ${platform} server URL.` };
  }

  if (parsed.protocol !== 'rtmp:' && parsed.protocol !== 'rtmps:') {
    return { ok: false, error: 'Only rtmp:// or rtmps:// server URLs are supported.' };
  }

  if (platform === 'youtube') {
    if (!YOUTUBE_RTMP_HOST_REGEX.test(parsed.hostname)) {
      return {
        ok: false,
        error: 'YouTube URL must use an official ingest host (for example rtmps://a.rtmps.youtube.com/live2).',
      };
    }
    if (parsed.username || parsed.password || (parsed.search && !parsed.search.startsWith('?backup='))) {
      return { ok: false, error: 'Unexpected credentials or query parameters in YouTube URL.' };
    }
    const pathPart = parsed.pathname.replace(/\/+$/, '') || '/live2';
    const upgradedHost = parsed.hostname.replace(/\.rtmp\.youtube\.com$/i, '.rtmps.youtube.com');
    return {
      ok: true,
      fullUrl: `rtmps://${upgradedHost}:443${pathPart}/${trimmedKey}${parsed.search || ''}`,
      sanitizedHost: `${upgradedHost}:443`,
    };
  }

  // TikTok Live RTMP / RTMPS validation
  if (!TIKTOK_RTMP_HOST_REGEX.test(parsed.hostname)) {
    return {
      ok: false,
      error: 'TikTok URL must use an official TikTok Live ingest host (*.tiktokcdn.com or *.tiktokv.com).',
    };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Unexpected credentials in TikTok server URL.' };
  }
  const pathPart = parsed.pathname.replace(/\/+$/, '') || '/live';
  const portPart = parsed.port ? `:${parsed.port}` : parsed.protocol === 'rtmps:' ? ':443' : '';
  return {
    ok: true,
    fullUrl: `${parsed.protocol}//${parsed.hostname}${portPart}${pathPart}/${trimmedKey}`,
    sanitizedHost: `${parsed.hostname}${portPart}`,
  };
}

function selectVideoEncoder(preference: StreamEncoder): { name: string; label: string } | null {
  const choices: Array<{ id: StreamEncoder; name: string; label: string; available: boolean }> = [
    { id: 'nvenc', name: 'h264_nvenc', label: 'NVIDIA NVENC', available: ffmpegEncoders.nvenc },
    { id: 'qsv', name: 'h264_qsv', label: 'Intel Quick Sync', available: ffmpegEncoders.qsv },
    { id: 'amf', name: 'h264_amf', label: 'AMD AMF', available: ffmpegEncoders.amf },
    { id: 'software', name: 'libx264', label: 'x264 software', available: ffmpegEncoders.software },
  ];
  if (preference === 'auto') return choices.find((choice) => choice.available) ?? null;
  return choices.find((choice) => choice.id === preference && choice.available) ?? null;
}

function buildFfmpegArgs(options: {
  outputUrl: string;
  width: string;
  height: string;
  fps: number;
  videoBitrateKbps: number;
  audioBitrateKbps: number;
  preset: StreamEncoderPreset;
  encoder: { name: string; label: string };
  format?: 'flv' | 'mpegts';
}): string[] {
  const { width, height, fps, videoBitrateKbps, audioBitrateKbps, preset, encoder } = options;
  const args = [
    '-hide_banner',
    '-loglevel', 'warning',
    '-stats',
    '-probesize', '64k',
    '-analyzeduration', '1000000',
    '-fflags', '+genpts',
    '-i', 'pipe:0',
    '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
    '-c:v', encoder.name,
    '-pix_fmt', 'yuv420p',
    '-profile:v', 'high',
    '-b:v', `${videoBitrateKbps}k`,
    '-minrate', `${videoBitrateKbps}k`,
    '-maxrate', `${videoBitrateKbps}k`,
    '-bufsize', `${videoBitrateKbps * 2}k`,
    '-r', String(fps),
    '-g', String(fps * 2),
    '-keyint_min', String(fps * 2),
    '-sc_threshold', '0',
    '-c:a', 'aac',
    '-ar', '48000',
    '-ac', '2',
    '-b:a', `${audioBitrateKbps}k`,
  ];
  if (encoder.name === 'libx264') {
    const x264Preset = { fast: 'veryfast', balanced: 'faster', quality: 'slow' }[preset];
    args.push('-preset', x264Preset, '-tune', 'zerolatency', '-x264-params', 'nal-hrd=cbr:force-cfr=1');
  } else if (encoder.name === 'h264_nvenc') {
    const nvencPreset = { fast: 'p1', balanced: 'p4', quality: 'p6' }[preset];
    args.push('-preset', nvencPreset, '-tune', 'ull', '-rc', 'cbr');
  } else if (encoder.name === 'h264_qsv') {
    const qsvPreset = { fast: 'veryfast', balanced: 'faster', quality: 'slow' }[preset];
    args.push('-preset', qsvPreset, '-look_ahead', '0');
  } else {
    const amfPreset = { fast: 'speed', balanced: 'balanced', quality: 'quality' }[preset];
    args.push('-quality', amfPreset, '-rc', 'cbr');
  }
  args.push(
    '-f', options.format ?? 'flv'
  );
  if ((options.format ?? 'flv') === 'flv') {
    args.push('-flvflags', 'no_duration_filesize');
  } else {
    args.push('-flush_packets', '1', '-muxdelay', '0');
  }
  args.push(options.outputUrl);
  return args;
}

function testTikTokIngest(rawUrl: unknown): Promise<{ ok: true; host: string } | { ok: false; error: string }> {
  if (typeof rawUrl !== 'string') {
    return Promise.resolve({ ok: false, error: 'Enter a TikTok LIVE ingest URL.' });
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return Promise.resolve({ ok: false, error: 'The TikTok LIVE ingest URL is invalid.' });
  }
  if (
    (parsed.protocol !== 'rtmp:' && parsed.protocol !== 'rtmps:') ||
    !TIKTOK_RTMP_HOST_REGEX.test(parsed.hostname) ||
    parsed.username ||
    parsed.password
  ) {
    return Promise.resolve({
      ok: false,
      error: 'Use a valid RTMP(S) TikTok LIVE ingest URL from LIVE Center.',
    });
  }

  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'rtmps:' ? 443 : 1935;
  const host = parsed.hostname;
  return new Promise((resolve) => {
    let settled = false;
    const socket =
      parsed.protocol === 'rtmps:'
        ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
        : net.connect({ host, port });
    const finish = (result: { ok: true; host: string } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(5000, () => {
      finish({ ok: false, error: `Connection to TikTok ingest host ${host} timed out.` });
    });
    socket.once(parsed.protocol === 'rtmps:' ? 'secureConnect' : 'connect', () => {
      finish({ ok: true, host });
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      const reason =
        err.code === 'ENOTFOUND'
          ? 'DNS lookup failed'
          : err.code === 'ECONNREFUSED'
          ? 'connection refused'
          : 'network or TLS error';
      finish({ ok: false, error: `Could not reach TikTok ingest host ${host}: ${reason}.` });
    });
  });
}

function scrubSecret(text: string, secret: string): string {
  if (!secret) return text;
  const baseKey = secret.split('?')[0] || secret;
  let cleaned = text.split(secret).join('***');
  const encodedSecret = encodeURIComponent(secret);
  if (encodedSecret !== secret) cleaned = cleaned.split(encodedSecret).join('***');
  if (baseKey.length >= 6) {
    cleaned = cleaned.split(baseKey).join('***');
  }
  return cleaned;
}

function buildTelemetryForRelays(
  relays: TargetRelay[],
  bytesSent: number,
  startedAtMs: number
): StreamTelemetry {
  if (relays.length === 0) {
    return {
      state: 'idle',
      bytesSent,
      fps: 0,
      bitrateKbps: 0,
      elapsedSeconds: 0,
      frames: 0,
      droppedFrames: 0,
      message: 'Ready',
      error: null,
      targets: [],
    };
  }

  const anyLive = relays.some((r) => r.state === 'live');
  const anyConnecting = relays.some((r) => r.state === 'connecting');
  const anyStopping = relays.some((r) => r.state === 'stopping');
  const allError = relays.every((r) => r.state === 'error');

  const aggState: StreamState = anyLive
    ? 'live'
    : anyConnecting
    ? 'connecting'
    : anyStopping
    ? 'stopping'
    : allError
    ? 'error'
    : 'idle';

  const maxFps = Math.max(0, ...relays.map((r) => r.fps));
  const totalBitrate = relays.reduce((sum, r) => sum + (r.state === 'live' ? r.bitrateKbps : 0), 0);
  const totalFrames = relays.reduce((sum, relay) => sum + relay.frames, 0);
  const droppedFrames = relays.reduce((sum, relay) => sum + relay.droppedFrames, 0);
  const firstError = relays.find((r) => r.error)?.error ?? null;

  const liveLabels = relays
    .filter((r) => r.state === 'live')
    .map((r) => (r.platform === 'youtube' ? 'YouTube' : 'TikTok'));

  const message = anyLive
    ? `Live on ${liveLabels.join(' + ')}`
    : anyConnecting
    ? 'Connecting to broadcast servers...'
    : anyStopping
    ? 'Stopping stream...'
    : firstError
    ? 'Connection error'
    : 'Broadcast ended';

  return {
    state: aggState,
    bytesSent,
    fps: maxFps,
    bitrateKbps: totalBitrate,
    elapsedSeconds: startedAtMs > 0 ? Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)) : 0,
    frames: totalFrames,
    droppedFrames,
    message,
    error: firstError,
    targets: relays.map((r) => ({
      platform: r.platform,
      state: r.state,
      fps: r.fps,
      bitrateKbps: r.bitrateKbps,
      frames: r.frames,
      droppedFrames: r.droppedFrames,
      encoder: r.encoder,
      resolution: r.resolution,
      targetFps: r.targetFps,
      targetBitrateKbps: r.targetBitrateKbps,
      message: r.message,
      error: r.error,
    })),
  };
}

function buildTelemetry(): StreamTelemetry {
  const sessions = Array.from(activeSessions.values());
  const allRelays = sessions.flatMap((s) => s.relays);
  const totalBytes = sessions.reduce((sum, s) => sum + s.bytesSent, 0);
  const earliestStart = sessions.reduce(
    (min, s) => (s.startedAtMs > 0 && (min === 0 || s.startedAtMs < min) ? s.startedAtMs : min),
    0
  );
  return buildTelemetryForRelays(allRelays, totalBytes, earliestStart);
}

function sendJson(ws: WebSocket | null, payload: Record<string, unknown>) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // ignore closed socket race
  }
}

function sendSessionStatus(session: RelaySession) {
  sendJson(session.ws, {
    type: 'status',
    ...buildTelemetryForRelays(session.relays, session.bytesSent, session.startedAtMs),
  });
}

function stopSession(ws: WebSocket, reason = 'Stream ended') {
  const session = activeSessions.get(ws);
  if (!session) return;
  activeSessions.delete(ws);

  for (const relay of session.relays) {
    relay.state = 'stopping';
    relay.message = reason;
    const proc = relay.proc;
    if (!proc) continue;
    try {
      if (!proc.stdin.destroyed) proc.stdin.end();
    } catch {
      // ignore
    }
    if (proc.exitCode !== null) continue;
    const killTimer = setTimeout(() => {
      if (!proc.killed) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 3000);
    proc.once('close', () => clearTimeout(killTimer));
  }

  sendJson(ws, {
    type: 'status',
    state: 'idle',
    bytesSent: session.bytesSent,
    fps: 0,
    bitrateKbps: 0,
    elapsedSeconds: 0,
    frames: 0,
    droppedFrames: 0,
    message: reason,
    error: null,
    targets: [],
  });
}

function stopAllRelays(reason = 'Stream ended') {
  for (const ws of Array.from(activeSessions.keys())) {
    stopSession(ws, reason);
  }
}

function sendPgmOutputStatus(session: PgmOutputSession) {
  sendJson(session.ws, {
    type: 'status',
    id: session.id,
    state: session.state,
    bytesSent: session.bytesSent,
    fps: session.fps,
    bitrateKbps: session.bitrateKbps,
    elapsedSeconds: Math.max(0, Math.floor((Date.now() - session.startedAtMs) / 1000)),
    frames: session.frames,
    droppedFrames: session.droppedFrames,
    resolution: session.resolution,
    encoder: session.encoder,
    message: session.message,
    error: session.error,
  });
}

function stopPgmOutput(ws: WebSocket, reason = 'Output stopped') {
  const session = pgmOutputsBySocket.get(ws);
  if (!session || session.stopping) return;
  session.stopping = true;
  session.state = 'stopping';
  session.message = reason;
  if (activePgmOutputs.get(session.id) === session) activePgmOutputs.delete(session.id);
  pgmOutputsBySocket.delete(ws);
  sendPgmOutputStatus(session);

  const proc = session.proc;
  if (!proc) return;
  try {
    if (!proc.stdin.destroyed) proc.stdin.end();
  } catch {
    // The FFmpeg input may already be closed.
  }
  if (proc.exitCode !== null) return;
  const killTimer = setTimeout(() => {
    if (proc.exitCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // The child may have exited between the check and signal.
      }
    }
  }, 3000);
  proc.once('close', () => clearTimeout(killTimer));
}

function stopAllPgmOutputs(reason = 'Output stopped') {
  for (const [ws] of Array.from(pgmOutputsBySocket.entries())) {
    stopPgmOutput(ws, reason);
  }
}

function isAllowedOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const forwardedHost = String(req.headers['x-forwarded-host'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const host = String(req.headers.host || '').toLowerCase();
    return originHost === host || (forwardedHost !== '' && originHost === forwardedHost);
  } catch {
    return false;
  }
}

async function main() {
  await checkFfmpeg();
  await checkFfmpegProtocols();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '64kb' }));
  app.use(cookieParser());

  // --- Lightweight health check (used by desktop shell & monitoring) ---
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      app: 'Brynetic Church Live',
      desktop: isDesktopMode,
      ffmpegAvailable,
    });
  });

  app.get('/api/output/clients', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const now = Date.now();
    const activeModes = Array.from(playoutOutputReaders.entries())
      .filter(([, lastRequest]) => now - lastRequest < 1500)
      .map(([mode]) => mode);
    res.json({ activeModes });
  });

  app.get('/api/output/frame/:mode', (req, res) => {
    const mode = req.params['mode'];
    if (!PLAYOUT_OUTPUT_MODES.has(mode)) {
      res.status(404).end();
      return;
    }
    playoutOutputReaders.set(mode, Date.now());
    const frame = playoutOutputFrames.get(mode);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (!frame) {
      res.status(204).end();
      return;
    }
    res.type('image/webp').send(frame);
  });

  app.post('/api/output/frame/:mode', express.raw({ type: 'image/webp', limit: '2mb' }), (req, res) => {
    if (!isAllowedOrigin(req)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }

    const mode = req.params['mode'];
    if (!PLAYOUT_OUTPUT_MODES.has(mode)) {
      res.status(404).end();
      return;
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(400).json({ error: 'A WebP playout frame is required.' });
      return;
    }

    playoutOutputFrames.set(mode, req.body);
    res.status(204).end();
  });

  // --- Multi-Version Bible API Routes (MSG, KJV, NKJV, Luganda, ASV, AMP, NIV, ESV, NLT, CSB, NASB, WEB) ---
  app.use('/api/bible', createBibleRouter());

  const QR_COOKIE_NAME = 'tiktok_qr_nonce';
  const QR_COOKIE_OPTIONS = {
    ...BASE_COOKIE_OPTIONS,
    path: '/api/auth/tiktok/qrcode',
    maxAge: 5 * 60 * 1000,
  };

  async function fetchTikTokUserProfile(accessToken: string): Promise<{ displayName: string; avatarUrl: string }> {
    let displayName = 'TikTok Creator';
    let avatarUrl = '';
    try {
      const profileResp = await fetch(
        'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url',
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );
      if (profileResp.ok) {
        const profileJson = (await profileResp.json()) as {
          data?: { user?: { display_name?: string; avatar_url?: string } };
        };
        displayName = (profileJson.data?.user?.display_name || displayName).slice(0, 64);
        avatarUrl = safeHttpsUrl(profileJson.data?.user?.avatar_url);
      }
    } catch {
      // non-fatal profile fetch error
    }
    return { displayName, avatarUrl };
  }

  async function refreshTikTokSession(
    sessionId: string,
    session: TikTokSessionEntry
  ): Promise<TikTokSessionEntry | null> {
    const now = Date.now();
    if ((session.accessTokenExpiresAt ?? 0) > now + 60_000) return session;
    if (!session.refreshToken || (session.refreshTokenExpiresAt ?? 0) <= now) return null;

    const { clientKey, clientSecret } = getTikTokCredentials();
    if (!clientKey || !clientSecret) return null;
    try {
      const response = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Cache-Control': 'no-cache',
        },
        body: new URLSearchParams({
          client_key: clientKey,
          client_secret: clientSecret,
          grant_type: 'refresh_token',
          refresh_token: session.refreshToken,
        }),
      });
      const tokenData = (await response.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        refresh_expires_in?: number;
        open_id?: string;
        error?: string;
        log_id?: string;
      };
      if (!response.ok || !tokenData.access_token) {
        logTikTokOAuthFailure('token refresh rejected', tokenData.error, tokenData.log_id);
        return null;
      }

      const refreshedAt = Date.now();
      saveTikTokSession(sessionId, {
        accessToken: tokenData.access_token,
        accessTokenExpiresAt: refreshedAt + Math.max(60, Number(tokenData.expires_in) || 0) * 1000,
        refreshToken: tokenData.refresh_token || session.refreshToken,
        refreshTokenExpiresAt: tokenData.refresh_expires_in
          ? refreshedAt + Number(tokenData.refresh_expires_in) * 1000
          : session.refreshTokenExpiresAt,
        openId: tokenData.open_id || session.openId,
        displayName: session.displayName,
        avatarUrl: session.avatarUrl,
        expiresAt: session.expiresAt,
      });
      return getTikTokSession(sessionId);
    } catch {
      return session.accessTokenExpiresAt && session.accessTokenExpiresAt > Date.now()
        ? session
        : null;
    }
  }

  // --- TikTok OAuth 2.0 Popup & QR Code Login Routes ---
  app.get('/api/auth/tiktok/status', async (req, res) => {
    const { clientKey, clientSecret } = getTikTokCredentials();
    const redirect = getTikTokRedirectConfiguration();
    const sid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
    let session = getTikTokSession(sid);
    let reauthRequired = false;
    if (session && sid) {
      session = await refreshTikTokSession(sid, session);
      if (!session) {
        reauthRequired = true;
        deleteTikTokSession(sid);
        res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
      }
    }
    res.json({
      configured: Boolean(clientKey && clientSecret),
      connected: Boolean(session),
      reauthRequired,
      displayName: session?.displayName || '',
      avatarUrl: safeHttpsUrl(session?.avatarUrl),
      redirectUri: redirect.redirectUri,
      registeredRedirectUri: redirect.registeredRedirectUri,
      redirectUriMode: redirect.mode,
      redirectUriValid: redirect.valid,
      redirectUriError: redirect.error,
      autoSettings: DEFAULT_TIKTOK_AUTO_SETTINGS,
    });
  });

  app.post('/api/auth/tiktok/qrcode', async (req, res) => {
    if (!isAllowedOAuthOrigin(req.headers.origin)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    const { clientKey, clientSecret } = getTikTokCredentials();
    if (!clientKey || !clientSecret) {
      res.status(503).json({
        error: 'TikTok credentials are not configured yet. Add TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET in Settings > Secrets.',
      });
      return;
    }
    const redirect = getTikTokRedirectConfiguration();
    if (!redirect.valid) {
      res.status(400).json({ error: redirect.error });
      return;
    }

    try {
      const state = crypto.randomBytes(24).toString('hex');
      const clientTicket = crypto.randomBytes(12).toString('hex');

      const qrResp = await fetch('https://open.tiktokapis.com/v2/oauth/get_qrcode/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Cache-Control': 'no-cache',
        },
        body: new URLSearchParams({
          client_key: clientKey,
          scope: 'user.info.basic',
          state,
        }),
      });

      const qrData = (await qrResp.json()) as {
        data?: {
          scan_qrcode_url?: string;
          token?: string;
          error_code?: number;
          description?: string;
        };
        error?: { code?: string; message?: string; log_id?: string };
      };

      const scanUrlRaw = qrData.data?.scan_qrcode_url;
      const qrToken = qrData.data?.token;
      if (!qrResp.ok || !scanUrlRaw || !qrToken) {
        logTikTokOAuthFailure(
          'QR authorization request rejected',
          qrData.data?.error_code?.toString() || qrData.error?.code,
          qrData.error?.log_id
        );
        const msg = safeTikTokErrorText(
          qrData.data?.description ||
          qrData.error?.message ||
          'TikTok QR login is not enabled on this developer app yet. Use Login with TikTok instead, or enable Login Kit QR Code in your TikTok Developer Portal.'
        );
        res.status(400).json({ error: msg });
        return;
      }

      // Bind our server-generated client_ticket into the TikTok deep-link URL
      const finalScanUrl = scanUrlRaw.includes('client_ticket=tobefilled')
        ? scanUrlRaw.replace('client_ticket=tobefilled', `client_ticket=${encodeURIComponent(clientTicket)}`)
        : scanUrlRaw.includes('client_ticket=')
        ? scanUrlRaw.replace(/client_ticket=[^&]*/, `client_ticket=${encodeURIComponent(clientTicket)}`)
        : `${scanUrlRaw}${scanUrlRaw.includes('?') ? '&' : '?'}client_ticket=${encodeURIComponent(clientTicket)}`;

      const qrImageDataUrl = await QRCode.toDataURL(finalScanUrl, {
        width: 220,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: {
          dark: '#0B0E14',
          light: '#FFFFFF',
        },
      });

      const { qrSessionId, nonce, expiresInSeconds } = createQrSession(qrToken, clientTicket, state);
      res.cookie(QR_COOKIE_NAME, nonce, QR_COOKIE_OPTIONS);
      res.json({
        qrSessionId,
        qrImageDataUrl,
        expiresInSeconds,
      });
    } catch (err) {
      logTikTokOAuthFailure(
        'QR authorization request failed',
        undefined,
        undefined,
        err instanceof Error ? err.name : 'UnknownError'
      );
      res.status(500).json({ error: 'Could not generate TikTok QR code. Please try Login with TikTok.' });
    }
  });

  app.post('/api/auth/tiktok/qrcode/check', async (req, res) => {
    if (!isAllowedOAuthOrigin(req.headers.origin)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    const { clientKey, clientSecret } = getTikTokCredentials();
    if (!clientKey || !clientSecret) {
      res.status(503).json({ error: 'TikTok credentials are not configured.' });
      return;
    }

    const qrSessionId = typeof req.body?.qrSessionId === 'string' ? req.body.qrSessionId : '';
    const nonce = req.cookies?.[QR_COOKIE_NAME] as string | undefined;
    const qrSession = getVerifiedQrSession(qrSessionId, nonce);
    if (!qrSession) {
      res.status(400).json({ status: 'expired', error: 'QR code expired. Generate a new one.' });
      return;
    }

    try {
      const checkResp = await fetch('https://open.tiktokapis.com/v2/oauth/check_qrcode/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Cache-Control': 'no-cache',
        },
        body: new URLSearchParams({
          client_key: clientKey,
          client_secret: clientSecret,
          token: qrSession.token,
        }),
      });

      const checkJson = (await checkResp.json()) as {
        data?: {
          status?: string;
          code?: string;
          client_ticket?: string;
          state?: string;
          description?: string;
        };
        error?: { code?: string; message?: string; log_id?: string };
      };

      if (!checkResp.ok) {
        logTikTokOAuthFailure(
          'QR status request rejected',
          checkJson.error?.code,
          checkJson.error?.log_id
        );
        res.status(502).json({
          status: 'error',
          error: safeTikTokErrorText(checkJson.error?.message) || 'TikTok could not check this QR login.',
        });
        return;
      }

      const data = checkJson.data;
      const status = (data?.status || '').toLowerCase();

      if (data?.client_ticket && !constantTimeMatch(data.client_ticket, qrSession.clientTicket)) {
        deleteQrSession(qrSessionId);
        res.clearCookie(QR_COOKIE_NAME, { ...BASE_COOKIE_OPTIONS, path: '/api/auth/tiktok/qrcode' });
        res.status(400).json({ status: 'error', error: 'QR verification failed. Please retry.' });
        return;
      }

      if (status === 'expired' || status === 'utilised') {
        deleteQrSession(qrSessionId);
        res.clearCookie(QR_COOKIE_NAME, { ...BASE_COOKIE_OPTIONS, path: '/api/auth/tiktok/qrcode' });
        res.json({ status: 'expired' });
        return;
      }

      if (status === 'confirmed' && data?.code) {
        if (data.state && !constantTimeMatch(data.state, qrSession.state)) {
          deleteQrSession(qrSessionId);
          res.clearCookie(QR_COOKIE_NAME, { ...BASE_COOKIE_OPTIONS, path: '/api/auth/tiktok/qrcode' });
          res.status(400).json({ status: 'error', error: 'QR state verification failed.' });
          return;
        }

        const tokenResp = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Cache-Control': 'no-cache',
          },
          body: new URLSearchParams({
            client_key: clientKey,
            client_secret: clientSecret,
            code: data.code,
            grant_type: 'authorization_code',
            redirect_uri: getTikTokRedirectConfiguration().redirectUri,
          }),
        });

        const tokenData = (await tokenResp.json()) as {
          access_token?: string;
          expires_in?: number;
          refresh_token?: string;
          refresh_expires_in?: number;
          open_id?: string;
          error_description?: string;
          error?: string;
          log_id?: string;
        };

        deleteQrSession(qrSessionId);
        res.clearCookie(QR_COOKIE_NAME, { ...BASE_COOKIE_OPTIONS, path: '/api/auth/tiktok/qrcode' });

        if (!tokenResp.ok || !tokenData.access_token) {
          logTikTokOAuthFailure('QR token exchange rejected', tokenData.error, tokenData.log_id);
          res.status(400).json({
            status: 'error',
            error:
              safeTikTokErrorText(tokenData.error_description, [data.code]) ||
              'TikTok rejected the QR token exchange. Confirm the registered callback URI and retry.',
          });
          return;
        }

        const { displayName, avatarUrl } = await fetchTikTokUserProfile(tokenData.access_token);
        const sessionId = crypto.randomBytes(32).toString('hex');
        const tokenReceivedAt = Date.now();
        saveTikTokSession(sessionId, {
          accessToken: tokenData.access_token,
          accessTokenExpiresAt:
            tokenReceivedAt + Math.max(60, Number(tokenData.expires_in) || 86_400) * 1000,
          refreshToken: tokenData.refresh_token,
          refreshTokenExpiresAt: tokenData.refresh_expires_in
            ? tokenReceivedAt + Number(tokenData.refresh_expires_in) * 1000
            : undefined,
          openId: tokenData.open_id || '',
          displayName,
          avatarUrl,
        });

        res.cookie(SESSION_COOKIE_NAME, sessionId, {
          ...BASE_COOKIE_OPTIONS,
          maxAge: 7 * 24 * 60 * 60 * 1000,
        });
        res.json({
          status: 'confirmed',
          connected: true,
          displayName,
          avatarUrl,
          autoSettings: DEFAULT_TIKTOK_AUTO_SETTINGS,
        });
        return;
      }

      res.json({ status: status === 'scanned' ? 'scanned' : 'new' });
    } catch (err) {
      logTikTokOAuthFailure(
        'QR status check failed',
        undefined,
        undefined,
        err instanceof Error ? err.name : 'UnknownError'
      );
      res.status(500).json({ status: 'error', error: 'Could not verify TikTok QR code status.' });
    }
  });

  app.get('/api/auth/tiktok/url', (_req, res) => {
    const { clientKey, clientSecret } = getTikTokCredentials();
    if (!clientKey || !clientSecret) {
      res.status(503).json({
        error:
          'TikTok OAuth is not configured yet. Add TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET in Settings > Secrets, or connect with a TikTok Live Server URL & Stream Key.',
      });
      return;
    }

    const redirect = getTikTokRedirectConfiguration();
    if (!redirect.valid) {
      res.status(400).json({ error: redirect.error });
      return;
    }

    const { state, nonce, codeChallenge } = createOAuthState();
    res.cookie(STATE_COOKIE_NAME, nonce, {
      ...STATE_COOKIE_BASE,
      maxAge: 10 * 60 * 1000,
    });

    res.json({
      url: createTikTokAuthorizationUrl(clientKey, redirect.redirectUri, state, codeChallenge),
    });
  });

  app.get(['/auth/callback', '/auth/callback/'], async (req, res) => {
    const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
    const errorDescription =
      typeof req.query['error_description'] === 'string'
        ? req.query['error_description']
        : undefined;
    const logId = typeof req.query['log_id'] === 'string' ? req.query['log_id'] : undefined;
    const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
    const stateNonce = req.cookies?.[STATE_COOKIE_NAME] as string | undefined;

    res.clearCookie(STATE_COOKIE_NAME, STATE_COOKIE_BASE);

    const check = consumeOAuthState(state, stateNonce);
    if (!check.valid) {
      logTikTokOAuthFailure('callback state validation failed');
      res
        .status(400)
        .type('html')
        .send(
          renderOAuthCallbackHtml(
            false,
            'TikTok authorization state was invalid or expired. Please start login again.'
          )
        );
      return;
    }
    if (error) {
      logTikTokOAuthFailure('authorization rejected', error, logId);
      res
        .status(400)
        .type('html')
        .send(
          renderOAuthCallbackHtml(
            false,
            safeTikTokErrorText(errorDescription, [code || '', state || '']) ||
              `TikTok authorization failed (${safeTikTokErrorText(error)}).`
          )
        );
      return;
    }
    if (!code) {
      logTikTokOAuthFailure('authorization callback did not include a code');
      res
        .status(400)
        .type('html')
        .send(renderOAuthCallbackHtml(false, 'TikTok did not return an authorization code. Please try again.'));
      return;
    }

    try {
      const { clientKey, clientSecret } = getTikTokCredentials();
      const redirect = getTikTokRedirectConfiguration();
      if (!clientKey || !clientSecret) {
        res
          .status(503)
          .type('html')
          .send(renderOAuthCallbackHtml(false, 'TikTok credentials are not configured on this app.'));
        return;
      }
      if (!redirect.valid) {
        res.status(400).type('html').send(renderOAuthCallbackHtml(false, redirect.error));
        return;
      }

      const tokenResp = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Cache-Control': 'no-cache',
        },
        body: new URLSearchParams({
          client_key: clientKey,
          client_secret: clientSecret,
          code,
          grant_type: 'authorization_code',
          redirect_uri: redirect.redirectUri,
          code_verifier: check.codeVerifier,
        }),
      });

      const tokenData = (await tokenResp.json()) as {
        access_token?: string;
        expires_in?: number;
        refresh_token?: string;
        refresh_expires_in?: number;
        open_id?: string;
        error_description?: string;
        error?: string;
        log_id?: string;
      };

      if (!tokenResp.ok || !tokenData.access_token) {
        logTikTokOAuthFailure('token exchange rejected', tokenData.error, tokenData.log_id);
        const message =
          safeTikTokErrorText(tokenData.error_description, [code, check.codeVerifier]) ||
          'TikTok rejected the token exchange. Confirm the registered callback URI and retry.';
        res.status(400).type('html').send(renderOAuthCallbackHtml(false, message));
        return;
      }

      const { displayName, avatarUrl } = await fetchTikTokUserProfile(tokenData.access_token);

      const sessionId = crypto.randomBytes(32).toString('hex');
      const tokenReceivedAt = Date.now();
      saveTikTokSession(sessionId, {
        accessToken: tokenData.access_token,
        accessTokenExpiresAt:
          tokenReceivedAt + Math.max(60, Number(tokenData.expires_in) || 86_400) * 1000,
        refreshToken: tokenData.refresh_token,
        refreshTokenExpiresAt: tokenData.refresh_expires_in
          ? tokenReceivedAt + Number(tokenData.refresh_expires_in) * 1000
          : undefined,
        openId: tokenData.open_id || '',
        displayName,
        avatarUrl,
      });

      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...BASE_COOKIE_OPTIONS,
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
      res.type('html').send(renderOAuthCallbackHtml(true));
    } catch (err) {
      logTikTokOAuthFailure(
        'token exchange request failed',
        undefined,
        undefined,
        err instanceof Error ? err.name : 'UnknownError'
      );
      res
        .status(502)
        .type('html')
        .send(renderOAuthCallbackHtml(false, 'Could not reach TikTok to complete login. Please retry.'));
    }
  });

  app.post('/api/auth/tiktok/logout', (req, res) => {
    if (!isAllowedOAuthOrigin(req.headers.origin)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    const sid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
    deleteTikTokSession(sid);
    res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
    res.json({ ok: true });
  });

  // --- Streaming Status & Control Routes ---
  app.get('/api/stream/status', (_req, res) => {
    const telemetry = buildTelemetry();
    res.json({
      ffmpegAvailable,
      ffmpegVersion: ffmpegVersion ? ffmpegVersion.slice(0, 64) : '',
      encoders: ffmpegEncoders,
      active: telemetry.state === 'live' || telemetry.state === 'connecting',
      ...telemetry,
    });
  });

  app.get('/api/pgm/outputs/capabilities', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ffmpegAvailable,
      rtmpAvailable: ffmpegRtmpAvailable,
      srtAvailable: ffmpegSrtAvailable,
      encoders: ffmpegEncoders,
    });
  });

  app.post('/api/stream/test', async (req, res) => {
    if (!isAllowedOrigin(req)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    if (req.body?.platform !== 'tiktok') {
      res.status(400).json({ error: 'Connection test is currently available for TikTok LIVE only.' });
      return;
    }
    const result = await testTikTokIngest(req.body?.rtmpUrl);
    if (!result.ok) {
      res.status(502).json({ error: result.error });
      return;
    }
    res.json({
      ok: true,
      host: result.host,
      message: `TikTok ingest host ${result.host} is reachable. The stream key is validated only when a stream starts.`,
    });
  });

  app.post('/api/stream/stop', (req, res) => {
    if (!isAllowedOrigin(req)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    stopAllRelays('Stopped by operator');
    res.json({ ok: true });
  });

  // --- Recording Format Conversion Route (WebM -> MP4 / MKV / WebM via FFmpeg) ---
  app.post(
    '/api/media/normalize',
    async (req, res) => {
      if (!isAllowedOrigin(req)) {
        res.status(403).json({ error: 'Forbidden origin' });
        return;
      }
      if (!ffmpegAvailable) {
        res.status(503).json({ error: 'FFmpeg is unavailable. Browser-only formats cannot be converted.' });
        return;
      }

      const id = crypto.randomUUID();
      const inPath = path.join(os.tmpdir(), `sanctuary-video-in-${id}`);
      const outPath = path.join(os.tmpdir(), `sanctuary-video-out-${id}.mp4`);
      const maxInputBytes = 8 * 1024 * 1024 * 1024;
      const contentLength = Number(req.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > maxInputBytes) {
        res.status(413).json({ error: 'Video exceeds the 8 GB conversion limit.' });
        return;
      }

      const cleanup = () => {
        fs.promises.unlink(inPath).catch(() => {});
        fs.promises.unlink(outPath).catch(() => {});
      };

      try {
        let inputBytes = 0;
        const inputLimiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            inputBytes += chunk.length;
            if (inputBytes > maxInputBytes) {
              callback(new Error('Video exceeds the 8 GB conversion limit.'));
            } else {
              callback(null, chunk);
            }
          },
        });
        await pipeline(req, inputLimiter, fs.createWriteStream(inPath, { flags: 'wx' }));
        if (inputBytes === 0) {
          cleanup();
          res.status(400).json({ error: 'Empty video payload.' });
          return;
        }

        const args = [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          inPath,
          '-map',
          '0:v:0',
          '-map',
          '0:a?',
          '-sn',
          '-dn',
          '-map_metadata',
          '-1',
          '-vf',
          'format=yuv420p',
          '-c:v',
          'libx264',
          '-preset',
          'medium',
          '-crf',
          '18',
          '-profile:v',
          'high',
          '-tag:v',
          'avc1',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-ar',
          '48000',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart',
          outPath,
        ];

        const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const proc = spawn(FFMPEG_BIN, args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
          let stderr = '';
          let settled = false;
          const timeout = setTimeout(() => {
            if (!settled) {
              settled = true;
              try {
                proc.kill('SIGKILL');
              } catch {}
              resolve({ code: -1, stderr: 'Video normalization timed out.' });
            }
          }, 3_600_000);
          proc.stderr.on('data', (chunk: Buffer) => {
            if (stderr.length < 4000) stderr += chunk.toString('utf8');
          });
          proc.on('error', (error) => {
            clearTimeout(timeout);
            if (!settled) {
              settled = true;
              resolve({ code: -1, stderr: error.message });
            }
          });
          proc.on('close', (code) => {
            clearTimeout(timeout);
            if (!settled) {
              settled = true;
              resolve({ code, stderr });
            }
          });
        });

        if (result.code !== 0) {
          cleanup();
          res.status(422).json({
            error: result.stderr.trim().slice(0, 500) || 'FFmpeg could not decode or convert this video.',
          });
          return;
        }

        const stat = await fs.promises.stat(outPath);
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('X-Video-Normalized', '1');
        const stream = fs.createReadStream(outPath);
        stream.on('close', cleanup);
        stream.on('error', () => {
          cleanup();
          if (!res.headersSent) res.status(500).end();
        });
        stream.pipe(res);
      } catch (error) {
        cleanup();
        const message = error instanceof Error ? error.message : 'Video normalization failed.';
        res.status(message.includes('8 GB') ? 413 : 500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/recordings/convert',
    async (req, res) => {
      if (!isAllowedOrigin(req)) {
        res.status(403).json({ error: 'Forbidden origin' });
        return;
      }
      if (!ffmpegAvailable) {
        res.status(503).json({ error: 'FFmpeg is unavailable on the server for format conversion.' });
        return;
      }
      const rawFormat = String(req.query['format'] || 'mp4').toLowerCase();
      const targetFormat = rawFormat === 'mkv' ? 'mkv' : rawFormat === 'webm' ? 'webm' : 'mp4';
      const preset = String(req.query['preset'] || 'intelligent-quality');
      const encoder = String(req.query['encoder'] || 'auto');
      const rateControl = String(req.query['rateControl'] || 'cbr');
      const bitrateKbps = Math.max(250, Math.min(100000, Number(req.query['bitrate']) || 5000));
      const qualityLevel = Math.max(1, Math.min(51, Number(req.query['quality']) || 20));
      const targetUsage = String(req.query['targetUsage'] || 'tu4');
      const profile = String(req.query['profile'] || 'high');
      const keyframeSeconds = Math.max(1, Math.min(10, Number(req.query['keyframeSeconds']) || 2));
      const latency = String(req.query['latency'] || 'normal');
      const bFrames = Math.max(0, Math.min(16, Number(req.query['bFrames']) || 3));
      const audioTrack = Number(req.query['audioTrack']) === 1 ? 1 : 1;
      const audioBitrateKbps = Math.max(64, Math.min(320, Number(req.query['audioBitrate']) || 192));
      const recordingResolution = String(req.query['resolution'] || '1280x720');
      const recordingFps = Number(req.query['fps']) === 60 ? 60 : 30;
      const sourceContentType = String(req.headers['content-type'] || '').toLowerCase();


      const id = crypto.randomUUID();
      const tmpDir = os.tmpdir();
      const inPath = path.join(tmpDir, `sanctuary-in-${id}.bin`);
      const outPath = path.join(tmpDir, `sanctuary-out-${id}.${targetFormat}`);
      const maxInputBytes = 8 * 1024 * 1024 * 1024;
      const contentLength = Number(req.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > maxInputBytes) {
        res.status(413).json({ error: 'Recording conversion input exceeds the 8 GB limit.' });
        return;
      }

      const runFfmpeg = (args: string[]): Promise<{ code: number | null; stderr: string }> =>
        new Promise((resolve) => {
          const proc = spawn(FFMPEG_BIN, args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
          let stderr = '';
          let settled = false;
          const timeout = setTimeout(() => {
            if (!settled) {
              settled = true;
              try {
                proc.kill('SIGKILL');
              } catch {}
              resolve({ code: -1, stderr: 'FFmpeg conversion timed out.' });
            }
          }, 3_600_000);
          proc.stderr.on('data', (chunk: Buffer) => {
            if (stderr.length < 4000) stderr += chunk.toString('utf8');
          });
          proc.on('error', (err) => {
            clearTimeout(timeout);
            if (!settled) {
              settled = true;
              resolve({ code: -1, stderr: err.message });
            }
          });
          proc.on('close', (code) => {
            clearTimeout(timeout);
            if (!settled) {
              settled = true;
              resolve({ code, stderr });
            }
          });
        });

      const cleanup = () => {
        fs.promises.unlink(inPath).catch(() => {});
        fs.promises.unlink(outPath).catch(() => {});
      };

      try {
        let inputBytes = 0;
        const inputLimiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            inputBytes += chunk.length;
            if (inputBytes > maxInputBytes) {
              callback(new Error('Recording conversion input exceeds the 8 GB limit.'));
            } else {
              callback(null, chunk);
            }
          },
        });
        await pipeline(req, inputLimiter, fs.createWriteStream(inPath, { flags: 'wx' }));
        if (inputBytes === 0) {
          cleanup();
          res.status(400).json({ error: 'Empty recording payload.' });
          return;
        }

        let args: string[];
        const canStreamCopy =
          targetFormat === 'mkv'
          || (targetFormat === 'mp4'
            && (sourceContentType.includes('mp4') || sourceContentType.includes('avc')));

        if (canStreamCopy) {
          args = [
            '-y', '-hide_banner', '-loglevel', 'error',
            '-fflags', '+genpts',
            '-i', inPath,
            '-map', '0:v:0',
            '-map', `0:a:${audioTrack - 1}?`,
            '-c', 'copy',
            outPath,
          ];
        } else if (targetFormat === 'webm') {
          args = [
            '-y', '-hide_banner', '-loglevel', 'error',
            '-fflags', '+genpts',
            '-i', inPath,
            '-map', '0:v:0', '-map', '0:a?',
            '-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0', '-deadline', 'good', '-cpu-used', '2',
            '-c:a', 'libopus', '-b:a', '192k',
            outPath,
          ];
        } else {
          let encoderName = 'libx264';
          if (encoder === 'qsv' && ffmpegEncoders.qsv) encoderName = 'h264_qsv';
          else if (encoder === 'nvenc' && ffmpegEncoders.nvenc) encoderName = 'h264_nvenc';
          else if (encoder === 'amf' && ffmpegEncoders.amf) encoderName = 'h264_amf';

          const targetDimensions =
            recordingResolution === '1920x1080' ? '1920:1080'
            : recordingResolution === '854x480' ? '854:480'
            : recordingResolution === '640x360' ? '640:360'
            : '1280:720';
          args = [
            '-y', '-hide_banner', '-loglevel', 'error',
            '-fflags', '+genpts',
            '-i', inPath,
            '-map', '0:v:0', '-map', `0:a:${audioTrack - 1}?`,
            '-vf', `scale=${targetDimensions}:force_original_aspect_ratio=decrease,pad=${targetDimensions}:(ow-iw)/2:(oh-ih)/2`,
            '-r', String(recordingFps),
            '-c:v', encoderName,
            '-pix_fmt', 'yuv420p',
            '-profile:v', profile,
            '-g', String(recordingFps * keyframeSeconds),
            '-keyint_min', String(recordingFps * keyframeSeconds),
            '-sc_threshold', '0',
            '-bf', String(bFrames),
            '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', `${audioBitrateKbps}k`,
          ];

          if (rateControl === 'cbr') {
            args.push('-b:v', `${bitrateKbps}k`, '-minrate', `${bitrateKbps}k`, '-maxrate', `${bitrateKbps}k`, '-bufsize', `${bitrateKbps * 2}k`);
          } else if (rateControl === 'icq' && encoderName === 'h264_qsv') {
            args.push('-rc', 'icq', '-global_quality', String(qualityLevel));
          } else if (rateControl === 'cqp') {
            args.push('-rc', 'cqp', '-qp', String(qualityLevel));
          } else if (rateControl === 'crf') {
            args.push('-crf', String(qualityLevel), '-b:v', '0');
          }

          if (encoderName === 'h264_qsv') {
            const qsvPreset = targetUsage === 'tu1' ? 'slow'
              : targetUsage === 'tu2' ? 'slower'
              : targetUsage === 'tu3' ? 'medium'
              : targetUsage === 'tu4' ? 'medium'
              : targetUsage === 'tu5' ? 'fast'
              : targetUsage === 'tu6' ? 'faster'
              : 'veryfast';
            args.push('-preset', qsvPreset, '-look_ahead', latency === 'low' ? '0' : '1');
          } else if (encoderName === 'h264_nvenc') {
            args.push('-preset', preset === 'obs-reference' ? 'p4' : 'p6', '-tune', latency === 'low' ? 'ull' : 'hq');
          } else if (encoderName === 'h264_amf') {
            args.push('-quality', preset === 'automatic-performance' ? 'speed' : 'quality');
          } else {
            args.push('-preset', preset === 'automatic-performance' ? 'veryfast' : preset === 'intelligent-quality' ? 'slow' : 'faster');
          }

          if (targetFormat === 'mp4') args.push('-movflags', '+faststart');
          args.push(outPath);
        }

        let result = await runFfmpeg(args);
        if (result.code !== 0) {
          cleanup();
          res.status(500).json({
            error: result.stderr.trim().slice(0, 220) || `FFmpeg conversion to ${targetFormat} failed.`,
          });
          return;
        }

        const stat = await fs.promises.stat(outPath);
        const contentType =
          targetFormat === 'mp4'
            ? 'video/mp4'
            : targetFormat === 'mkv'
            ? 'video/x-matroska'
            : 'video/webm';

        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('X-Converted-Format', targetFormat);
        if (preset === 'obs-reference' && encoder === 'qsv' && !ffmpegEncoders.qsv) {
          res.setHeader(
            'X-Recording-Warning',
            'Intel Quick Sync was not detected. This recording is not being falsely labeled or encoded as Quick Sync.'
          );
        }

        const stream = fs.createReadStream(outPath);
        stream.on('close', cleanup);
        stream.on('error', () => {
          cleanup();
          if (!res.headersSent) res.status(500).end();
        });
        stream.pipe(res);
      } catch (err) {
        cleanup();
        const message = err instanceof Error ? err.message : 'Recording conversion failed.';
        res.status(message.includes('exceeds the 8 GB limit') ? 413 : 500).json({ error: message });
      }
    }
  );

  // --- Server-Side Recording Save Destination (sandboxed inside RECORDINGS_DIR or ./recordings/) ---
  const SERVER_RECORDINGS_ROOT = path.resolve(
    process.env['RECORDINGS_DIR'] || path.join(process.cwd(), 'recordings')
  );

  const sanitizeSubfolder = (raw: unknown): string => {
    if (typeof raw !== 'string') return '';
    return raw
      .split(/[\\/]+/)
      .map((seg) => seg.trim().replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^\.+/, ''))
      .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
      .slice(0, 4)
      .join(path.sep);
  };

  const sanitizeFilename = (raw: unknown): string => {
    const base = typeof raw === 'string' ? path.basename(raw.trim()) : '';
    const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^\.+/, '');
    if (!cleaned) return `recording-${Date.now()}.webm`;
    const ext = path.extname(cleaned).toLowerCase();
    if (ext === '.mp4' || ext === '.mkv' || ext === '.webm') return cleaned;
    return `${cleaned}.webm`;
  };

  const ensureInsideRoot = (candidate: string): string | null => {
    const resolved = path.resolve(candidate);
    if (resolved === SERVER_RECORDINGS_ROOT || resolved.startsWith(SERVER_RECORDINGS_ROOT + path.sep)) {
      return resolved;
    }
    return null;
  };

  app.get('/api/recordings/server-info', async (_req, res) => {
    try {
      await fs.promises.mkdir(SERVER_RECORDINGS_ROOT, { recursive: true });
      const entries = await fs.promises.readdir(SERVER_RECORDINGS_ROOT, { withFileTypes: true });
      const subfolders = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort();
      res.json({
        rootDir: SERVER_RECORDINGS_ROOT,
        subfolders,
      });
    } catch {
      res.json({
        rootDir: SERVER_RECORDINGS_ROOT,
        subfolders: [],
      });
    }
  });

  app.post(
    '/api/recordings/save',
    express.raw({ type: '*/*', limit: '250mb' }),
    async (req, res) => {
      if (!isAllowedOrigin(req)) {
        res.status(403).json({ error: 'Forbidden origin' });
        return;
      }
      const inputBuffer = req.body;
      if (!Buffer.isBuffer(inputBuffer) || inputBuffer.length === 0) {
        res.status(400).json({ error: 'Empty recording payload.' });
        return;
      }
      const safeSub = sanitizeSubfolder(req.query['subfolder']);
      const safeFile = sanitizeFilename(req.query['filename']);
      const targetDir = ensureInsideRoot(
        safeSub ? path.join(SERVER_RECORDINGS_ROOT, safeSub) : SERVER_RECORDINGS_ROOT
      );
      if (!targetDir) {
        res.status(400).json({ error: 'Invalid destination subfolder.' });
        return;
      }
      const targetFile = ensureInsideRoot(path.join(targetDir, safeFile));
      if (!targetFile) {
        res.status(400).json({ error: 'Invalid destination filename.' });
        return;
      }
      try {
        await fs.promises.mkdir(targetDir, { recursive: true });
        await fs.promises.writeFile(targetFile, inputBuffer);
        const rel = path.relative(SERVER_RECORDINGS_ROOT, targetFile).replace(/\\/g, '/');
        res.json({
          ok: true,
          fileName: safeFile,
          relativePath: isDesktopMode ? rel : `recordings/${rel}`,
          fullPath: targetFile,
          sizeBytes: inputBuffer.length,
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Could not save recording to server folder.',
        });
      }
    }
  );

  app.get('/api/recordings/files', async (_req, res) => {
    try {
      await fs.promises.mkdir(SERVER_RECORDINGS_ROOT, { recursive: true });
      const results: Array<{
        fileName: string;
        relativePath: string;
        subfolder: string;
        sizeBytes: number;
        modifiedAt: string;
      }> = [];
      const walk = async (dir: string, relPrefix: string) => {
        const items = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const item of items) {
          if (item.name.startsWith('.')) continue;
          const full = path.join(dir, item.name);
          const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
          if (item.isDirectory()) {
            if (relPrefix.split('/').length < 4) await walk(full, rel);
          } else if (/\.(mp4|mkv|webm)$/i.test(item.name)) {
            const st = await fs.promises.stat(full);
            results.push({
              fileName: item.name,
              relativePath: `recordings/${rel}`,
              subfolder: relPrefix,
              sizeBytes: st.size,
              modifiedAt: st.mtime.toISOString(),
            });
          }
        }
      };
      await walk(SERVER_RECORDINGS_ROOT, '');
      results.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
      res.json({ rootDir: SERVER_RECORDINGS_ROOT, files: results });
    } catch {
      res.json({ rootDir: SERVER_RECORDINGS_ROOT, files: [] });
    }
  });

  const server = http.createServer(app);

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.env['APP_DIST_DIR'] || path.join(process.cwd(), 'dist'));
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
    verifyClient: (info, done) => {
      if (!isAllowedOrigin(info.req)) {
        done(false, 403, 'Forbidden origin');
        return;
      }
      done(true);
    },
  });

  wss.on('connection', (ws: WebSocket) => {
    sendJson(ws, {
      type: 'ready',
      ffmpegAvailable,
      state: 'idle',
    });

    ws.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (!isBinary) {
        let msg: Record<string, unknown>;
        try {
          const text = Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.isBuffer(data)
            ? data.toString('utf8')
            : Buffer.from(data).toString('utf8');
          msg = JSON.parse(text) as Record<string, unknown>;
        } catch {
          sendJson(ws, { type: 'error', error: 'Invalid control message.' });
          return;
        }

        if (msg['type'] === 'stop') {
          stopSession(ws, 'Broadcast ended');
          return;
        }

        if (msg['type'] === 'clientStats') {
          const session = activeSessions.get(ws);
          const platform = msg['platform'];
          const droppedFrames = Number(msg['droppedFrames']);
          if (session && (platform === 'youtube' || platform === 'tiktok') && Number.isFinite(droppedFrames)) {
            for (const relay of session.relays) {
              if (relay.platform === platform) {
                relay.droppedFrames = Math.max(relay.droppedFrames, Math.max(0, Math.floor(droppedFrames)));
              }
            }
            sendSessionStatus(session);
          }
          return;
        }

        if (msg['type'] === 'mediaReady') {
          const session = activeSessions.get(ws);
          const platform = msg['platform'];
          if (session && (platform === 'youtube' || platform === 'tiktok')) {
            const relay = session.relays.find((item) => item.platform === platform);
            if (relay?.retryPending && relay.state !== 'stopping') {
              relay.startFfmpeg?.();
              sendSessionStatus(session);
            }
          }
          return;
        }

        if (msg['type'] === 'start') {
          if (!ffmpegAvailable) {
            sendJson(ws, {
              type: 'error',
              error: 'FFmpeg is not available on this server to relay RTMP/RTMPS video.',
            });
            return;
          }

          if (activeSessions.has(ws)) {
            stopSession(ws, 'Replaced by new broadcast session');
          }

          const rawTargets = Array.isArray(msg['targets'])
            ? (msg['targets'] as Array<{ platform?: string; rtmpUrl?: unknown; streamKey?: unknown }>)
            : [
                {
                  platform: 'youtube',
                  rtmpUrl: msg['rtmpUrl'],
                  streamKey: msg['streamKey'],
                },
              ];

          const validatedTargets: Array<{
            platform: StreamPlatform;
            fullUrl: string;
            sanitizedHost: string;
            streamKey: string;
          }> = [];

          for (const t of rawTargets) {
            const platform: StreamPlatform = t.platform === 'tiktok' ? 'tiktok' : 'youtube';
            const check = validateStreamTarget(platform, t.rtmpUrl, t.streamKey);
            if (!check.ok) {
              sendJson(ws, {
                type: 'status',
                state: 'error',
                bytesSent: 0,
                fps: 0,
                bitrateKbps: 0,
                elapsedSeconds: 0,
                frames: 0,
                message: 'Validation failed',
                error: check.error,
                targets: [],
              });
              return;
            }
            validatedTargets.push({
              platform,
              fullUrl: check.fullUrl,
              sanitizedHost: check.sanitizedHost,
              streamKey: String(t.streamKey).trim(),
            });
          }

          if (validatedTargets.length === 0) {
            sendJson(ws, { type: 'error', error: 'Select at least one streaming destination.' });
            return;
          }

          const duplicatePlatform = validatedTargets.find((target) =>
            Array.from(activeSessions.values()).some((existingSession) =>
              existingSession.relays.some(
                (relay) =>
                  relay.platform === target.platform &&
                  relay.state !== 'idle' &&
                  relay.state !== 'error'
              )
            )
          );
          if (duplicatePlatform) {
            sendJson(ws, {
              type: 'error',
              error: `A ${duplicatePlatform.platform === 'tiktok' ? 'TikTok' : 'YouTube'} stream is already active.`,
            });
            return;
          }

          const fpsOptions = [25, 30, 50, 60];
          const requestedFps = Number(msg['fps']);
          const fps = fpsOptions.includes(requestedFps) ? requestedFps : 30;
          const videoBitrateKbps = Math.max(
            2500,
            Math.min(8000, Math.round(Number(msg['videoBitrateKbps']) || 4500))
          );
          const audioBitrateKbps = Math.max(
            128,
            Math.min(320, Math.round(Number(msg['audioBitrateKbps']) || 160))
          );
          const retryOptions = [0, 1, 3, 5];
          const requestedRetryLimit = Number(msg['reconnectLimit']);
          const retryLimit = retryOptions.includes(requestedRetryLimit)
            ? requestedRetryLimit
            : 3;
          const presetOptions: StreamEncoderPreset[] = ['fast', 'balanced', 'quality'];
          const requestedPreset = String(msg['encoderPreset'] || 'balanced');
          const preset =
            presetOptions.find((option) => option === requestedPreset) ?? 'balanced';
          const encoderOptions: StreamEncoder[] = ['auto', 'software', 'nvenc', 'qsv', 'amf'];
          const encoderValue = String(msg['encoder'] || 'auto');
          const requestedEncoder =
            encoderOptions.find((option) => option === encoderValue) ?? 'auto';
          const encoder = selectVideoEncoder(requestedEncoder);
          if (!encoder) {
            sendJson(ws, {
              type: 'error',
              error:
                requestedEncoder === 'auto'
                  ? 'FFmpeg has no usable H.264 encoder. Install FFmpeg with x264 or a supported hardware encoder.'
                  : `The selected ${requestedEncoder.toUpperCase()} encoder is not available on this computer.`,
            });
            return;
          }
          const resolution =
            msg['resolution'] === '1920x1080'
              ? '1920x1080'
              : msg['resolution'] === '720x1280'
              ? '720x1280'
              : msg['resolution'] === '1080x1920'
              ? '1080x1920'
              : '1280x720';
          const [scaleW, scaleH] = resolution.split('x');

          const session: RelaySession = {
            ws,
            relays: [],
            startedAtMs: Date.now(),
            bytesSent: 0,
          };

          session.relays = validatedTargets.map((vt) => {
            const ffmpegArgs = buildFfmpegArgs({
              outputUrl: vt.fullUrl,
              width: scaleW,
              height: scaleH,
              fps,
              videoBitrateKbps,
              audioBitrateKbps,
              preset,
              encoder,
            });

            const relay: TargetRelay = {
              platform: vt.platform,
              proc: null,
              streamKey: vt.streamKey,
              sanitizedHost: vt.sanitizedHost,
              state: 'connecting',
              frames: 0,
              frameOffset: 0,
              fps: 0,
              bitrateKbps: 0,
              droppedFrames: 0,
              droppedFrameOffset: 0,
              encoder: encoder.label,
              resolution,
              targetFps: fps,
              targetBitrateKbps: videoBitrateKbps,
              retryCount: 0,
              retryLimit,
              retryPending: false,
              startFfmpeg: null,
              message: `Connecting to ${vt.sanitizedHost}...`,
              error: null,
            };

            let lastStderrLine = '';
            const startFfmpeg = () => {
              relay.retryPending = false;
              lastStderrLine = '';
              if (relay.retryCount > 0) {
                relay.frameOffset = relay.frames;
                relay.droppedFrameOffset = relay.droppedFrames;
              }
              let stderrBuffer = '';
              let lastStatusEmit = 0;
              const proc = spawn(FFMPEG_BIN, ffmpegArgs, {
                shell: false,
                stdio: ['pipe', 'ignore', 'pipe'],
              });
              relay.proc = proc;
              relay.state = 'connecting';
              relay.fps = 0;
              relay.bitrateKbps = 0;
              relay.error = null;
              relay.message = `Connecting to ${vt.sanitizedHost}...`;

              proc.stderr.on('data', (chunk: Buffer) => {
                stderrBuffer += chunk.toString('utf8');
                const parts = stderrBuffer.split(/[\r\n]+/);
                stderrBuffer = parts.pop() ?? '';

                for (const rawLine of parts) {
                  const line = scrubSecret(rawLine.trim(), vt.streamKey);
                  if (!line) continue;

                  const frameMatch = line.match(/frame=\s*(\d+)/);
                  const fpsMatch = line.match(/fps=\s*([\d.]+)/);
                  const bitrateMatch = line.match(/bitrate=\s*([\d.]+)\s*kbits\/s/);
                  const droppedMatch = line.match(/drop=\s*(\d+)/);

                  if (frameMatch || fpsMatch || bitrateMatch || droppedMatch) {
                    const prevState = relay.state;
                    relay.frames = frameMatch
                      ? relay.frameOffset + Number(frameMatch[1])
                      : relay.frames;
                    relay.fps = fpsMatch ? Number(fpsMatch[1]) : relay.fps;
                    relay.bitrateKbps = bitrateMatch
                      ? Math.round(Number(bitrateMatch[1]))
                      : relay.bitrateKbps;
                    relay.droppedFrames = droppedMatch
                      ? Math.max(
                          relay.droppedFrames,
                          relay.droppedFrameOffset + Number(droppedMatch[1])
                        )
                      : relay.droppedFrames;
                    relay.state = relay.frames > 0 ? 'live' : 'connecting';
                    relay.message =
                      relay.frames > 0
                        ? `Live on ${vt.platform === 'youtube' ? 'YouTube' : 'TikTok'}`
                        : `Connecting to ${vt.sanitizedHost}...`;
                    const now = Date.now();
                    if (relay.state !== prevState || now - lastStatusEmit >= 450) {
                      lastStatusEmit = now;
                      sendSessionStatus(session);
                    }
                  } else {
                    lastStderrLine = line.slice(0, 220);
                  }
                }
              });

              proc.stdin.on('error', () => {});

              proc.on('error', (err) => {
                if (relay.proc !== proc) return;
                relay.state = 'error';
                relay.fps = 0;
                relay.bitrateKbps = 0;
                relay.error = scrubSecret(err.message, vt.streamKey);
                relay.message = 'Encoder launch failed';
                sendSessionStatus(session);
              });

              proc.on('close', (code) => {
                if (relay.proc !== proc) return;
                relay.proc = null;
                if (relay.state === 'stopping' || code === 0 || code === 255) {
                  relay.state = 'idle';
                  relay.fps = 0;
                  relay.bitrateKbps = 0;
                  relay.message = 'Ended';
                } else if (
                  relay.retryCount < relay.retryLimit &&
                  session.ws.readyState === WebSocket.OPEN &&
                  /connection timed out|connection refused|connection reset|broken pipe|network is unreachable|network is down|temporary failure in name resolution|no route to host|operation timed out/i.test(
                    lastStderrLine
                  )
                ) {
                  relay.retryCount += 1;
                  relay.retryPending = true;
                  relay.state = 'connecting';
                  relay.fps = 0;
                  relay.bitrateKbps = 0;
                  relay.error = null;
                  relay.message = `Network interrupted; retry ${relay.retryCount}/${relay.retryLimit}`;
                  sendSessionStatus(session);
                  sendJson(session.ws, {
                    type: 'recreateMediaRecorder',
                    platform: vt.platform,
                    attempt: relay.retryCount,
                    limit: relay.retryLimit,
                  });
                  return;
                } else {
                  const label = vt.platform === 'youtube' ? 'YouTube' : 'TikTok';
                  relay.state = 'error';
                  relay.fps = 0;
                  relay.bitrateKbps = 0;
                  relay.message = `${label} closed`;
                  relay.error = /input\/output error|stream ends prematurely|error in the pull function/i.test(
                    lastStderrLine
                  )
                    ? `${label} rejected or closed the stream. Verify LIVE access and the session key.`
                    : lastStderrLine || `${label} encoder exited with code ${code ?? 'unknown'}.`;
                }
                sendSessionStatus(session);
              });
            };
            relay.startFfmpeg = startFfmpeg;
            startFfmpeg();

            return relay;
          });

          activeSessions.set(ws, session);
          sendSessionStatus(session);
        }
        return;
      }

      // Binary media chunk fan-out to this WebSocket session's relays
      const session = activeSessions.get(ws);
      if (session && session.relays.length > 0) {
        const chunk = Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data);

        session.bytesSent += chunk.length;
        for (const relay of session.relays) {
          if (relay.retryPending) {
            relay.droppedFrames += Math.round(relay.targetFps * 0.5);
          } else if (
            relay.proc &&
            !relay.proc.stdin.destroyed &&
            relay.state !== 'error' &&
            relay.state !== 'idle'
          ) {
            try {
              if (relay.proc.stdin.writableLength < 12 * 1024 * 1024) {
                relay.proc.stdin.write(chunk);
              } else {
                relay.droppedFrames += Math.round(relay.targetFps * 0.5);
                sendSessionStatus(session);
              }
            } catch {
              // ignore closed pipe
            }
          }
        }
      }
    });

    ws.on('close', () => {
      stopSession(ws, 'Client disconnected');
    });
  });

  const pgmWss = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
    verifyClient: (info, done) => {
      if (!isAllowedOrigin(info.req)) {
        done(false, 403, 'Forbidden origin');
        return;
      }
      done(true);
    },
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).pathname;
    } catch {
      socket.destroy();
      return;
    }
    const targetServer =
      pathname === '/ws/stream'
        ? wss
        : pathname === '/ws/pgm-output'
        ? pgmWss
        : null;
    if (!targetServer) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    targetServer.handleUpgrade(req, socket, head, (ws) => {
      targetServer.emit('connection', ws, req);
    });
  });

  pgmWss.on('connection', (ws: WebSocket) => {
    sendJson(ws, {
      type: 'ready',
      ffmpegAvailable,
      rtmpAvailable: ffmpegRtmpAvailable,
      srtAvailable: ffmpegSrtAvailable,
    });

    ws.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (!isBinary) {
        let msg: Record<string, unknown>;
        try {
          const text = Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.isBuffer(data)
            ? data.toString('utf8')
            : Buffer.from(data).toString('utf8');
          msg = JSON.parse(text) as Record<string, unknown>;
        } catch {
          sendJson(ws, { type: 'error', error: 'Invalid PGM output control message.' });
          return;
        }

        const currentSession = pgmOutputsBySocket.get(ws);
        if (msg['type'] === 'stop') {
          stopPgmOutput(ws);
          return;
        }
        if (msg['type'] === 'clientStats') {
          if (currentSession && Number.isFinite(Number(msg['droppedFrames']))) {
            currentSession.droppedFrames = Math.max(
              currentSession.droppedFrames,
              Math.max(0, Math.floor(Number(msg['droppedFrames'])))
            );
            sendPgmOutputStatus(currentSession);
          }
          return;
        }
        if (msg['type'] === 'mediaReady') {
          if (currentSession?.retryPending && !currentSession.stopping) {
            currentSession.startFfmpeg?.();
            sendPgmOutputStatus(currentSession);
          }
          return;
        }
        if (msg['type'] !== 'start') return;

        if (!ffmpegAvailable) {
          sendJson(ws, { type: 'error', error: 'FFmpeg is unavailable for PGM outputs.' });
          return;
        }
        const validated = validatePgmOutputConfig(msg['config']);
        if (!validated.ok) {
          sendJson(ws, { type: 'error', error: validated.error });
          return;
        }
        const target = validated.value;
        if (target.protocol === 'rtmp' && !ffmpegRtmpAvailable) {
          sendJson(ws, { type: 'error', error: 'This FFmpeg build does not support RTMP output.' });
          return;
        }
        if (target.protocol === 'srt' && !ffmpegSrtAvailable) {
          sendJson(ws, { type: 'error', error: 'This FFmpeg build does not support SRT output.' });
          return;
        }
        if (activePgmOutputs.has(target.id)) {
          sendJson(ws, {
            type: 'error',
            error: `${target.id.toUpperCase()} PGM output is already running.`,
          });
          return;
        }
        const encoder = selectVideoEncoder(target.encoder);
        if (!encoder) {
          sendJson(ws, {
            type: 'error',
            error:
              target.encoder === 'auto'
                ? 'No supported H.264 encoder is available in FFmpeg.'
                : `The selected ${target.encoder.toUpperCase()} encoder is not available.`,
          });
          return;
        }

        const session: PgmOutputSession = {
          ws,
          id: target.id,
          proc: null,
          state: 'connecting',
          startedAtMs: Date.now(),
          bytesSent: 0,
          frames: 0,
          frameOffset: 0,
          fps: 0,
          bitrateKbps: 0,
          droppedFrames: 0,
          droppedFrameOffset: 0,
          secret: target.secret,
          encoder: encoder.label,
          resolution: `${target.width}x${target.height}`,
          targetFps: target.fps,
          targetBitrateKbps: target.videoBitrateKbps,
          retryCount: 0,
          retryLimit: target.reconnectLimit,
          retryPending: false,
          stopping: false,
          outputUrl: target.outputUrl,
          outputFormat: target.protocol === 'rtmp' ? 'flv' : 'mpegts',
          startFfmpeg: null,
          message: `Starting ${target.id.toUpperCase()} output...`,
          error: null,
        };

        let lastStderrLine = '';
        const startFfmpeg = () => {
          session.retryPending = false;
          lastStderrLine = '';
          if (session.retryCount > 0) {
            session.frameOffset = session.frames;
            session.droppedFrameOffset = session.droppedFrames;
          }
          let stderrBuffer = '';
          let lastStatusEmit = 0;
          const args = buildFfmpegArgs({
            outputUrl: target.outputUrl,
            width: String(target.width),
            height: String(target.height),
            fps: target.fps,
            videoBitrateKbps: target.videoBitrateKbps,
            audioBitrateKbps: target.audioBitrateKbps,
            preset: target.preset,
            encoder,
            format: session.outputFormat,
          });
          const proc = spawn(FFMPEG_BIN, args, {
            shell: false,
            stdio: ['pipe', 'ignore', 'pipe'],
          });
          session.proc = proc;
          session.state = 'connecting';
          session.fps = 0;
          session.bitrateKbps = 0;
          session.error = null;
          session.message = `Connecting to ${target.id.toUpperCase()} destination...`;

          proc.stderr.on('data', (chunk: Buffer) => {
            stderrBuffer += chunk.toString('utf8');
            const lines = stderrBuffer.split(/[\r\n]+/);
            stderrBuffer = lines.pop() ?? '';
            for (const rawLine of lines) {
              const line = scrubSecret(rawLine.trim(), session.secret);
              if (!line) continue;
              const frameMatch = line.match(/frame=\s*(\d+)/);
              const fpsMatch = line.match(/fps=\s*([\d.]+)/);
              const bitrateMatch = line.match(/bitrate=\s*([\d.]+)\s*kbits\/s/);
              const droppedMatch = line.match(/drop=\s*(\d+)/);
              if (frameMatch || fpsMatch || bitrateMatch || droppedMatch) {
                session.frames = frameMatch
                  ? session.frameOffset + Number(frameMatch[1])
                  : session.frames;
                session.fps = fpsMatch ? Number(fpsMatch[1]) : session.fps;
                session.bitrateKbps = bitrateMatch
                  ? Math.round(Number(bitrateMatch[1]))
                  : session.bitrateKbps;
                session.droppedFrames = droppedMatch
                  ? Math.max(
                      session.droppedFrames,
                      session.droppedFrameOffset + Number(droppedMatch[1])
                    )
                  : session.droppedFrames;
                session.state = session.frames > 0 ? 'live' : 'connecting';
                session.message =
                  session.state === 'live'
                    ? `${target.id.toUpperCase()} output is live`
                    : `Connecting to ${target.id.toUpperCase()} destination...`;
                const now = Date.now();
                if (session.state === 'live' || now - lastStatusEmit >= 500) {
                  lastStatusEmit = now;
                  sendPgmOutputStatus(session);
                }
              } else {
                lastStderrLine = line.slice(0, 260);
              }
            }
          });
          proc.stdin.on('error', () => {});
          proc.on('error', (error) => {
            if (session.proc !== proc) return;
            session.proc = null;
            session.state = 'error';
            session.error = scrubSecret(error.message, session.secret);
            session.message = 'FFmpeg could not start';
            if (activePgmOutputs.get(session.id) === session) activePgmOutputs.delete(session.id);
            sendPgmOutputStatus(session);
          });
          proc.on('close', (code) => {
            if (session.proc !== proc) return;
            session.proc = null;
            if (session.stopping) {
              session.state = 'idle';
              session.fps = 0;
              session.bitrateKbps = 0;
              session.message = 'Stopped';
            } else if (
              session.retryCount < session.retryLimit &&
              session.ws.readyState === WebSocket.OPEN &&
              /connection timed out|connection refused|connection reset|broken pipe|network is unreachable|network is down|temporary failure in name resolution|no route to host|operation timed out|could not connect/i.test(
                lastStderrLine
              )
            ) {
              session.retryCount += 1;
              session.retryPending = true;
              session.state = 'connecting';
              session.fps = 0;
              session.bitrateKbps = 0;
              session.error = null;
              session.message = `Network interrupted; retry ${session.retryCount}/${session.retryLimit}`;
              sendPgmOutputStatus(session);
              sendJson(session.ws, {
                type: 'recreateMediaRecorder',
                attempt: session.retryCount,
                limit: session.retryLimit,
              });
              return;
            } else {
              session.state = code === 0 ? 'idle' : 'error';
              session.fps = 0;
              session.bitrateKbps = 0;
              session.message = code === 0 ? 'Output ended' : 'FFmpeg output stopped';
              session.error =
                code === 0
                  ? null
                  : lastStderrLine || `FFmpeg exited with code ${code ?? 'unknown'}.`;
              if (activePgmOutputs.get(session.id) === session) activePgmOutputs.delete(session.id);
            }
            sendPgmOutputStatus(session);
          });
        };
        session.startFfmpeg = startFfmpeg;
        activePgmOutputs.set(target.id, session);
        pgmOutputsBySocket.set(ws, session);
        startFfmpeg();
        sendPgmOutputStatus(session);
        return;
      }

      const binarySession = pgmOutputsBySocket.get(ws);
      if (
        !binarySession ||
        binarySession.stopping ||
        (!binarySession.proc && !binarySession.retryPending)
      ) {
        return;
      }
      const chunk = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data);
      binarySession.bytesSent += chunk.length;
      if (binarySession.retryPending) {
        binarySession.droppedFrames += Math.round(binarySession.targetFps * 0.5);
        sendPgmOutputStatus(binarySession);
        return;
      }
      const proc = binarySession.proc;
      if (!proc) return;
      try {
        if (proc.stdin.writableLength < 12 * 1024 * 1024) {
          proc.stdin.write(chunk);
        } else {
          binarySession.droppedFrames += Math.round(binarySession.targetFps * 0.5);
          sendPgmOutputStatus(binarySession);
        }
      } catch {
        binarySession.droppedFrames += Math.round(binarySession.targetFps * 0.5);
      }
    });

    ws.on('close', () => {
      stopPgmOutput(ws, 'PGM output client disconnected');
    });
  });

  // Terminate orphaned WebSockets / FFmpeg relays if a client tab crashes or freezes
  const wsAliveMap = new WeakMap<WebSocket, boolean>();
  const markWebSocketAlive = (ws: WebSocket) => {
    wsAliveMap.set(ws, true);
    ws.on('pong', () => wsAliveMap.set(ws, true));
  };
  wss.on('connection', markWebSocketAlive);
  pgmWss.on('connection', markWebSocketAlive);
  const wsHeartbeat = setInterval(() => {
    const clients = new Set([...wss.clients, ...pgmWss.clients]);
    clients.forEach((client) => {
      if (wsAliveMap.get(client) === false) {
        stopSession(client, 'Client heartbeat lost');
        stopPgmOutput(client, 'Client heartbeat lost');
        try {
          client.terminate();
        } catch {}
        return;
      }
      wsAliveMap.set(client, false);
      try {
        client.ping();
      } catch {}
    });
  }, 25_000);
  wss.on('close', () => clearInterval(wsHeartbeat));
  pgmWss.on('close', () => clearInterval(wsHeartbeat));

  let isShuttingDown = false;
  const handleShutdown = () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    const streamChildren = Array.from(activeSessions.values())
      .flatMap((session) => session.relays)
      .map((relay) => relay.proc)
      .filter((proc): proc is NonNullable<typeof proc> => proc !== null);
    const pgmChildren = Array.from(activePgmOutputs.values())
      .map((session) => session.proc)
      .filter((proc): proc is NonNullable<typeof proc> => proc !== null);
    const ffmpegChildren = [...streamChildren, ...pgmChildren];
    clearInterval(wsHeartbeat);
    stopAllRelays('Server shutting down');
    stopAllPgmOutputs('Server shutting down');
    for (const client of wss.clients) client.terminate();
    for (const client of pgmWss.clients) client.terminate();

    let forceShutdownTimer: NodeJS.Timeout;
    const finishWhenChildrenExit = () => {
      if (ffmpegChildren.every((proc) => proc.exitCode !== null)) {
        clearTimeout(forceShutdownTimer);
        process.exit(0);
      }
    };
    for (const proc of ffmpegChildren) proc.once('close', finishWhenChildrenExit);
    forceShutdownTimer = setTimeout(() => {
      for (const proc of ffmpegChildren) {
        if (proc.exitCode === null) proc.kill('SIGKILL');
      }
      process.exit(0);
    }, 3000);
    server.close(finishWhenChildrenExit);
    finishWhenChildrenExit();
  };
  app.post('/api/shutdown', (req, res) => {
    if (!isDesktopMode || !isAllowedOrigin(req)) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    res.status(202);
    res.once('finish', handleShutdown);
    res.json({ ok: true });
  });
  process.on('SIGINT', handleShutdown);
  process.on('SIGTERM', handleShutdown);

  server.listen(PORT, HOST, () => {
    console.log(
      `Brynetic Church Live server running on http://${HOST}:${PORT} (ffmpeg: ${
        ffmpegAvailable ? 'available' : 'missing'
      }${isDesktopMode ? ', desktop' : ''})`
    );
  });
}

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
