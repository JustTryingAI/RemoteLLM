// Синтез по частотам и огибающим Hero. Запись для воспроизведения не нужна.
export function playHero(ctx: BaseAudioContext, out: AudioNode, now: number) {
  const body = ctx.createGain();
  body.gain.value = 1.42;
  body.connect(out);
  function tone(hz: number, at: number, peak: number, attack: number, tail: number, glide = 0) {
    const wave = ctx.createOscillator();
    const env = ctx.createGain();
    const t = now + at;
    wave.frequency.setValueAtTime(hz + glide, t);
    wave.frequency.exponentialRampToValueAtTime(hz, t + .045);
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(peak, t + attack);
    env.gain.exponentialRampToValueAtTime(peak * .001, t + attack + tail);
    env.gain.linearRampToValueAtTime(0, t + attack + tail + .006);
    wave.connect(env).connect(body);
    wave.start(t);
    wave.stop(t + attack + tail + .007);
  }

  // Три нарастающих отблеска перед основным ударом.
  for (const [at, gain] of [[0, .032], [.061, .067], [.122, .125]]) {
    for (const [hz, weight] of [[249, .9], [320, 1], [596, .22], [2106, .12], [2280, .14]]) {
      tone(hz, at, gain * weight, .006, .145, 3);
    }
  }

  // Нижние тоны затихают первыми. Близкие частоты дают биения в хвосте.
  tone(184, .183, .39, .003, .088, -38);
  tone(248, .184, .84, .008, .425, -9);
  tone(321, .185, .54, .008, .42, -7);
  tone(499, .185, .39, .006, .65, -5);
  tone(644, .186, .35, .005, .55, -10);
  tone(502, .193, .19, .035, .56);
  tone(639, .194, .18, .045, .64);
  tone(2280, .183, .056, .002, .085);
  tone(460, .242, .036, .045, .47);
  tone(248, .362, .047, .08, .42);
  tone(641, .407, .067, .065, .54);
  tone(499, .421, .033, .06, .55);
}
