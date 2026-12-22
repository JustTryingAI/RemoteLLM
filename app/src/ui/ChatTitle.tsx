import { useLayoutEffect, useRef } from 'preact/hooks';

const EDGE = 10;
const PAUSE_MS = 3000;
const PX_PER_SECOND = 25;

/** У длинной строки по очереди видны начало и конец. Тап открывает название целиком. */
export function ChatTitle({ title, flush = false }: { title: string; flush?: boolean }) {
  const frame = useRef<HTMLSpanElement>(null);
  const line = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const box = frame.current!;
    const text = line.current!;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let motion: Animation | undefined;
    let fade: Animation | undefined;
    const inset = flush ? 0 : EDGE;
    let previous = -1;
    function measure() {
      const overflow = Math.max(0, text.offsetWidth - box.clientWidth);
      const distance = !reduced.matches && box.clientWidth && overflow ? overflow + 2 * inset : 0;
      if (distance === previous) return;
      previous = distance;
      motion?.cancel();
      fade?.cancel();
      box.toggleAttribute('data-moving', distance > 0);
      if (!distance) return;
      const duration = distance * 1000 / PX_PER_SECOND + PAUSE_MS;
      const pause = PAUSE_MS / (2 * duration);
      const start = `translateX(${inset}px)`;
      const end = `translateX(${inset - distance}px)`;
      const timing = { duration, direction: 'alternate', iterations: Infinity, delay: PAUSE_MS / 2, fill: 'both' } as const;
      // У подписи настройки начальная буква стоит ровно под заголовком.
      if (flush) {
        const edgeTime = Math.min(.01, .5 - pause);
        const right = 'linear-gradient(to right, black calc(100% - var(--fade)), transparent)';
        const left = 'linear-gradient(to right, transparent, black var(--fade))';
        const both = getComputedStyle(box).maskImage;
        fade = box.animate([
          { maskImage: right }, { maskImage: right, offset: pause },
          { maskImage: both, offset: pause + edgeTime }, { maskImage: both, offset: 1 - pause - edgeTime },
          { maskImage: left, offset: 1 - pause }, { maskImage: left },
        ], timing);
      }
      motion = text.animate([
        { transform: start }, { transform: start, offset: pause },
        { transform: end, offset: 1 - pause }, { transform: end },
      ], timing);
    }
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(box);
    observer?.observe(text);
    if (!observer) window.addEventListener('resize', measure);
    reduced.addEventListener('change', measure);
    return () => {
      motion?.cancel();
      fade?.cancel();
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      reduced.removeEventListener('change', measure);
    };
  }, [title, flush]);

  return (
    <span ref={frame} class="chat-title" style={{ '--fade': `${EDGE}px` }}>
      <span ref={line} class="chat-title__line">{title}</span>
    </span>
  );
}
