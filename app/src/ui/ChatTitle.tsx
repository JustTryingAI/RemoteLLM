import { useLayoutEffect, useRef } from 'preact/hooks';

const EDGE = 10;
const PAUSE_MS = 3000;
const PX_PER_SECOND = 25;

/** У длинной строки по очереди видны начало и конец. Тап открывает название целиком. */
export function ChatTitle({ title }: { title: string }) {
  const frame = useRef<HTMLSpanElement>(null);
  const line = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const box = frame.current!;
    const text = line.current!;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let motion: Animation | undefined;
    let previous = -1;
    function measure() {
      const overflow = Math.max(0, text.offsetWidth - box.clientWidth);
      const distance = !reduced.matches && box.clientWidth && overflow ? overflow + 2 * EDGE : 0;
      if (distance === previous) return;
      previous = distance;
      motion?.cancel();
      box.toggleAttribute('data-moving', distance > 0);
      if (!distance) return;
      const duration = distance * 1000 / PX_PER_SECOND + PAUSE_MS;
      const pause = PAUSE_MS / (2 * duration);
      const start = `translateX(${EDGE}px)`;
      const end = `translateX(${EDGE - distance}px)`;
      motion = text.animate([
        { transform: start }, { transform: start, offset: pause },
        { transform: end, offset: 1 - pause }, { transform: end },
      ], { duration, direction: 'alternate', iterations: Infinity, delay: PAUSE_MS / 2, fill: 'both' });
    }
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(box);
    observer?.observe(text);
    if (!observer) window.addEventListener('resize', measure);
    reduced.addEventListener('change', measure);
    return () => {
      motion?.cancel();
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      reduced.removeEventListener('change', measure);
    };
  }, [title]);

  return (
    <span ref={frame} class="chat-title" style={{ '--fade': `${EDGE}px` }}>
      <span ref={line} class="chat-title__line">{title}</span>
    </span>
  );
}
