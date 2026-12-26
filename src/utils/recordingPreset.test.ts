import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OBS_REFERENCE_RECORDING_CONFIG,
  createIntelligentQualityConfig,
  createAutomaticPerformanceConfig,
} from './recordingPreset';

test('OBS reference preset preserves the proven recording values', () => {
  assert.deepEqual(OBS_REFERENCE_RECORDING_CONFIG, {
    presetMode: 'obs-reference',
    encoder: 'qsv',
    rateControl: 'cbr',
    bitrateKbps: 5000,
    qualityLevel: 20,
    targetUsage: 'tu4',
    profile: 'high',
    keyframeIntervalSeconds: 2,
    latency: 'normal',
    bFrames: 3,
    format: 'mkv',
    audioTrack: 1,
    audioEncoder: 'ffmpeg-aac',
    audioBitrateKbps: 192,
    resolution: '1280x720',
    fps: 30,
    automaticFileSplitting: false,
    previewQuality: 'high',
    encodingWorkload: 'balanced',
  });
});

test('intelligent quality selects encoder-specific quality rate control', () => {
  assert.equal(createIntelligentQualityConfig('qsv').rateControl, 'icq');
  assert.equal(createIntelligentQualityConfig('nvenc').rateControl, 'cqp');
  assert.equal(createIntelligentQualityConfig('x264').rateControl, 'crf');
});

test('automatic performance applies measured resolution and workload', () => {
  const config = createAutomaticPerformanceConfig(
    { recordResolution: '1920x1080', recordBitrateKbps: 8000 },
    'qsv'
  );
  assert.equal(config.resolution, '1920x1080');
  assert.equal(config.bitrateKbps, 8000);
  assert.equal(config.encodingWorkload, 'balanced');
});
