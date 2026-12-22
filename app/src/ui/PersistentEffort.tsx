import { useEffect, useRef } from 'preact/hooks';

const STARS = 42;
/** Столько же длится исчезновение неба в styles.css: раньше останавливать звёзды нельзя. */
const FADE_MS = 300;

/** Псевдослучайные числа от номера звезды: небо одинаковое при каждом открытии. */
const spread = (i: number, seed: number) => {
  const x = Math.sin((i + 1) * seed) * 43758.5453;
  return x - Math.floor(x);
};
const stars = Array.from({ length: STARS }, (_, i) => ({
  angle: spread(i, 12.9898) * Math.PI * 2,
  y: 0.14 + spread(i, 78.233) * 0.72,
  size: 0.9 + spread(i, 39.425) * 1.2,
  phase: spread(i, 94.673) * Math.PI * 2,
  reach: 0.8 + spread(i, 27.17) * 0.2,
}));

/** Кадр в момент time (секунды). Звёзды стоят на вращающемся барабане: ближние крупнее и ярче. */
function draw(canvas: HTMLCanvasElement, time: number): void {
  const c = canvas.getContext('2d');
  const { clientWidth: w, clientHeight: h } = canvas;
  if (!c || !w) return;
  const scale = window.devicePixelRatio || 1;
  const width = Math.round(w * scale);
  const height = Math.round(h * scale);
  if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
  c.setTransform(scale, 0, 0, scale, 0, 0);
  c.clearRect(0, 0, w, h);
  c.fillStyle = '#fff';
  for (const s of stars) {
    const angle = s.angle + time * 0.42;
    const near = (1 + Math.cos(angle)) / 2;
    c.globalAlpha = (0.34 + near * 0.66) * (0.8 + 0.2 * Math.sin(time * 1.7 + s.phase));
    c.beginPath();
    c.arc(w / 2 + Math.sin(angle) * w * 0.49 * s.reach, h * s.y + Math.sin(time * 1.1 + s.phase) * 1.6,
      s.size * (0.55 + near * 0.75), 0, Math.PI * 2);
    c.fill();
  }
}

/** Фиолетовое небо поверх шкалы и блик при включении. Только украшение: смысл несёт кнопка. */
export function PersistentTrack({ on }: { on: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!on || !canvas) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return draw(canvas, 0);
    let start = 0;
    let frame = requestAnimationFrame(function next(now) {
      start ||= now;
      draw(canvas, (now - start) / 1000);
      frame = requestAnimationFrame(next);
    });
    return () => void setTimeout(() => cancelAnimationFrame(frame), FADE_MS);
  }, [on]);
  return <div class="effort__sky"><canvas ref={ref} /></div>;
}

/** Кнопка «∞» справа от шкалы. Бегунок и кнопка — две капли под общим фильтром, поэтому сливаются. */
export function PersistentKey({ on, disabled, label, onClick }: { on: boolean; disabled: boolean; label: string; onClick: () => void }) {
  return (
    <>
      <div class="effort__drops" aria-hidden="true">
        <svg width="0" height="0">
          <filter id="effort-goo" color-interpolation-filters="sRGB">
            <feGaussianBlur in="SourceGraphic" stdDeviation="5" result="blur" />
            <feColorMatrix in="blur" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 22 -9" result="goo" />
            <feComposite in="SourceGraphic" in2="goo" operator="atop" />
          </filter>
        </svg>
        <div><i /><i /></div>
      </div>
      <button type="button" class="effort__persist" aria-pressed={on} aria-label={label} title={label} disabled={disabled} onClick={onClick}>
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true">
          <path d="M12 12c-2-2.7-3.6-4-5.6-4a4 4 0 0 0 0 8c2 0 3.6-1.3 5.6-4s3.6-4 5.6-4a4 4 0 0 1 0 8c-2 0-3.6-1.3-5.6-4z" />
        </svg>
      </button>
    </>
  );
}
