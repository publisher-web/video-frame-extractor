import { createFile as createMp4File } from './vendor/mp4box.all.js';

const $ = (id) => document.getElementById(id);
const input = $('video-file');
const dropzone = $('dropzone');
const video = $('video');
const videoArea = $('video-area');
const startField = $('start-time');
const endField = $('end-time');
const modeField = $('mode');
const intervalField = $('interval');
const applyButton = $('apply');
const MAX_OUTPUTS = 500;
const MAX_METADATA_SAMPLES = 2_000_000;
const MAX_FRAME_SOURCE_BYTES = 512 * 1024 * 1024;
const MAX_OUTPUT_PIXEL_BYTES = 1024 * 1024 * 1024;
const chunkSize = 4 * 1024 * 1024;
let currentFile = null;
let videoUrl = null;
let operationId = 0;
let outputs = [];
let durationSeconds = 0;
let toastTimer = null;
let thumbnailSampler = null;
const THUMBNAIL_COUNT = 10;

function setProgress(label, percent) {
  $('progress-wrap').classList.remove('hidden');
  $('progress-label').textContent = label;
  $('progress-value').textContent = `${Math.round(percent)}%`;
  $('progress-bar').style.width = `${Math.max(0, Math.min(100, percent))}%`;
}
function hideProgress() { $('progress-wrap').classList.add('hidden'); }
function showToast(message) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add('hidden'), 3600);
}
function showValidation(message) {
  const box = $('validation-error');
  box.textContent = message;
  box.classList.toggle('hidden', !message);
}
function formatTime(seconds) {
  const safe = Math.max(0, seconds);
  const mins = Math.floor(safe / 60);
  const secs = safe - mins * 60;
  return `${String(mins).padStart(2, '0')}:${secs.toFixed(2).padStart(5, '0')}`;
}
function rangeGap() { return Math.min(0.01, durationSeconds); }
function fieldTime(value) {
  return durationSeconds < 0.01 ? Number(value.toFixed(6)).toString() : value.toFixed(2);
}
function syncRangeUi(active = null) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return;
  const gap = rangeGap();
  let start = Number(startField.value);
  let end = Number(endField.value);
  if (!Number.isFinite(start)) start = 0;
  if (!Number.isFinite(end)) end = durationSeconds;
  if (active === 'start') {
    start = Math.min(durationSeconds - gap, Math.max(0, start));
    end = Math.max(start + gap, Math.min(durationSeconds, end));
  } else if (active === 'end') {
    end = Math.max(gap, Math.min(durationSeconds, end));
    start = Math.min(end - gap, Math.max(0, start));
  } else {
    start = Math.min(durationSeconds - gap, Math.max(0, start));
    end = Math.max(start + gap, Math.min(durationSeconds, end));
  }
  startField.value = fieldTime(start);
  endField.value = fieldTime(end);
  startField.min = '0';
  startField.max = fieldTime(end - gap);
  endField.min = fieldTime(start + gap);
  endField.max = fieldTime(durationSeconds);
  const startPct = (start / durationSeconds) * 100;
  const endPct = (end / durationSeconds) * 100;
  $('timeline-mask-left').style.width = `${startPct}%`;
  $('timeline-mask-right').style.width = `${100 - endPct}%`;
  const selection = $('timeline-selection');
  selection.style.left = `${startPct}%`;
  selection.style.width = `${endPct - startPct}%`;
  const startHandle = $('start-handle');
  const endHandle = $('end-handle');
  startHandle.style.left = `${startPct}%`;
  endHandle.style.left = `${endPct}%`;
  for (const [handle, value, min, max, label] of [
    [startHandle, start, 0, end - gap, '開始時間'],
    [endHandle, end, start + gap, durationSeconds, '終了時間']
  ]) {
    handle.setAttribute('aria-valuemin', String(min));
    handle.setAttribute('aria-valuemax', String(max));
    handle.setAttribute('aria-valuenow', String(value));
    handle.setAttribute('aria-valuetext', `${label} ${formatTime(value)}`);
  }
  $('timeline-start-label').textContent = formatTime(start);
  $('timeline-end-label').textContent = formatTime(end);
}
function resetTimeline() {
  if (thumbnailSampler) {
    thumbnailSampler.pause();
    thumbnailSampler.removeAttribute('src');
    thumbnailSampler.load();
    thumbnailSampler = null;
  }
  $('timeline-wrap').classList.add('hidden');
  $('timeline-thumbnails').replaceChildren();
}
function renderTimeline(id) {
  const strip = $('timeline-thumbnails');
  strip.replaceChildren();
  const cells = [];
  for (let i = 0; i < THUMBNAIL_COUNT; i += 1) {
    const cell = document.createElement('div');
    cell.className = 'timeline-thumb';
    const placeholder = document.createElement('span');
    placeholder.className = 'timeline-thumb-placeholder';
    cell.append(placeholder);
    strip.append(cell);
    cells.push(cell);
  }
  $('timeline-wrap').classList.remove('hidden');
  syncRangeUi();
  void generateThumbnails(id, cells);
}
function waitForMediaEvent(media, eventName, timeoutMs = 7000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('サムネイルの読み込みがタイムアウトしました。')), timeoutMs);
    const finish = (error) => {
      clearTimeout(timer);
      media.removeEventListener(eventName, onEvent);
      media.removeEventListener('error', onError);
      if (error) reject(error); else resolve();
    };
    const onEvent = () => finish();
    const onError = () => finish(new Error('サムネイルを読み込めませんでした。'));
    media.addEventListener(eventName, onEvent, { once: true });
    media.addEventListener('error', onError, { once: true });
  });
}
async function generateThumbnails(id, cells) {
  const sampler = document.createElement('video');
  thumbnailSampler = sampler;
  sampler.preload = 'auto';
  sampler.muted = true;
  sampler.playsInline = true;
  sampler.src = videoUrl;
  try {
    await waitForMediaEvent(sampler, 'loadedmetadata');
    if (id !== operationId) return;
    const duration = Math.min(durationSeconds, sampler.duration);
    const width = 180;
    const height = 102;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context || !sampler.videoWidth || !sampler.videoHeight) return;
    for (let i = 0; i < cells.length; i += 1) {
      if (id !== operationId || sampler !== thumbnailSampler) return;
      // Midpoints avoid sampling the end boundary twice, including at duration.
      const sampleTime = Math.min(duration - 0.001, ((i + 0.5) / cells.length) * duration);
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => finish(new Error('サムネイルのシークがタイムアウトしました。')), 5000);
          const finish = (error) => {
            clearTimeout(timer);
            sampler.removeEventListener('seeked', onSeeked);
            sampler.removeEventListener('error', onError);
            if (error) reject(error); else resolve();
          };
          const onSeeked = () => finish();
          const onError = () => finish(new Error('動画フレームを読み込めませんでした。'));
          sampler.addEventListener('seeked', onSeeked, { once: true });
          sampler.addEventListener('error', onError, { once: true });
          try { sampler.currentTime = sampleTime; } catch (error) { finish(error); }
        });
        if (id !== operationId || sampler !== thumbnailSampler) return;
        const sourceRatio = sampler.videoWidth / sampler.videoHeight;
        const targetRatio = width / height;
        let sx = 0; let sy = 0; let sw = sampler.videoWidth; let sh = sampler.videoHeight;
        if (sourceRatio > targetRatio) { sw = sh * targetRatio; sx = (sampler.videoWidth - sw) / 2; }
        else { sh = sw / targetRatio; sy = (sampler.videoHeight - sh) / 2; }
        context.drawImage(sampler, sx, sy, sw, sh, 0, 0, width, height);
        const image = document.createElement('img');
        image.alt = '';
        image.decoding = 'async';
        image.src = canvas.toDataURL('image/jpeg', 0.66);
        cells[i].replaceChildren(image);
      } catch {
        // A failed sample stays as a quiet placeholder; numeric range controls remain usable.
      }
    }
    canvas.width = canvas.height = 0;
  } catch {
    // Thumbnail decoding is best-effort and never blocks the time inputs.
  } finally {
    if (thumbnailSampler === sampler) {
      sampler.pause();
      sampler.removeAttribute('src');
      sampler.load();
      thumbnailSampler = null;
    }
  }
}
function clearOutputs() {
  for (const item of outputs) URL.revokeObjectURL(item.url);
  outputs = [];
  $('image-grid').replaceChildren();
  $('results').classList.add('hidden');
  $('result-error').classList.add('hidden');
}
function resetTool() {
  operationId += 1;
  resetTimeline();
  clearOutputs();
  hideProgress();
  showValidation('');
  $('result-error').classList.add('hidden');
  if (videoUrl) URL.revokeObjectURL(videoUrl);
  videoUrl = null;
  video.pause();
  video.removeAttribute('src');
  video.load();
  currentFile = null;
  durationSeconds = 0;
  videoArea.classList.add('hidden');
  dropzone.classList.remove('hidden');
  startField.value = '0'; endField.value = '0';
  startField.disabled = endField.disabled = modeField.disabled = intervalField.disabled = applyButton.disabled = true;
  $('video-name').textContent = '';
  $('video-info').textContent = '';
}
function isMp4Family(file) {
  const ext = file.name.split('.').pop()?.toLowerCase();
  return ['mp4', 'm4v', 'mov', 'qt'].includes(ext) || ['video/mp4', 'video/quicktime', 'application/mp4'].includes(file.type.toLowerCase());
}
function updateModeNote() {
  const frameMode = modeField.value === 'frames';
  $('interval-label').textContent = frameMode ? '何フレームごとに抽出' : '何秒ごとに抽出';
  $('interval-unit').textContent = frameMode ? '枚' : '秒';
  if (frameMode) {
    $('mode-note').textContent = 'MP4 / MOV の実サンプル時刻を使って選択。fpsの推定は行いません。';
    intervalField.min = '1'; intervalField.step = '1';
    if (Number(intervalField.value) < 1) intervalField.value = '1';
  } else {
    $('mode-note').textContent = '各指定時刻に最も近い表示フレームを保存します。';
    intervalField.min = '0.05'; intervalField.step = '0.05';
    if (Number(intervalField.value) < 0.05) intervalField.value = '1';
  }
}
function setBusy(busy) {
  applyButton.disabled = busy || !currentFile;
  input.disabled = busy;
  $('choose-file').disabled = busy;
  $('change-file').disabled = busy;
}

function loadFile(file) {
  if (!file) return;
  resetTool();
  currentFile = file;
  const thisOperation = operationId;
  let metadataReady = false;
  videoUrl = URL.createObjectURL(file);
  video.src = videoUrl;
  dropzone.classList.add('hidden');
  videoArea.classList.remove('hidden');
  $('video-name').textContent = file.name;
  $('video-info').textContent = '動画情報を読み込み中…';
  video.onloadedmetadata = () => {
    if (thisOperation !== operationId) return;
    if (!Number.isFinite(video.duration) || video.duration <= 0) {
      showToast('この動画の再生時間を読み取れませんでした。別の形式をお試しください。');
      resetTool();
      return;
    }
    durationSeconds = video.duration;
    metadataReady = true;
    startField.value = '0';
    endField.value = durationSeconds.toFixed(2);
    endField.max = String(durationSeconds);
    startField.max = String(durationSeconds);
    startField.disabled = endField.disabled = modeField.disabled = intervalField.disabled = false;
    applyButton.disabled = false;
    $('video-info').textContent = `${formatTime(durationSeconds)} · ${video.videoWidth} × ${video.videoHeight}`;
    modeField.value = 'seconds';
    updateModeNote();
    renderTimeline(thisOperation);
    showValidation('');
  };
  video.onerror = () => {
    if (thisOperation === operationId) {
      showToast('動画を再生できません。ブラウザで対応している形式かご確認ください。');
      if (!metadataReady) resetTool();
    }
  };
}

function validateSettings() {
  const start = Number(startField.value);
  const end = Number(endField.value);
  const interval = Number(intervalField.value);
  if (!currentFile || !Number.isFinite(durationSeconds) || durationSeconds <= 0) return '先に動画を選択してください。';
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < 0) return '開始・終了時間は0以上の数値で入力してください。';
  if (start >= end) return '終了時間は開始時間より後にしてください。';
  if (end > durationSeconds + 0.01) return `終了時間は動画の長さ（${durationSeconds.toFixed(2)}秒）以内にしてください。`;
  if (!Number.isFinite(interval) || interval <= 0) return '抽出間隔は0より大きい数値で入力してください。';
  if (modeField.value === 'frames' && !Number.isInteger(interval)) return 'フレーム間隔は1以上の整数で入力してください。';
  if (modeField.value === 'frames' && !isMp4Family(currentFile)) return 'フレーム間隔はMP4 / MOV のみ対応しています。この動画では「秒ごと」を選んでください。';
  if (modeField.value === 'frames' && currentFile.size > MAX_FRAME_SOURCE_BYTES) return 'フレーム解析は512 MB以下のMP4 / MOVに対応しています。大きな動画では「秒ごと」をご利用ください。';
  const estimate = modeField.value === 'seconds' ? Math.ceil((end - start) / interval) + 1 : null;
  if (estimate && estimate > MAX_OUTPUTS) return `画像が${MAX_OUTPUTS}枚を超えます。秒間隔を広げてください。`;
  return '';
}

async function parseMp4Samples(file, id) {
  const parser = createMp4File(true);
  const samples = [];
  let trackInfo = null;
  let parserError = null;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  ready.catch(() => {});
  parser.onError = (message) => {
    parserError = new Error(`動画のフレーム情報を解析できませんでした: ${String(message)}`);
    rejectReady(parserError);
  };
  parser.onReady = (info) => {
    if (id !== operationId) return;
    trackInfo = info.tracks.find((track) => track.video && track.nb_samples > 0);
    if (!trackInfo) {
      rejectReady(new Error('動画内に映像トラックが見つかりませんでした。'));
      return;
    }
    if (trackInfo.nb_samples > MAX_METADATA_SAMPLES) {
      rejectReady(new Error('この動画のフレーム数が非常に多く、安全のためフレーム間隔抽出を中止しました。秒間隔をご利用ください。'));
      return;
    }
    parser.setExtractionOptions(trackInfo.id, null, { nbSamples: 512, rapAlignement: false });
    parser.onSamples = (_trackId, _user, batch) => {
      for (const sample of batch) {
        const scale = Number(sample.timescale || trackInfo.timescale);
        const pts = Number(sample.cts);
        const frameDuration = Number(sample.duration);
        if (scale > 0 && Number.isFinite(pts)) samples.push({
          time: pts / scale,
          duration: Number.isFinite(frameDuration) && frameDuration > 0 ? frameDuration / scale : 0,
          decodeIndex: samples.length
        });
      }
    };
    parser.start();
    resolveReady();
  };

  try {
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      if (id !== operationId) throw new DOMException('操作がキャンセルされました。', 'AbortError');
      const buffer = await file.slice(offset, Math.min(file.size, offset + chunkSize)).arrayBuffer();
      buffer.fileStart = offset;
      parser.appendBuffer(buffer);
      if (trackInfo) setProgress('動画のフレーム情報を読み込み中…', Math.min(35, 5 + ((offset + buffer.byteLength) / file.size) * 30));
    }
    parser.flush();
    await ready;
    if (id !== operationId) throw new DOMException('操作がキャンセルされました。', 'AbortError');
    if (!samples.length) throw new Error('フレームの時刻情報を取得できませんでした。秒間隔をご利用ください。');
    samples.sort((a, b) => a.time - b.time || a.decodeIndex - b.decodeIndex);
    return { samples, trackInfo };
  } catch (error) {
    if (parserError) throw parserError;
    if (error.name === 'AbortError') throw error;
    if (error instanceof Error) throw error;
    throw new Error('動画を解析できませんでした。ファイルの破損や形式をご確認ください。');
  }
}

function frameTargets(samples, start, end, every) {
  const inRange = samples.filter((sample) => sample.time >= start - 1e-7 && sample.time <= end + 1e-7);
  const selected = [];
  for (let i = 0; i < inRange.length; i += every) selected.push(inRange[i]);
  if (selected.length > MAX_OUTPUTS) throw new Error(`抽出できる画像は最大${MAX_OUTPUTS}枚です。フレーム間隔を広げてください。`);
  return selected.map((sample, index) => ({
    time: sample.time,
    seekTime: Math.min(Math.max(0, durationSeconds - 0.001), sample.time + Math.max(0.001, sample.duration * 0.1)),
    expected: sample.time,
    tolerance: Math.max(0.012, sample.duration ? sample.duration * 0.55 : 0.025),
    index: index + 1
  }));
}
function secondsTargets(start, end, interval) {
  const list = [];
  const lastPlayable = Math.max(0, durationSeconds - 0.001);
  for (let i = 0; ; i += 1) {
    const requested = start + i * interval;
    if (requested > end + 1e-8) break;
    const time = Math.min(requested, lastPlayable);
    if (list.length && Math.abs(list[list.length - 1].time - time) < 1e-5) break;
    list.push({ time, expected: null, tolerance: null, index: list.length + 1 });
    if (list.length > MAX_OUTPUTS) throw new Error(`抽出できる画像は最大${MAX_OUTPUTS}枚です。秒間隔を広げてください。`);
  }
  return list;
}

function waitForSeek(target, id) {
  return new Promise((resolve, reject) => {
    let seekTimer;
    let frameTimer;
    let callbackId = null;
    let settled = false;
    let seekComplete = false;
    let observedMediaTime = null;
    const cleanup = () => {
      clearTimeout(seekTimer); clearTimeout(frameTimer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      if (callbackId !== null && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(callbackId);
    };
    const finish = (error, result) => {
      if (settled) return;
      settled = true; cleanup();
      if (error) reject(error); else resolve(result);
    };
    const onError = () => finish(new Error('動画のフレームを読み込めませんでした。'));
    const finishAfterPaint = () => {
      if (id !== operationId) return finish(new DOMException('操作がキャンセルされました。', 'AbortError'));
      requestAnimationFrame(() => requestAnimationFrame(() => finish(null, observedMediaTime ?? video.currentTime)));
    };
    const onFrame = (_now, metadata) => {
      if (settled) return;
      if (video.seeking) {
        callbackId = video.requestVideoFrameCallback(onFrame);
        return;
      }
      observedMediaTime = metadata.mediaTime;
      if (seekComplete) finishAfterPaint();
    };
    const onSeeked = () => {
      seekComplete = true;
      finishAfterPaint();
    };
    video.addEventListener('error', onError, { once: true });
    if (typeof video.requestVideoFrameCallback === 'function') callbackId = video.requestVideoFrameCallback(onFrame);
    if (Math.abs(video.currentTime - target) < 0.0005 && !video.seeking) {
      seekComplete = true;
      finishAfterPaint();
    } else {
      video.addEventListener('seeked', onSeeked, { once: true });
      seekTimer = setTimeout(() => finish(new Error('動画のシークがタイムアウトしました。')), 8000);
      try { video.currentTime = target; } catch { finish(new Error('指定時刻へ移動できませんでした。')); }
    }
    frameTimer = setTimeout(() => {
      if (seekComplete) finish(null, observedMediaTime ?? video.currentTime);
      else finish(new Error('フレームの描画がタイムアウトしました。動画を再度お試しください。'));
    }, 3000);
  });
}

async function renderTarget(target, filename, id) {
  const mediaTime = await waitForSeek(target.seekTime ?? target.time, id);
  if (target.expected !== null && Math.abs(mediaTime - target.expected) > target.tolerance) {
    throw new Error(`指定フレーム（${formatTime(target.expected)} / browser ${formatTime(mediaTime)}）をブラウザで正確に表示できませんでした。別のブラウザまたは「秒ごと」をお試しください。`);
  }
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!width || !height || width * height > 100_000_000) throw new Error('動画の解像度が大きすぎるか無効です。');
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('画像を作成できませんでした。');
  context.drawImage(video, 0, 0, width, height);
  const blob = await new Promise((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error('画像への変換に失敗しました。')) , 'image/png'));
  canvas.width = canvas.height = 0;
  return { blob, filename, url: URL.createObjectURL(blob), time: target.expected ?? mediaTime };
}

function renderResults() {
  const grid = $('image-grid');
  grid.replaceChildren();
  const frag = document.createDocumentFragment();
  outputs.forEach((item, index) => {
    const card = document.createElement('article');
    card.className = 'image-card';
    const image = document.createElement('img');
    image.className = 'image-preview'; image.src = item.url; image.alt = `${formatTime(item.time)} の抽出画像`;
    const info = document.createElement('div'); info.className = 'image-card-info';
    const time = document.createElement('span'); time.className = 'image-time'; time.textContent = `${String(index + 1).padStart(2, '0')} · ${formatTime(item.time)}`;
    const link = document.createElement('a'); link.className = 'download-one'; link.href = item.url; link.download = item.filename; link.setAttribute('aria-label', `${item.filename} をダウンロード`);
    link.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2v10m0 0 4-4m-4 4L6 8M3 13v4h14v-4"/></svg>';
    info.append(time, link); card.append(image, info); frag.append(card);
  });
  grid.append(frag);
  $('result-summary').textContent = `${outputs.length} 枚 · PNG形式`;
  $('results').classList.remove('hidden');
  $('results').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function extract() {
  const validation = validateSettings();
  showValidation(validation);
  if (validation) return;
  const id = ++operationId;
  clearOutputs();
  setBusy(true);
  video.pause();
  const start = Number(startField.value);
  const end = Math.min(Number(endField.value), durationSeconds);
  const interval = Number(intervalField.value);
  try {
    let targets;
    if (modeField.value === 'frames') {
      setProgress('MP4 / MOV のフレーム時刻を解析中…', 2);
      const parsed = await parseMp4Samples(currentFile, id);
      if (id !== operationId) return;
      targets = frameTargets(parsed.samples, start, end, interval);
      if (!targets.length) throw new Error('指定範囲にフレームがありません。範囲を広げてください。');
      $('result-error').classList.add('hidden');
    } else {
      targets = secondsTargets(start, end, interval);
    }
    if (!targets.length) throw new Error('指定範囲に抽出対象がありません。');
    const estimatedOutputBytes = targets.length * video.videoWidth * video.videoHeight * 4;
    if (estimatedOutputBytes > MAX_OUTPUT_PIXEL_BYTES) throw new Error('選択範囲の画像が大きく、端末メモリへの負荷が高くなります。抽出範囲を短くするか間隔を広げてください。');
    $('progress-wrap').classList.remove('hidden');
    for (let i = 0; i < targets.length; i += 1) {
      if (id !== operationId) return;
      setProgress(`画像を抽出中… (${i + 1}/${targets.length})`, 35 + ((i + 1) / targets.length) * 64);
      const target = targets[i];
      const name = `frame_${String(i + 1).padStart(4, '0')}_${target.time.toFixed(3).replace('.', 's')}s.png`;
      outputs.push(await renderTarget(target, name, id));
    }
    if (id !== operationId) return;
    setProgress('完了', 100);
    renderResults();
    showToast(`${outputs.length}枚の画像を抽出しました。`);
  } catch (error) {
    if (id !== operationId || error?.name === 'AbortError') return;
    outputs.forEach((item) => URL.revokeObjectURL(item.url)); outputs = [];
    const message = error instanceof Error ? error.message : '画像の抽出に失敗しました。動画の形式や範囲をご確認ください。';
    $('result-error').textContent = message;
    $('result-error').classList.remove('hidden');
    $('results').classList.remove('hidden');
    $('image-grid').replaceChildren();
    setProgress('抽出を完了できませんでした', 0);
  } finally {
    if (id === operationId) setBusy(false);
  }
}

async function downloadZip() {
  if (!outputs.length) return;
  if (!window.JSZip) { showToast('ZIPライブラリを読み込めませんでした。'); return; }
  const id = ++operationId;
  setBusy(true);
  $('download-zip').disabled = true;
  $('result-error').classList.add('hidden');
  setProgress('ZIPファイルを作成中…', 0);
  try {
    const zip = new window.JSZip();
    outputs.forEach((item) => zip.file(item.filename, item.blob));
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 4 } }, (metadata) => {
      if (id === operationId) setProgress('ZIPファイルを作成中…', metadata.percent);
    });
    if (id !== operationId) return;
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.href = url; link.download = `${(currentFile?.name || 'video').replace(/\.[^.]+$/, '')}_frames.zip`;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    setProgress('ZIPを保存しました', 100);
  } catch (error) {
    $('result-error').textContent = `ZIPを作成できませんでした: ${error instanceof Error ? error.message : '不明なエラー'}`;
    $('result-error').classList.remove('hidden');
  } finally {
    $('download-zip').disabled = false;
    if (id === operationId) setBusy(false);
  }
}

$('choose-file').addEventListener('click', () => input.click());
$('change-file').addEventListener('click', () => input.click());
input.addEventListener('change', () => { const file = input.files?.[0]; if (file) loadFile(file); input.value = ''; });
dropzone.addEventListener('click', (event) => { if (event.target.closest('button')) return; input.click(); });
dropzone.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); input.click(); } });
for (const type of ['dragenter', 'dragover']) dropzone.addEventListener(type, (event) => { event.preventDefault(); dropzone.classList.add('dragging'); });
for (const type of ['dragleave', 'drop']) dropzone.addEventListener(type, (event) => { event.preventDefault(); dropzone.classList.remove('dragging'); });
dropzone.addEventListener('drop', (event) => { const file = event.dataTransfer?.files?.[0]; if (file) loadFile(file); });
modeField.addEventListener('change', () => { updateModeNote(); showValidation(''); });
startField.addEventListener('input', () => { syncRangeUi('start'); showValidation(''); });
endField.addEventListener('input', () => { syncRangeUi('end'); showValidation(''); });
intervalField.addEventListener('input', () => showValidation(''));
for (const [handleId, side] of [['start-handle', 'start'], ['end-handle', 'end']]) {
  const handle = $(handleId);
  const field = side === 'start' ? startField : endField;
  handle.addEventListener('pointerdown', (event) => {
    if (!durationSeconds) return;
    event.preventDefault();
    handle.focus();
    handle.setPointerCapture?.(event.pointerId);
    const updateFromPointer = (pointerEvent) => {
      const rect = $('timeline-track').getBoundingClientRect();
      if (!rect.width) return;
      const seconds = Math.max(0, Math.min(durationSeconds, ((pointerEvent.clientX - rect.left) / rect.width) * durationSeconds));
      field.value = fieldTime(seconds);
      syncRangeUi(side);
      showValidation('');
    };
    updateFromPointer(event);
    const onMove = (pointerEvent) => { if (pointerEvent.pointerId === event.pointerId) updateFromPointer(pointerEvent); };
    const onEnd = (pointerEvent) => {
      if (pointerEvent.pointerId !== event.pointerId) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  });
  handle.addEventListener('keydown', (event) => {
    if (!durationSeconds) return;
    const gap = rangeGap();
    const min = side === 'start' ? 0 : Number(startField.value) + gap;
    const max = side === 'start' ? Number(endField.value) - gap : durationSeconds;
    let next = Number(field.value);
    if (event.key === 'Home') next = min;
    else if (event.key === 'End') next = max;
    else if (['ArrowLeft', 'ArrowDown'].includes(event.key)) next -= event.shiftKey ? 0.1 : 0.01;
    else if (['ArrowRight', 'ArrowUp'].includes(event.key)) next += event.shiftKey ? 0.1 : 0.01;
    else if (event.key === 'PageDown') next -= 1;
    else if (event.key === 'PageUp') next += 1;
    else return;
    event.preventDefault();
    field.value = fieldTime(Math.max(min, Math.min(max, next)));
    syncRangeUi(side);
    showValidation('');
  });
}
applyButton.addEventListener('click', extract);
$('download-zip').addEventListener('click', downloadZip);
window.addEventListener('pagehide', () => { if (videoUrl) URL.revokeObjectURL(videoUrl); outputs.forEach((item) => URL.revokeObjectURL(item.url)); });
