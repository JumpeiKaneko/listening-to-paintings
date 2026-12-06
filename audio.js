var LITE = /[?&]lite/.test((typeof location !== 'undefined' && location.search) || '');
// 音の経路（制作ソフト・展示ページで共通）
//
// ・Androidスマホでも音割れ・プチプチ・処理落ちが起きないよう、AudioContext({ latencyHint: 'playback' }) を採用し、
//   絵の中の音（in）はフルモノラルHRTF、画面外の背景音（out）は軽量な equalpower で360°配置してCPU負荷を抑える。
// ・ガイド音声が鳴っていないときはフル音量（-3 dB）、ガイド再生中のみ diff（15 dB）だけ滑らかにダッキングする。
// ・ビーコン接近度 prox (0〜1) で無段階グラデーション変化（聴取点の奥行き移動＋インと画面外のバランス変化）。
(function () {
  'use strict';

  const dB = (v) => Math.pow(10, (Number(v) || 0) / 20);

  const SPACES = {
    open: { label: '開けた屋外（浜辺・畑）', seconds: 0.9, decay: 7.0, damp: 0.72 },
    street: { label: '建物に囲まれた屋外（街路・広場）', seconds: 1.4, decay: 4.4, damp: 0.65 },
    room: { label: '室内', seconds: 1.9, decay: 3.2, damp: 0.58 }
  };
  const DEFAULT_EFFECTS = { space: 'street', reverb: 0.5, diff: 16 };
  const EFFECTS = [
    { key: 'reverb', label: '響きの量', min: 0, max: 1, step: 0.01, fmt: (v) => Math.round(v * 100) + '%' },
    { key: 'diff', label: '声と音の差', min: 0, max: 30, step: 1, fmt: (v) => '声が ' + Math.round(v) + ' dB 大きい' }
  ];

  const DIST_MIN = 1, DIST_MAX = 500;
  // 画面外の音の音量差は層（out）の曲線 −9−3·pr だけで決める（ここでさらに下げると二重に小さくなる）。反射音への送りだけ −12 dB。
  const OUT_GAIN_DB = 0, OUT_SEND_DB = -12;
  const OUT_AZIMUTHS = [-75, 75, -115, 115, -150, 150, -95, 95, -135, 135];

  const autoLpf = (d) => d <= 3 ? 18000 : Math.round(Math.max(850, 18000 * Math.pow(3 / d, 0.58)));
  const autoHpf = (d) => d <= 5 ? 30 : Math.min(280, Math.round(30 + (d - 5) * 1.5));
  // 距離が遠いほど響きの割合が増える。傾きは空間で変える（屋外は乾いて、室内は湿る）
  const SEND_K = { open: 0.62, street: 0.9, room: 1.3 };
  const autoSend = (d, space) => Math.min(0.62, (0.05 + 0.09 * Math.log(Math.max(1, d))) * (SEND_K[space] || 0.9));
  const wrapDeg = (a) => ((a % 360) + 540) % 360 - 180;
  const REAR_AZ = 100;  // これより後ろ（絶対値）は、後方の手がかり（高域の減衰）を足す
  const IN_AZ_SPAN = 130; // 絵の左端〜右端が張る水平角（度）。端の音は頭の外へ出る

  function refDistOf(work) {
    let min = Infinity;
    (work.sounds || []).forEach((s) => {
      if (s.pos && !s.mute) {
        const d = Math.min(DIST_MAX, Math.max(DIST_MIN, Number(s.dist) || 10));
        if (d < min) min = d;
      }
    });
    return isFinite(min) ? min : 10;
  }
  const distGain = (d, ref) => Math.min(2, (ref || 1) / Math.max(DIST_MIN, d || ref || 1));

  function impulse(ctx, space) {
    const s = SPACES[space] || SPACES.street;
    const len = Math.floor(ctx.sampleRate * s.seconds);
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    const a = s.damp || 0.65;
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const env = Math.exp(-s.decay * i / ctx.sampleRate);
        const w = (Math.random() * 2 - 1) * env;
        lp = lp * a + w * (1 - a);
        d[i] = lp * 0.42;
      }
    }
    return buf;
  }

  const LAYERS = ['in', 'out', 'off'];
  const layerOf = (s) => LAYERS.includes(s.layer) ? s.layer : (s.pos ? 'in' : 'out');
  const STATES = { walk: '歩く', near: '近づく', stop: '止まる', leave: '離れる' };
  const DEFAULT_STATES = { walk: { in: -12, out: -6, off: -12 }, near: { in: -3, out: -6, off: -6 }, stop: { in: 0, out: 0, off: 0 }, leave: { in: -12, out: -3, off: -6 } };
  function stateGains(work, state) {
    if (!state) return { in: 0, out: 0, off: 0 };
    const t = Object.assign({}, DEFAULT_STATES[state] || {}, ((work.interaction || {}).states || {})[state] || {});
    return { in: Number(t.in) || 0, out: Number(t.out) || 0, off: Number(t.off) || 0 };
  }

  const fx = (work) => Object.assign({}, DEFAULT_EFFECTS, work.effects || {});
  function to3D(s, listener) {
    const d = Math.min(DIST_MAX, Math.max(DIST_MIN, Number(s.dist) || 10));
    const lx = listener ? listener.x : 0.5;
    const ly = 0.5;
    const az = ((s.pos.x - lx) * IN_AZ_SPAN) * Math.PI / 180;
    const el = ((ly - s.pos.y) * 55) * Math.PI / 180;
    const P = {
      x: d * Math.cos(el) * Math.sin(az),
      y: d * Math.sin(el),
      z: -d * Math.cos(el) * Math.cos(az),
      dist: d
    };
    const lz = listener ? Number(listener.z) || 0 : 0;
    if (lz) { P.z += lz; P.dist = Math.max(DIST_MIN, Math.hypot(P.x, P.y, P.z)); }
    return P;
  }
  function direction(s, listener) { return to3D(s, listener); }

  function mask(cond, mutes) {
    const c = cond === 'picture' ? { voice: 0, sound: 0 }
      : cond === 'guide' ? { voice: 1, sound: 0 }
      : cond === 'sound' ? { voice: 0, sound: 1 }
      : { voice: 1, sound: 1 };
    return { voice: c.voice * (mutes.voice ? 0 : 1), sound: c.sound * (mutes.sound ? 0 : 1) };
  }

  function makeMonoPanner(ctx, useHrtf) {
    const mono = ctx.createGain();
    mono.channelCount = 1;
    mono.channelCountMode = 'explicit';
    mono.channelInterpretation = 'speakers';
    const pan = ctx.createPanner();
    pan.panningModel = useHrtf && !LITE ? 'HRTF' : 'equalpower';
    pan.distanceModel = 'linear';
    pan.rolloffFactor = 0;
    pan.channelCount = 1;
    pan.channelCountMode = 'explicit';
    mono.connect(pan);
    return { mono, pan };
  }

  function build(ctx, work, buffers, opt) {
    const e = fx(work);
    const g = { sources: [], nodes: [] };
    g.limiter = ctx.createDynamicsCompressor();
    g.limiter.threshold.value = -4;
    g.limiter.knee.value = 8;
    g.limiter.ratio.value = 10;
    g.limiter.attack.value = 0.005;
    g.limiter.release.value = 0.2;
    g.master = ctx.createGain();
    g.master.connect(g.limiter);
    g.limiter.connect(ctx.destination);

    g.conv = ctx.createConvolver(); g.conv.buffer = impulse(ctx, e.space);
    g.wet = ctx.createGain();
    // 環境音のバス：ガイドが鳴っている間だけ 1 kHz 付近を 4 dB 下げ、声の帯域を空ける
    g.eq = ctx.createBiquadFilter(); g.eq.type = 'peaking'; g.eq.frequency.value = 1000; g.eq.Q.value = 0.9; g.eq.gain.value = 0;
    g.eq.connect(g.master);
    g.conv.connect(g.wet); g.wet.connect(g.eq);
    g.sound = ctx.createGain(); g.sound.connect(g.eq);
    g.voice = ctx.createGain(); g.voice.connect(g.master);
    g.layers = {};
    LAYERS.forEach((k) => { g.layers[k] = ctx.createGain(); g.layers[k].connect(g.sound); });
    const horizon = opt.horizon || 180;

    const rnd = (lo, hi) => lo + Math.random() * (hi - lo);
    const start = (buf, loop, dest, from, to, when, o) => {
      o = o || {};
      const s = ctx.createBufferSource();
      const a = Math.max(0, Math.min(Number(from) || 0, buf.duration - 0.01));
      const b = Number(to) > a ? Math.min(Number(to), buf.duration) : buf.duration;
      s.buffer = buf; s.loop = loop;
      const rec = { node: s, offset: a, dur: loop ? undefined : b - a, when: when || 0 };
      if (o.fadeIn) {
        // 立ち上がりを音源ごとにずらす：遅れ（delay）と、ゆっくりしたフェードイン
        const fg = ctx.createGain(); s.connect(fg); fg.connect(dest);
        rec.fade = fg; rec.fadeIn = o.fadeIn; rec.delay = o.delay || 0;
      } else s.connect(dest);
      if (loop) { s.loopStart = a; s.loopEnd = b; if (o.randomStart) rec.offset = a + Math.random() * (b - a); }
      g.sources.push(rec);
      return b - a;
    };
    g.loops = g.loops || [];
    g.evs = g.evs || [];
    const xloop = (buf, dest, from, to) => {
      const a = Math.max(0, Math.min(Number(from) || 0, buf.duration - 0.01));
      const b = Number(to) > a ? Math.min(Number(to), buf.duration) : buf.duration;
      // つなぎ目のクロスフェードは1.5〜3.0秒（短い素材は長さの1/4）。イコールパワー曲線は scheduleLoops 側。
      const L = b - a, xf = L >= 6 ? Math.min(3, Math.max(1.5, L * 0.2)) : Math.max(0.3, L * 0.25);
      if (L < xf * 2 + 0.05) { start(buf, true, dest, from, to, 0, { randomStart: true, fadeIn: rnd(0.8, 2.5), delay: rnd(0, 0.6) }); return; }
      g.loops.push({ buf, dest, a, b, L, xf, long: L >= 6, inXf: xf, next: 0, first: true, delay: rnd(0, 0.7), fadeIn: rnd(0.8, 3.0) });
    };
    // 単発音：基準間隔の ±45% の揺らぎで鳴らし続ける（先読みで予約するので、鳴らし続けても途切れない）
    const events = (buf, s, dest) => {
      const rate = Math.max(0.1, Number(s.rate) || 2);
      const a = Math.max(0, Math.min(Number(s.start) || 0, buf.duration - 0.01));
      const b = Number(s.end) > a ? Math.min(Number(s.end), buf.duration) : buf.duration;
      g.evs.push({ buf, dest, a, b, base: 60 / rate, next: 0, delay: rnd(0, 0.7) });
    };

    // 画面外の音：割り当てた方位を先に決め、後方（±100°以上）の主な2音源だけ HRTF にする（残りは equalpower＋高域の減衰で後方を示す）
    const outAz = new Map();
    (work.sounds || []).filter((s) => !s.pos).forEach((s, i) => outAz.set(s, s.azimuth != null && s.azimuth !== '' ? Number(s.azimuth) : OUT_AZIMUTHS[i % OUT_AZIMUTHS.length]));
    const rearRank = (work.sounds || []).filter((s) => !s.pos && !s.mute && Math.abs(wrapDeg(outAz.get(s))) >= REAR_AZ)
      .sort((p, q) => ((Number(q.gain) || 0) - 20 * Math.log10(Math.max(1, Number(q.dist) || 35))) - ((Number(p.gain) || 0) - 20 * Math.log10(Math.max(1, Number(p.dist) || 35))));
    const rearHrtf = new Set(rearRank.slice(0, 2));
    (work.sounds || []).forEach((s) => {
      const buf = buffers.get(s.file);
      if (!buf) return;
      const vol = ctx.createGain();
      const near = ctx.createGain();
      // 絵の中の音（in）は高精細HRTF、画面外の背景音（out）は軽量equalpowerでスマホ負荷を下げつつ360°配置
      const { mono, pan } = makeMonoPanner(ctx, !!s.pos || rearHrtf.has(s));
      const hpf = ctx.createBiquadFilter(); hpf.type = 'highpass'; hpf.Q.value = 0.7;
      const lpf = ctx.createBiquadFilter(); lpf.type = 'lowpass'; lpf.Q.value = 0.7;
      const send = ctx.createGain();
      vol.connect(hpf);
      hpf.connect(lpf);
      lpf.connect(near);
      near.connect(mono);
      pan.connect(g.layers[layerOf(s)]);
      lpf.connect(send);
      send.connect(g.conv);

      const n = { s, vol, near, pan, hpf, lpf, send, outDefaultAz: null, hrtf: !!s.pos || rearHrtf.has(s) };
      if (!s.pos) n.outDefaultAz = outAz.get(s);
      if (s.mode === 'events') events(buf, s, vol); else xloop(buf, vol, s.start, s.end);
      g.nodes.push(n);
    });

    if (work.guide && work.guide.file && buffers.get(work.guide.file)) {
      const vol = ctx.createGain(); vol.connect(g.voice);
      start(buffers.get(work.guide.file), opt.loopGuide !== false, vol, work.guide.start, work.guide.end);
    }
    update(ctx, g, work, opt, true);
    g.nodes.forEach((n) => {
      const s = n.s;
      if (!s.pos || !n.pan || !s.move || !s.pos2 || !n.pan.positionX) return;
      const T = Math.max(1, Number(s.period) || 10) / 2;
      const A = to3D(s, opt.listener), B = to3D({ pos: s.pos2, dist: s.dist }, opt.listener);
      const t0 = ctx.currentTime;
      for (let i = 0, t = 0; t < horizon; i++, t += T) {
        const P = i % 2 ? A : B;
        n.pan.positionX.linearRampToValueAtTime(P.x, t0 + t + T);
        n.pan.positionY.linearRampToValueAtTime(P.y, t0 + t + T);
        n.pan.positionZ.linearRampToValueAtTime(P.z, t0 + t + T);
      }
    });
    return g;
  }

  // 向き連動：作品ごとに代表6音源（方位が35°以上離れた主なループ音）を選び、向いた方向の1つを持ち上げる。
  // opt.focus = { on: true, yaw: 相対ジャイロ角(度) } ／ 正面±20°は不感帯。向きはリスナーの回転（heading×1.5）と同じ角度で見る。
  function focusReps(g) {
    if (g.reps) return g.reps;
    const c = g.nodes.filter((n) => !n.s.mute && n.s.mode !== 'events' && isFinite(n.az))
      .map((n) => ({ n, lv: (Number(n.s.gain) || 0) - 20 * Math.log10(Math.max(1, Number(n.s.dist) || 10)) + (n.s.pos ? 6 : 0) }))
      .sort((a, b) => b.lv - a.lv);
    const reps = [];
    c.forEach((x) => { if (reps.length < 6 && reps.every((r) => Math.abs(wrapDeg(r.az - x.n.az)) >= 35)) reps.push(x.n); });
    return (g.reps = reps);
  }
  function focusPick(g, work, opt) {
    const yaw = Number(opt.focus.yaw) || 0;
    if (Math.abs(yaw) < 20) return null;
    if (!g.nodes.every((n) => isFinite(n.az))) return null; // 方位が決まる前（初回）はまだ使わない
    const face = wrapDeg(yaw * 1.5);
    let best = null, bd = 45;
    focusReps(g).forEach((n) => { const dd = Math.abs(wrapDeg(n.az - face)); if (dd < bd) { bd = dd; best = n; } });
    return best ? { node: best } : null;
  }
  function update(ctx, g, work, opt, immediate) {
    const e = fx(work);
    const t = ctx.currentTime;
    const set = (p, v, tc) => {
      if (!isFinite(v)) return;
      // 値がほとんど変わらないときは書き換えない（毎回の書き換えがプチプチの原因になる）
      if (!immediate && Math.abs(p.value - v) <= Math.max(1e-4, Math.abs(v) * 0.004)) return;
      p.cancelScheduledValues(t);
      if (immediate) p.setValueAtTime(v, t);
      else p.setTargetAtTime(v, t, tc || 0.1);
    };
    const m = mask(opt.cond, opt.mutes || {});
    const loopCount = Number(opt.loopCount) || (work.sounds || []).filter((s) => !s.mute && s.mode !== "events").length; // opt.loopCount／opt.refDist は測定用（1音源だけ鳴らしても全体と同じ補正にする）
    // 同時ループ数が多い作品でもリミッターで潰れず3Dの分離感を保つためのヘッドルーム補正
    const headroom = 1 / Math.sqrt(Math.max(1, loopCount * 0.55));
    // opt.diff（声と音の差）と opt.trimDb（環境音全体の増減）は、展示ページの調整パネルから渡す
    const diffUse = opt.diff != null && isFinite(Number(opt.diff)) ? Number(opt.diff) : e.diff;
    const soundBase = (m.voice ? dB(-diffUse) : dB(-1)) * headroom * dB(Number(opt.trimDb) || 0);
    set(g.voice.gain, dB(work.guide && work.guide.gain) * m.voice);
    // ダッキング：声が入るときは速く下げ（0.25秒）、声が終わったら遅く戻す（0.5秒）
    const sTarget = soundBase * m.sound;
    set(g.sound.gain, sTarget, sTarget < g.sound.gain.value ? 0.25 : 0.5);
    set(g.eq.gain, m.voice ? -4 : 0, 0.25);

    let st = stateGains(work, opt.state);
    if (typeof opt.prox === 'number' && isFinite(opt.prox)) {
      const pr = Math.max(0, Math.min(1, opt.prox));
      const leaveFade = opt.state === 'walk' ? -24 : opt.state === 'leave' ? -10 : 0;
      // 印（画家の視点）付近でもしっかり聞こえ、絵へ近づくほど奥へ没入し、離れると滑らかに引く
      st = {
        in: -8 + 8 * pr + leaveFade,
        out: -9 - 3 * pr + leaveFade,
        off: -6 + 6 * pr + leaveFade
      };
    }
    LAYERS.forEach((k) => set(g.layers[k].gain, dB(st[k] + (Number((work.mix || {})[k]) || 0)))); // ミックス：層ごとの音量（オフで決める）
    set(g.wet.gain, e.reverb * 0.28 * soundBase * m.sound * dB(st.off));

    const L = ctx.listener, h = (Number(opt.heading) || 0) * 1.5 * Math.PI / 180;
    if (L.forwardX) { set(L.forwardX, Math.sin(h)); set(L.forwardY, 0); set(L.forwardZ, -Math.cos(h)); set(L.upX, 0); set(L.upY, 1); set(L.upZ, 0); }
    else if (L.setOrientation) L.setOrientation(Math.sin(h), 0, -Math.cos(h), 0, 1, 0);

    g.reps = null;
    const solo = (work.sounds || []).some((s) => s.solo && !s.mute);
    const ref = Number(opt.refDist) || refDistOf(work);
    const fo = opt.focus && opt.focus.on ? focusPick(g, work, opt) : null;
    g.focusNow = fo ? fo.node : null;
    g.nodes.forEach((n) => {
      const s = n.s;
      const on = s.mute ? 0 : (!solo || s.solo ? 1 : 0);
      set(n.vol.gain, dB(s.gain) * on);

      let d, px, py, pz;
      if (s.pos) {
        const P = to3D(s, opt.listener);
        d = Math.min(DIST_MAX, Math.max(DIST_MIN, P.dist));
        px = P.x; py = P.y; pz = P.z;
        n.az = Math.atan2(P.x, -P.z) * 180 / Math.PI;
        n.fgain = fo ? (n === fo.node ? dB(5.5) : dB(-2.5)) : 1;
        set(n.near.gain, distGain(d, ref) * n.fgain, fo || n.fWas ? 0.25 : 0.1);
      } else {
        d = Math.min(DIST_MAX, Math.max(DIST_MIN, Number(s.dist) || 35));
        const deg = s.azimuth != null && s.azimuth !== '' ? Number(s.azimuth) : (n.outDefaultAz || 90);
        const rad = deg * Math.PI / 180;
        px = d * Math.sin(rad); py = 0.5; pz = -d * Math.cos(rad);
        n.az = wrapDeg(deg);
        n.fgain = fo ? (n === fo.node ? dB(5.5) : dB(-2.5)) : 1;
        set(n.near.gain, distGain(d, ref) * dB(OUT_GAIN_DB) * n.fgain, fo || n.fWas ? 0.25 : 0.1);
      }
      n.fWas = !!fo;

      if (s.pos && s.move && s.pos2 && !immediate) { /* 動く音の位置は build で決めた動きに任せる */ }
      else if (n.pan.positionX) { set(n.pan.positionX, px); set(n.pan.positionY, py); set(n.pan.positionZ, pz); }
      else n.pan.setPosition(px, py, pz);

      let lpfHz = Number(s.lpf) > 0 ? Number(s.lpf) : autoLpf(d);
      // 後方の手がかり：HRTF でない後ろの音は、後ろへ行くほど高域を落とす（100°で7 kHz、150°で5.5 kHz）
      if (!s.pos && !n.hrtf && Math.abs(n.az) > REAR_AZ) lpfHz = Math.min(lpfHz, 7000 - (Math.abs(n.az) - REAR_AZ) * 30);
      if (fo && n === fo.node) lpfHz = Math.min(18000, lpfHz * 1.35);
      const hpfHz = autoHpf(d);
      const sendVal = s.reverbSend != null && s.reverbSend !== '' ? Number(s.reverbSend) : autoSend(d, e.space);
      set(n.lpf.frequency, lpfHz, fo || n.fWas ? 0.25 : 0.1);
      set(n.hpf.frequency, hpfHz);
      set(n.send.gain, sendVal * (s.pos ? 1 : dB(OUT_SEND_DB)));
    });
  }

  const FADE_IN = new Float32Array(32).map((_, i) => Math.sin((i / 31) * Math.PI / 2));
  const FADE_OUT = new Float32Array(32).map((_, i) => Math.cos((i / 31) * Math.PI / 2));
  const rand = (lo, hi) => lo + Math.random() * (hi - lo);
  function scheduleLoops(ctx, g, until) {
    const now = ctx.currentTime;
    (g.loops || []).forEach((lp) => {
      // スマホが一時停止して時刻が飛んだ場合に、古いループが多重に重ならないよう現在時刻へ揃える
      if (lp.next < now - 0.5) lp.next = now + 0.05;
      while (lp.next < until) {
        // 毎回、素材の中から切り出す位置と長さを変える（つなぎ目の位置が毎回違うので、周期が耳に残らない）
        // 6秒を超える素材：つなぎ目ごとにクロスフェード長を揺らし（±25%）、再生間隔の周期を消す
        const outXf = lp.long ? Math.min(lp.xf * rand(0.85, 1.25), lp.L * 0.25) : lp.xf;
        const minLen = Math.max(Math.max(lp.inXf, outXf) * 2 + 0.05, lp.L * 0.5);
        const d = rand(minLen, Math.max(minLen, lp.L));
        const o = lp.a + rand(0, Math.max(0, lp.L - d));
        const src = ctx.createBufferSource(); src.buffer = lp.buf;
        const env = ctx.createGain(); src.connect(env); env.connect(lp.dest);
        const t = lp.next;
        if (lp.first) {
          const fi = Math.min(lp.fadeIn, d - outXf - 0.02);
          env.gain.setValueAtTime(0, t);
          if (fi > 0.05) env.gain.setValueCurveAtTime(FADE_IN, t, fi); else env.gain.setValueAtTime(1, t + 0.01);
        } else { env.gain.setValueAtTime(0, t); env.gain.setValueCurveAtTime(FADE_IN, t, lp.inXf); }
        env.gain.setValueCurveAtTime(FADE_OUT, t + d - outXf, outXf);
        src.start(t, o, d);
        g.live = (g.live || []).filter((x) => x.end > now); g.live.push({ node: src, end: t + d });
        lp.first = false; lp.next = t + d - outXf; lp.inXf = outXf;
      }
    });
    (g.evs || []).forEach((ev) => {
      if (ev.next < now - 0.5) ev.next = now + 0.05;
      while (ev.next < until) {
        const rate = rand(0.97, 1.03), gain = dB(rand(-1.5, 1.5));
        const src = ctx.createBufferSource(); src.buffer = ev.buf; src.playbackRate.value = rate;
        const env = ctx.createGain(); src.connect(env); env.connect(ev.dest);
        const t = ev.next, d = ev.b - ev.a, end = t + Math.min(d, d / rate);
        if (d > 0.1) {
          env.gain.setValueAtTime(0, t); env.gain.linearRampToValueAtTime(gain, t + 0.005);
          env.gain.setValueAtTime(gain, end - 0.03); env.gain.linearRampToValueAtTime(0, end);
        } else env.gain.setValueAtTime(gain, t);
        src.start(t, ev.a, d);
        g.live = (g.live || []).filter((x) => x.end > now); g.live.push({ node: src, end: t + d + 0.1 });
        ev.next += ev.base * (1 + rand(-0.45, 0.45));
      }
    });
  }
  // 再生開始：全音源を 0.0 秒から一斉に始めず、音源ごとに遅れ・開始位置・フェードイン時間を変える
  function launch(ctx, g, t0) {
    g.sources.forEach((s) => {
      const d0 = s.delay || 0;
      if (s.dur === undefined) s.node.start(t0 + d0, s.offset); else s.node.start(t0 + d0 + s.when, s.offset, s.dur);
      if (s.fade) {
        s.fade.gain.setValueAtTime(0, 0);
        s.fade.gain.setValueCurveAtTime(FADE_IN, t0 + d0, s.fadeIn);
      }
    });
    (g.loops || []).forEach((lp) => { lp.next = t0 + lp.delay; lp.first = true; });
    (g.evs || []).forEach((ev) => { ev.next = t0 + ev.delay + rand(0.2, 1) * ev.base; });
  }
  class Engine {
    constructor() { this.ctx = null; this.graph = null; this.buffers = new Map(); }
    ensure() {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        try { this.ctx = new AC({ latencyHint: 'playback' }); } catch (e) { this.ctx = new AC(); }
      }
      return this.ctx;
    }
    async decode(name, ab) { const b = await this.ensure().decodeAudioData(ab); this.buffers.set(name, b); return b; }
    async load(name, url) {
      if (this.buffers.has(name)) return this.buffers.get(name);
      const r = await fetch(url);
      if (!r.ok) throw new Error('音を読めませんでした：' + name);
      return this.decode(name, await r.arrayBuffer());
    }
    get playing() { return !!this.graph; }
    // fadeSec：絵が替わるときの引き継ぎ時間（前の音が消えるのと新しい音が立ち上がるのを同じ長さで重ねる。既定 0.45 秒）
    play(work, opt, fadeSec) {
      const ctx = this.ensure();
      if (ctx.state === 'suspended') ctx.resume();
      const fs = Math.max(0.45, Number(fadeSec) || 0.45);
      this.stop(true, fs);
      this.graph = build(ctx, work, this.buffers, opt);
      const t0 = ctx.currentTime + 0.06;
      // 立ち上がり時のプチッというノイズを防ぐフェードイン（イコールパワー）
      const cur = new Float32Array(32).map((_, i) => Math.sin((i / 31) * Math.PI / 2) + 0.0001);
      this.graph.master.gain.setValueAtTime(0.0001, ctx.currentTime);
      this.graph.master.gain.setValueCurveAtTime(cur, t0, fs);
      const g = this.graph;
      launch(ctx, g, t0);
      scheduleLoops(ctx, g, t0 + 4);
      g.timer = setInterval(() => scheduleLoops(ctx, g, ctx.currentTime + 4), 500);
    }
    stop(fade, sec) {
      if (!this.graph) return;
      const old = this.graph;
      this.graph = null;
      clearInterval(old.timer);
      const cleanup = () => {
        (old.live || []).forEach((s) => { try { s.node.stop(); } catch (e) { } });
        old.sources.forEach((s) => { try { s.node.stop(); } catch (e) { } });
        try { old.master.disconnect(); old.limiter.disconnect(); } catch (e) { }
      };
      if (fade && this.ctx && this.ctx.state === 'running') {
        const t = this.ctx.currentTime;
        try {
          old.master.gain.cancelScheduledValues(t);
          old.master.gain.setValueAtTime(old.master.gain.value, t);
          const fo = Math.max(0.35, Number(sec) || 0.35);
          old.master.gain.setValueCurveAtTime(new Float32Array(32).map((_, i) => Math.cos((i / 31) * Math.PI / 2) + 0.0001), t, fo);
        } catch (e) { }
        setTimeout(cleanup, Math.round(Math.max(0.35, Number(sec) || 0.35) * 1000) + 60);
      } else cleanup();
    }
    update(work, opt) { if (this.graph) update(this.ctx, this.graph, work, opt, false); }
    async render(work, opt, seconds, only) {
      const sr = 48000, out = {};
      const w = Object.assign({}, work, { sounds: (work.sounds || []).map((s) => Object.assign({}, s, { solo: false })) });
      const runs = { mix: { cond: 'all', mutes: {} }, guide: { cond: 'guide', mutes: {} }, sounds: { cond: 'all', mutes: { voice: true } } };
      for (const [name, r] of Object.entries(runs)) {
        if (only && name !== only) continue;
        const ctx = new OfflineAudioContext(2, Math.floor(sr * seconds), sr);
        const g = build(ctx, w, this.buffers, Object.assign({}, opt, r, { loopGuide: false, horizon: seconds }));
        launch(ctx, g, 0);
        scheduleLoops(ctx, g, seconds);
        out[name] = await ctx.startRendering();
      }
      if (!only) out.measured = rmsDb(out.guide) - rmsDb(out.sounds);
      return out;
    }
  }

  function rmsDb(buf) {
    let sum = 0, n = 0;
    const blk = 4800;
    for (let i = 0; i + blk <= buf.length; i += blk) {
      let s = 0;
      for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let j = i; j < i + blk; j++) s += d[j] * d[j]; }
      s /= blk * buf.numberOfChannels;
      if (s > 1e-7) { sum += s; n++; }
    }
    return n ? 10 * Math.log10(sum / n) : -Infinity;
  }

  function toWav(buf) {
    const ch = buf.numberOfChannels, len = buf.length, sr = buf.sampleRate;
    const data = new DataView(new ArrayBuffer(44 + len * ch * 2));
    const w = (o, s) => { for (let i = 0; i < s.length; i++) data.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); data.setUint32(4, 36 + len * ch * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, ch, true);
    data.setUint32(24, sr, true); data.setUint32(28, sr * ch * 2, true); data.setUint16(32, ch * 2, true);
    data.setUint16(34, 16, true); w(36, 'data'); data.setUint32(40, len * ch * 2, true);
    const chans = []; for (let c = 0; c < ch; c++) chans.push(buf.getChannelData(c));
    let o = 44;
    for (let i = 0; i < len; i++) for (let c = 0; c < ch; c++) { const s = Math.max(-1, Math.min(1, chans[c][i])); data.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2; }
    return new Blob([data], { type: 'audio/wav' });
  }

  window.Engine = Engine;
  window.SENSOR = { tiltX: 0.45, depthMax: 0.65 };
  window.toWav = toWav;
  window.to3D = to3D;
  window.autoLpf = autoLpf;
  window.autoSend = autoSend;
  window.EFFECTS = EFFECTS;
  window.SPACES = SPACES;
  window.DEFAULT_EFFECTS = DEFAULT_EFFECTS;
  window.DIST = { min: DIST_MIN, max: DIST_MAX };
  window.STATES = STATES;
  window.DEFAULT_STATES = DEFAULT_STATES;
})();
