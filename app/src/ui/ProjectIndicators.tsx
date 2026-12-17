import { useLayoutEffect, useRef } from 'preact/hooks';
import type { Indicator } from '../chatFilters';
import { t } from '../i18n';

const labels: Record<Indicator, string> = {
  working: t('indicators.working'),
  attention: t('indicators.attention'),
  done: t('indicators.done'),
};

export function ProjectIndicator({ state }: { state: Indicator }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    // Новые точки входят в общую фазу, даже если статус сменился посреди цикла.
    for (const animation of ref.current?.getAnimations?.({ subtree: true }) ?? []) {
      animation.startTime = 0;
    }
  }, []);
  return <span aria-hidden="true" ref={ref} class={`project-signal project-signal--${state}`} />;
}

export function projectLabel(name: string, states?: Set<Indicator>) {
  return [t('indicators.showProject', { name }), ...Array.from(states ?? [], state => labels[state])].join('. ');
}

export function IndicatorLegend() {
  return (
    <div class="project-legend">
      {(Object.keys(labels) as Indicator[]).map(state => (
        <div key={state}><ProjectIndicator state={state} />{labels[state]}</div>
      ))}
    </div>
  );
}
