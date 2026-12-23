import type { RefObject } from 'preact';
import { useEffect } from 'preact/hooks';

/** За сколько миллисекунд проходит примерно две трети оставшегося пути. */
const EASE_MS = 55;
const LINE_PX = 24;

/**
 * Обычная мышь листает горизонтальный ряд колесом. Горизонтальный жест тачпада, Shift + колесо,
 * палец и масштаб (Ctrl + колесо) браузер обрабатывает сам. Вертикальный список не трогаем:
 * на широком экране тот же ряд стоит столбцом.
 */
export function useWheelStrip(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const calm = matchMedia('(prefers-reduced-motion: reduce)');
    let target = 0;
    let frame = 0;
    let last = 0;

    function stop() {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    function step(now: number) {
      const left = target - el!.scrollLeft;
      const move = left * (1 - Math.exp(-Math.max(1, now - last) / EASE_MS));
      last = now;
      // Меньше пикселя браузер может округлить до нуля, и ряд не доедет.
      el!.scrollLeft = Math.abs(move) < 1 ? el!.scrollLeft + Math.sign(left) * Math.min(1, Math.abs(left)) : el!.scrollLeft + move;
      frame = Math.abs(target - el!.scrollLeft) < 1 ? 0 : requestAnimationFrame(step);
    }
    function wheel(e: WheelEvent) {
      if (e.ctrlKey || e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      if (getComputedStyle(el!).flexDirection === 'column') return;
      const room = el!.scrollWidth - el!.clientWidth;
      const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE_PX : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? el!.clientWidth : 1;
      // Быстрые повороты складываются: считаем от цели, а не от места, куда ряд успел доехать.
      const from = frame ? target : el!.scrollLeft;
      const next = Math.min(room, Math.max(0, from + e.deltaY * unit));
      if (room <= 0 || next === from) return;
      e.preventDefault();
      target = next;
      if (calm.matches) el!.scrollLeft = target;
      else if (!frame) {
        last = performance.now();
        frame = requestAnimationFrame(step);
      }
    }
    el.addEventListener('wheel', wheel, { passive: false });
    // Человек взялся за ряд сам — доводка не спорит с ним.
    el.addEventListener('pointerdown', stop);
    return () => {
      stop();
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('pointerdown', stop);
    };
  }, []);
}
