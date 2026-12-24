import { scene } from './bearScene';
import { defaultRestReminder, type RestReminderPreferences } from './desktopApi';
import { smoothStep } from './drawUtils';

export const restReminderButtonDelayMs = 3_000;
export const builtInRestButtonDelayMs = 800;
export const restReminderResponseMs = 60_000;
export const restReminderSceneOffset = 27;
export const restReminderTitleFrameMs = 60;

export function normalizeRestPreferences(
  prefs?: Partial<RestReminderPreferences> | null,
): Required<RestReminderPreferences> {
  return {
    enabled: prefs?.enabled ?? defaultRestReminder.enabled,
    minutes: Math.max(1, prefs?.minutes ?? defaultRestReminder.minutes),
    condition: prefs?.condition === 'interval' ? 'interval' : 'noFishing',
    breakMinutes: Math.max(1, prefs?.breakMinutes ?? defaultRestReminder.breakMinutes),
    postponeMinutes: Math.max(1, prefs?.postponeMinutes ?? defaultRestReminder.postponeMinutes),
    idleResetMinutes: Math.max(0, prefs?.idleResetMinutes ?? defaultRestReminder.idleResetMinutes),
    centerOnRest: prefs?.centerOnRest ?? defaultRestReminder.centerOnRest,
    restScale: Math.min(220, Math.max(100, prefs?.restScale ?? defaultRestReminder.restScale)),
    soundEnabled: prefs?.soundEnabled ?? defaultRestReminder.soundEnabled,
    workHoursEnabled: prefs?.workHoursEnabled ?? defaultRestReminder.workHoursEnabled,
    workStartMinutes: prefs?.workStartMinutes ?? defaultRestReminder.workStartMinutes,
    workEndMinutes: prefs?.workEndMinutes ?? defaultRestReminder.workEndMinutes,
  };
}

export function isWithinWorkHours(
  prefs: Pick<Required<RestReminderPreferences>, 'workHoursEnabled' | 'workStartMinutes' | 'workEndMinutes'>,
  date = new Date(),
): boolean {
  if (!prefs.workHoursEnabled) return true;
  const nowMinutes = date.getHours() * 60 + date.getMinutes();
  const start = prefs.workStartMinutes;
  const end = prefs.workEndMinutes;
  if (start === end) return true;
  if (start < end) return nowMinutes >= start && nowMinutes < end;
  return nowMinutes >= start || nowMinutes < end;
}

export function formatRestDuration(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function formatRestStatusSummary(options: {
  enabled: boolean;
  restingRemainingMs: number | null;
  pendingIdleReset: boolean;
  withinWorkHours: boolean;
  nextBreakInMs: number | null;
  nowEpochMs?: number;
}): string {
  if (options.restingRemainingMs !== null) {
    return `休息中：剩余 ${formatRestDuration(options.restingRemainingMs)}`;
  }
  if (!options.enabled) {
    return '休息提醒：未开启';
  }
  if (options.pendingIdleReset) {
    return '休息提醒：空闲已重置，操作后开始计时';
  }
  if (!options.withinWorkHours) {
    return '休息提醒：非工作时段暂停';
  }
  if (options.nextBreakInMs === null || !Number.isFinite(options.nextBreakInMs)) {
    return '休息提醒：准备中';
  }
  const remainingMs = Math.max(0, options.nextBreakInMs);
  const target = new Date((options.nowEpochMs ?? Date.now()) + remainingMs);
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');
  if (remainingMs < 60_000) {
    const secs = Math.max(1, Math.ceil(remainingMs / 1000));
    return `下次休息：${secs} 秒后（${hh}:${mm}）`;
  }
  const mins = Math.max(1, Math.ceil(remainingMs / 60_000));
  return `下次休息：约 ${mins} 分钟后（${hh}:${mm}）`;
}

export function playRestChime(kind: 'start' | 'end'): void {
  try {
    const AudioCtx = window.AudioContext
      || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const audio = new AudioCtx();
    const base = audio.currentTime + 0.02;
    const tones = kind === 'start'
      ? [{ freq: 523.25, offset: 0, dur: 0.9 }, { freq: 659.25, offset: 0.14, dur: 1.0 }]
      : [{ freq: 659.25, offset: 0, dur: 0.7 }, { freq: 783.99, offset: 0.14, dur: 1.0 }];
    for (const tone of tones) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(tone.freq, base + tone.offset);
      gain.gain.setValueAtTime(0.0001, base + tone.offset);
      gain.gain.exponentialRampToValueAtTime(0.08, base + tone.offset + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, base + tone.offset + tone.dur);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(base + tone.offset);
      osc.stop(base + tone.offset + tone.dur + 0.05);
    }
    window.setTimeout(() => {
      void audio.close().catch(() => {});
    }, 1500);
  } catch {
    // Ignore audio errors in restricted or headless environments.
  }
}

const ink = '#4a251f';
const titleFadeMs = 240;

// Match the fishing title's rounded, white-outlined handwritten strokes.
const glyphs = [
  // 休
  'M16.2 9.2 Q12.8 18.7 5.5 24.5 M12.2 19.3 Q13.4 29.5 11.7 43.6 ' +
  'M18.1 22 Q31 18.9 43.2 19.5 M30.4 8.4 Q31.6 26.1 30.4 44.4 ' +
  'M28.7 21 Q24.3 30.3 17.1 37.2 M32.1 22.1 Q36.3 30 44 35.4',
  // 息
  'M23.1 6.8 Q21.9 10.1 18.5 13 M11.7 14.3 Q22.3 11.9 34.5 13 ' +
  'Q35.8 20.7 33.6 28.4 Q21.4 30.3 11.9 28.6 Q10.9 21.8 11.7 14.3 Z ' +
  'M12.7 19.6 Q23 17.9 32.9 18.6 M12.5 24 Q23 22.4 32.7 23.2 ' +
  'M8.2 36.7 Q7.4 40.5 4.9 43.2 M15.2 34.5 Q16.7 41.7 23.1 44.2 Q30.4 46.7 32.8 40.5 ' +
  'M24.5 33.5 Q27.1 34.3 28.6 37.5 M36.7 34.3 Q40 36.2 41.6 39.9',
  // 时
  'M5.6 15.3 Q11.8 13.2 19.6 13.9 Q20.7 25.1 18.6 36.6 Q12.3 38 6.4 37.4 Q4.8 26.9 5.6 15.3 Z ' +
  'M6.5 25.9 Q12.4 24.4 18.6 24.8 M23.4 18.4 Q32.3 16.7 43.8 17.1 ' +
  'M37.2 8.2 Q38.2 24 37.2 41.5 Q36.9 45.3 30.7 41.9 M25.4 25.8 Q28.8 27.9 30.5 32.2',
  // 间
  'M8.1 8.7 Q11.1 9.8 14.4 13.2 M7.2 17.8 Q6.6 29.5 8 43 ' +
  'M19.7 12.4 Q28.5 10.7 40.7 11.5 Q41.6 24.9 40.3 41.6 Q40 45.3 34.3 42.6 ' +
  'M16.8 21.2 Q23.4 19.8 31.4 20.5 Q32.2 27.5 31 35.4 Q24.3 37 17.6 36.5 Q16 28.8 16.8 21.2 Z ' +
  'M17.4 28.7 Q23.1 27.2 30.8 27.7',
  // 到
  'M4.7 12.3 Q14 10.3 24.1 10.8 M12.8 12.5 Q9.4 18.2 5.7 22.7 Q14.2 22.8 22 20.6 ' +
  'M17.6 16.9 Q21 19.1 24.3 23 M5.8 30.3 Q14.5 28.3 23.2 28.9 M14 23.9 Q14.5 32.1 13.8 40 ' +
  'M4.9 41.2 Q14.3 39.7 24.3 38.7 M29.7 16.4 Q30.4 23.3 29.8 31.4 ' +
  'M39.2 8.8 Q40.2 26.8 39.4 42.6 Q39 46.1 32.6 42.9',
].map((strokes) => new Path2D(strokes));

function titleFrame(alternate: boolean): Path2D {
  const lettering = new Path2D();
  for (const [index, glyph] of glyphs.entries()) {
    const shift = alternate ? (index % 2 === 0 ? 0.7 : -0.7) : 0;
    const transform = new DOMMatrix()
      .translate(index * 56 + shift, shift)
      .translate(24, 25)
      .rotate(alternate ? -1.7 * Math.sign(shift) : 0)
      .translate(-24, -25);
    lettering.addPath(glyph, transform);
  }
  return lettering;
}

const titleFrames = [titleFrame(false), titleFrame(true)];
const buttonBounds = { x: 459, y: 106, width: 139, height: 71 };
const cloudOutline = new Path2D(
  'M 465 146 C 459 140 462 130 471 127 C 472 117 483 112 494 116 ' +
  'C 501 108 514 108 523 114 C 532 107 546 108 554 115 C 565 111 578 116 582 124 ' +
  'C 592 125 597 134 593 142 C 599 151 592 161 583 162 C 577 172 564 174 554 168 ' +
  'C 544 176 532 176 522 169 C 512 175 500 173 491 166 C 477 169 465 162 466 154 ' +
  'C 462 152 463 148 465 146 Z',
);
const satelliteBubbles = [
  {
    delay: 0,
    outline: new Path2D('M 466 196 C 471 192 478 194 479 200 C 480 206 474 211 468 209 C 462 207 461 200 466 196 Z'),
  },
  {
    delay: 70,
    outline: new Path2D('M 487 178 C 493 172 502 174 505 181 C 508 188 501 195 494 195 C 484 196 479 185 487 178 Z'),
  },
];
const fadeMs = 155;
const cloudRowDelays = [265, 195, 125] as const;
const cloudRevealMs = cloudRowDelays[0] + fadeMs;

function cloudPaint(ctx: CanvasRenderingContext2D, color: string, elapsed: number): string | CanvasGradient {
  if (elapsed >= cloudRevealMs) return color;
  const gradient = ctx.createLinearGradient(0, buttonBounds.y, 0, buttonBounds.y + buttonBounds.height);
  for (const [index, delay] of cloudRowDelays.entries()) {
    const alpha = Math.round(smoothStep((elapsed - delay) / fadeMs) * 255);
    gradient.addColorStop(index / (cloudRowDelays.length - 1), color + alpha.toString(16).padStart(2, '0'));
  }
  return gradient;
}

function paintBubble(
  ctx: CanvasRenderingContext2D,
  outline: Path2D,
  fill: string | CanvasGradient,
  edge: string | CanvasGradient,
  shadow: string | CanvasGradient,
): void {
  ctx.save();
  ctx.translate(0, 3);
  ctx.globalAlpha *= 0.3;
  ctx.fillStyle = shadow;
  ctx.fill(outline);
  ctx.restore();
  ctx.fillStyle = fill;
  ctx.fill(outline);
  ctx.strokeStyle = edge;
  ctx.lineWidth = 2.5;
  ctx.stroke(outline);
}

export function positionRestReminderButton(button: HTMLButtonElement): void {
  const { x, y, width, height } = buttonBounds;
  button.style.left = `${x / scene.width * 100}%`;
  button.style.top = `${y / scene.height * 100}%`;
  button.style.width = `${width / scene.width * 100}%`;
  button.style.height = `${height / scene.height * 100}%`;
}

export function drawRestReminderTitle(
  ctx: CanvasRenderingContext2D,
  elapsedMs: number,
  reduceMotion: boolean,
  exitElapsedMs?: number,
): void {
  const enterElapsed = elapsedMs - (exitElapsedMs ?? 0);
  const fadeIn = reduceMotion ? 1 : smoothStep(enterElapsed / titleFadeMs);
  const fadeOut = exitElapsedMs === undefined ? 1 : reduceMotion ? 0 : 1 - smoothStep(exitElapsedMs / titleFadeMs);
  const opacity = fadeIn * fadeOut;
  if (opacity <= 0) return;
  const frame = reduceMotion ? 0 : Math.floor(elapsedMs / restReminderTitleFrameMs) % titleFrames.length;
  ctx.save();
  ctx.globalAlpha *= opacity;
  ctx.translate(97, 0);
  ctx.scale(1.52, 1.52);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 10.6;
  ctx.stroke(titleFrames[frame]);
  ctx.strokeStyle = ink;
  ctx.lineWidth = 4.2;
  ctx.stroke(titleFrames[frame]);
  ctx.restore();
}

export function drawRestReminderButton(
  ctx: CanvasRenderingContext2D,
  button: HTMLButtonElement,
  reduceMotion: boolean,
  bubbleElapsedMs: number,
): void {
  const bubbleElapsed = reduceMotion ? cloudRevealMs : bubbleElapsedMs;
  const focused = button.matches(':focus-visible');
  const pressed = button.matches(':active');
  const hovered = button.matches(':hover');
  const fill = pressed ? '#f7e4bd' : hovered || focused ? '#fff3d7' : '#fffdf6';
  const shadow = '#9a602c';
  ctx.save();
  ctx.lineJoin = 'round';
  for (const { delay, outline } of satelliteBubbles) {
    ctx.save();
    ctx.globalAlpha *= smoothStep((bubbleElapsed - delay) / fadeMs);
    paintBubble(ctx, outline, '#fffdf6', ink, shadow);
    ctx.restore();
  }
  if (pressed) ctx.translate(0, 1.5);
  if (focused) {
    ctx.strokeStyle = cloudPaint(ctx, '#ffffff', bubbleElapsed);
    ctx.lineWidth = 8;
    ctx.stroke(cloudOutline);
    ctx.strokeStyle = cloudPaint(ctx, '#95603d', bubbleElapsed);
    ctx.lineWidth = 5;
    ctx.stroke(cloudOutline);
  }
  const edge = cloudPaint(ctx, ink, bubbleElapsed);
  paintBubble(ctx, cloudOutline, cloudPaint(ctx, fill, bubbleElapsed), edge, cloudPaint(ctx, shadow, bubbleElapsed));
  ctx.fillStyle = edge;
  ctx.font = '700 20px system-ui, "Microsoft YaHei", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(button.textContent?.trim() ?? '', 528, 143, 116);
  ctx.restore();
}
