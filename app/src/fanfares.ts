// Поправки в дБ по замерам громкости версий для сравнения при полном уровне.
const trim = { parade: -6.3, velvet: -3.3, crystal: 4.6, marimba: 3.9, radiance: 0.4 };
export type Fanfare = keyof typeof trim;

export function isFanfare(id: string): id is Fanfare {
  return Object.hasOwn(trim, id);
}

export function playFanfare(ctx: BaseAudioContext, output: AudioNode, id: Fanfare) {
  const out = ctx.createGain();
  out.gain.value = 10 ** (trim[id] / 20);
  out.connect(output);
  const start = ctx.currentTime + 0.008;
  function note(
    hz: number,
    t: number,
    amp: number,
    attack: number,
    hold: number,
    decay: number,
    partials: number[][],
    drift = 0,
    pan = 0,
    bend = 0,
  ) {
    const node = ctx.createStereoPanner();
    node.pan.value = pan;
    node.connect(out);
    for (const [ratio, weight, length = 1] of partials) {
      const o = ctx.createOscillator(),
        g = ctx.createGain(),
        beg = start + t;
      const f = hz * ratio * 2 ** (drift / 1200);
      o.frequency.setValueAtTime(f * 2 ** (bend / 1200), beg);
      o.frequency.exponentialRampToValueAtTime(f, beg + Math.max(0.018, attack * 1.6));
      const peak = amp * weight;
      const stop = beg + attack + hold * length + decay * length;
      g.gain.setValueAtTime(0, beg);
      g.gain.linearRampToValueAtTime(peak, beg + attack);
      g.gain.linearRampToValueAtTime(peak * 0.7, beg + attack + hold * length);
      g.gain.exponentialRampToValueAtTime(peak * 0.001, stop);
      g.gain.linearRampToValueAtTime(0, stop + 0.007);
      o.connect(g).connect(node);
      o.start(beg);
      o.stop(stop + 0.009);
    }
  }
  const brass = [
    [1, 1],
    [2, 0.61, 0.97],
    [3, 0.32, 0.94],
    [4, 0.2, 0.89],
    [5, 0.09, 0.8],
    [6, 0.06, 0.65],
  ];
  const soft = [
    [1, 1],
    [2, 0.28, 0.7],
    [3, 0.12, 0.44],
    [4, 0.046, 0.33],
  ];
  const crystal = [
    [1, 1],
    [2.003, 0.24, 0.63],
    [3.01, 0.095, 0.48],
    [4.19, 0.042, 0.28],
    [5.41, 0.03, 0.19],
  ];
  const wood = [
    [1, 1],
    [2.01, 0.12, 0.55],
    [3.97, 0.27, 0.25],
    [9.1, 0.035, 0.15],
  ];
  const keys = [
    [1, 1],
    [2, 0.14, 0.6],
    [3.005, 0.18, 0.35],
    [4.02, 0.04, 0.2],
  ];
  const air = [
    [1, 1],
    [2, 0.08, 0.54],
    [3, 0.035, 0.5],
  ];
  switch (id) {
    case 'parade': {
      // Две атаки до-мажорного аккорда и короткий удар барабана.
      for (const [at, len, vol] of [
        [0, 0.077, 0.79],
        [0.149, 0.93, 1],
      ]) {
        const chord = [
          [130.81, 0.2],
          [261.63, 0.43],
          [329.63, 0.3],
          [392, 0.32],
          [523.25, 0.25],
          [659.25, 0.28],
          [783.99, 0.23],
          [1046.5, 0.2],
        ];
        chord.forEach(([f, g], i) => {
          const a = at + 0.004 * (i % 3);
          note(f, a, g * vol, 0.017, len, len > 0.5 ? 0.43 : 0.15, brass, -4 + (i % 4), -0.37, -28);
          note(
            f,
            a + 0.009,
            g * vol * 0.77,
            0.024,
            len * 0.99,
            len > 0.5 ? 0.51 : 0.14,
            brass,
            5 + (i % 3),
            0.37,
            -17,
          );
          if (at) note(f, a + 0.084, g * 0.16, 0.07, 0.87, 0.69, soft, 9 - i, 0.13);
        });
        note(85, at, 0.55, 0.005, 0.012, 0.29, soft, 0, 0, 920);
        if (at) {
          note(1570, at + 0.08, 0.2, 0.045, 0.778, 0.36, air, 0, -0.16);
          note(2095, at + 0.11, 0.12, 0.028, 0.78, 0.34, air, 1, 0.2);
          note(392, at + 0.18, 0.135, 0.11, 0.69, 0.79, brass, 2, 0.22);
        }
      }
      break;
    }
    case 'velvet': {
      // Мягкий затакт и восходящий ре-мажорный аккорд.
      for (const [f, v] of [
        [220, 0.2],
        [369.99, 0.35],
        [440, 0.73],
      ])
        note(f, 0, v, 0.018, 0.052, 0.23, soft, 0, 0, -36);
      [293.66, 440, 587.33, 739.99, 880].forEach((f, i) => {
        const at = 0.165 + 0.009 * i;
        const a = [0.64, 0.26, 0.56, 0.4, 0.3][i];
        note(f, at, a, 0.031, 0.31, 0.76, soft, -3, -0.25, -20);
        note(f, at + 0.011, a * 0.61, 0.045, 0.3, 0.86, soft, 4, 0.32, -12);
      });
      break;
    }
    case 'crystal': {
      note(659.25, 0, 0.69, 0.005, 0.018, 0.45, crystal, 0, -0.17);
      note(987.77, 0.018, 0.21, 0.004, 0.005, 0.37, crystal);
      [440, 659.25, 880, 1108.73, 1318.51].forEach((f, i) => {
        note(
          f,
          0.153 + 0.014 * i,
          [0.4, 0.33, 0.74, 0.36, 0.25][i],
          0.006,
          0.032,
          1.2 - i * 0.065,
          crystal,
          0,
          (i - 2) / 6,
        );
      });
      note(1760, 0.343, 0.11, 0.015, 0.025, 0.79, air, 0, 0.25);
      break;
    }
    case 'marimba': {
      note(392, 0, 0.81, 0.004, 0.015, 0.25, wood, 0, -0.12, 35);
      note(493.88, 0.085, 0.38, 0.004, 0.009, 0.21, wood, 0, 0.1, 40);
      note(261.63, 0.175, 0.64, 0.006, 0.02, 0.56, wood, 0, -0.2, 32);
      note(523.25, 0.178, 0.83, 0.003, 0.035, 0.69, wood, 0, 0, 20);
      note(659.25, 0.194, 0.45, 0.006, 0.035, 0.54, wood, 0, 0.24);
      note(783.99, 0.204, 0.39, 0.005, 0.034, 0.56, wood);
      note(1046.5, 0.283, 0.15, 0.006, 0.015, 0.46, wood, 0, 0.31);
      break;
    }
    case 'radiance': {
      note(329.63, 0, 0.59, 0.01, 0.03, 0.46, keys);
      note(493.88, 0.022, 0.38, 0.012, 0.03, 0.49, keys, 2, 0.19);
      [220, 329.63, 554.37, 659.25, 830.61, 987.77].forEach((f, i) => {
        const t = 0.187 + i * 0.024,
          a = [0.63, 0.42, 0.55, 0.36, 0.24, 0.19][i];
        note(f, t, a, 0.012, 0.061, 0.85, keys, 0, (i - 2) / 9);
        note(f, t + 0.013, a * 0.64, 0.112, 0.12, 1.1, air, 5, (2 - i) / 9);
      });
      note(1318.51, 0.448, 0.11, 0.03, 0.03, 0.87, crystal, 0, 0.35);
    }
  }
}
