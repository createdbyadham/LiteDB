// The second film's sound, for each of the two songs it is cut to: the song, and
// eight recorded effects placed on the film's own clock (src/film2/clock.ts). For
// each it writes two files the film plays together:
//
//   public/film2/<song>/music.mp3     the song, cut to the scenes
//   public/film2/<song>/effects.mp3   keys, clicks, windows, the card landing
//
// None of the recordings are in git, and neither is what this makes from them: they
// are other people's. "Deep Urban" and the effects (audio-src/mixkit, see its
// README.txt) are licensed for posting the film. "You Are In My System"
// (audio-src/system) is not: that cut needs the owners' permission before it is posted.
//
// Run `npm run film2-sound` after changing a time in the clock, or add a song's name
// (deep-urban, my-system) to make only that one.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Clock, DEEP_URBAN, MY_SYSTEM } from "../src/film2/clock.ts";

const SR = 48000;
const temp = mkdtempSync(join(tmpdir(), "film2-sound-"));
const here = dirname(fileURLToPath(import.meta.url));
const from = join(here, "..", "audio-src");
const out = join(here, "..", "public", "film2");

// --- tools --------------------------------------------------------------------

type Stereo = { L: Float64Array; R: Float64Array };
const stereo = (n: number): Stereo => ({ L: new Float64Array(n), R: new Float64Array(n) });
const db = (d: number) => 10 ** (d / 20);

/** The same "random" numbers every run. */
let seed = 7;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};

const compositor = dirname(createRequire(import.meta.url).resolve(`@remotion/compositor-${process.platform === "win32" ? "win32-x64-msvc" : process.platform === "darwin" ? `darwin-${process.arch}` : `linux-${process.arch}-gnu`}/package.json`));
const ffmpeg = (args: string[]) => execFileSync(join(compositor, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"), ["-y", "-loglevel", "error", ...args], { cwd: compositor, maxBuffer: 1 << 30 });

/** A recording at its own 44.1 kHz. */
const SRC = 44100;
const load = (file: string): Stereo => {
  const wav = join(temp, "in.wav");
  if (!existsSync(join(from, file))) throw new Error(`audio-src/${file} is missing. The recordings are not in git; see the top of this script.`);
  ffmpeg(["-i", join(from, file), "-map", "0:a:0", "-c:a", "pcm_s16le", "-ac", "2", "-ar", String(SRC), wav]);
  const raw = readFileSync(wav);
  // past the header's chunks to the sound itself
  let at = 12;
  while (raw.toString("latin1", at, at + 4) !== "data") at += 8 + raw.readUInt32LE(at + 4);
  const s = stereo(Math.floor(Math.min(raw.readUInt32LE(at + 4), raw.length - at - 8) / 4));
  for (let i = 0; i < s.L.length; i++) {
    s.L[i] = raw.readInt16LE(at + 8 + i * 4) / 32768;
    s.R[i] = raw.readInt16LE(at + 10 + i * 4) / 32768;
  }
  return s;
};

/** The value between samples, from the 24 around it. */
const TAPS = 12;
const read = (x: Float64Array, at: number) => {
  const i = Math.floor(at);
  const f = at - i;
  let v = 0;
  for (let k = 1 - TAPS; k <= TAPS; k++) {
    const s = x[i + k];
    if (!s) continue;
    const d = k - f;
    v += s * (Math.abs(d) < 1e-9 ? 1 : (Math.sin(Math.PI * d) / (Math.PI * d)) * (0.5 + 0.5 * Math.cos((Math.PI * d) / (TAPS + 1))));
  }
  return v;
};

/** Everything below `hz` taken out, both ways over the sound so nothing shifts in time. */
const lowCut = (s: Stereo, hz: number, rate: number): Stereo => {
  const w = (2 * Math.PI * hz) / rate;
  const a = Math.sin(w) / Math.SQRT2;
  const c = Math.cos(w);
  const [b0, b1, b2, a1, a2] = [(1 + c) / 2, -(1 + c), (1 + c) / 2, -2 * c, 1 - a].map((v) => v / (1 + a));
  const pass = (x: Float64Array) => {
    const y = new Float64Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = x[i];
      y2 = y1;
      y1 = v;
      y[i] = v;
    }
    return y;
  };
  const both = (x: Float64Array) => pass(pass(x).reverse()).reverse();
  return { L: both(s.L), R: both(s.R) };
};

/** How long one part of a song overlaps the next, seconds. */
const JOIN = 0.012;

// --- the two songs ---------------------------------------------------------------------

type Song = {
  name: string;
  clock: Clock;
  file: string;
  bpm: number;
  /** Its first beat, seconds in. */
  first: number;
  /** How long one of its bars lasts in the film, seconds. */
  bar: number;
  /** Its level in the film; a song mastered louder is turned down more. */
  level: number;
  /** The cut: from when in the film, from which bar of the song, how loud, and how long it overlaps the part before. */
  cut: { at: number; bar: number; gain?: number; over?: number }[];
  /** Where the bass and the kick step out. */
  thin: [number, number][];
  /** Where what was playing rings on in a large room: when, how loud, how long. */
  rings: [number, number, number][];
  /** How long it takes to fade at the end, seconds. */
  fade: number;
};

/** The approval card takes 0.2 s to open, and the first one is open on a downbeat. */
const dropOf = (c: Clock) => c.at.catch + c.catch.card + 0.25;

/**
 * 124 BPM, slowed to the film's 120. Its chords come round every two bars, and each
 * join keeps an odd bar after an even one.
 *   6-7 the intro, rising   8-11 the first groove     79-83 bass, hardly a kick
 *   84-91 the biggest one   124- the drums have stopped and the chords ring out
 * The last beat of 87 and of 123 is a swell into the bar after it.
 */
const deepUrban = (c: Clock): Song => {
  const drop = dropOf(c);
  const ran = c.at.yes + c.yes.table;
  const hold = c.at.title + 6;
  const no = c.at.catch + c.catch.click;
  return {
    name: "deep-urban",
    clock: c,
    file: "mixkit/deep-urban.mp3",
    bpm: 124,
    first: 0,
    bar: 2,
    level: 0.5,
    cut: [
      // the ask, and the groove comes in with the title
      { at: 0, bar: 8 - c.at.title / 2, gain: db(1.5) },
      { at: c.at.title, bar: 8 },
      // the SQL is written: the drums leave it alone with the question
      { at: hold, bar: 7.75 - (drop - 0.5 - hold) / 2, gain: db(2) },
      // the card
      { at: drop - 0.5, bar: 87.75 },
      // declined: it stops on the click, and only the chords are left
      { at: no, bar: 125.375, gain: db(-5) },
      // the fix builds to the moment the approved change runs
      { at: c.at.fix, bar: 84 - (ran - c.at.fix) / 2 },
      // Star lands in the logo
      { at: c.at.end + c.end.landed - 0.5, bar: 123.75 },
    ],
    // until the digit is right, and while the line is read
    thin: [
      [c.at.fix, c.at.fix + c.fix.rolled + 0.25],
      [c.at.line, c.at.end],
    ],
    rings: [
      [hold, 0.12, 1.8],
      [no, 0.16, 2],
    ],
    fade: 2,
  };
};

/**
 * 140 BPM, played as it is: the film is cut to it. Its chords come round every four bars.
 *   30-31 rising, then a beat of nothing     32-35 a groove
 *   68-71 the voice, no drums, rising        72-75 the drop
 *   168-171 one kick and the chords hang, then a roll of kicks into 172
 *   184-187 a groove, then rising            188-190 the drop, with the voice
 *   166-167 rising into 168
 */
const mySystem = (c: Clock): Song => {
  const bar = 240 / 140;
  const no = c.at.catch + c.catch.click;
  const land = c.at.end + c.end.landed;
  return {
    name: "my-system",
    clock: c,
    file: "system/you-are-in-my-system.mp3",
    bpm: 140,
    first: 0.0603,
    bar,
    level: 0.48,
    cut: [
      // the ask, sent in the beat of nothing, and the groove comes in with the title
      { at: 0, bar: 32 - c.at.title / bar },
      // the voice comes in as the SQL is written, and rises to the card
      { at: dropOf(c) - 4 * bar, bar: 68 },
      // declined: it stops on the click, and the chords that hang there are turned up between the kicks
      { at: no, bar: 168 },
      { at: no + 0.35 * bar, bar: 168.35, gain: db(5), over: 0.2 },
      { at: no + 1.88 * bar, bar: 169.88, over: 0.05 },
      { at: no + 2.35 * bar, bar: 170.35, gain: db(5), over: 0.2 },
      { at: no + 3.76 * bar, bar: 171.76, over: 0.05 },
      // the digit is right, and then it rises again to the approved change
      { at: c.at.fix + c.fix.rolled, bar: 184 },
      // the button to press, and Star lands in the logo
      { at: land - 2 * bar, bar: 166 },
      // the chords hang there to the end, without the kicks that come next
      { at: land + 0.35 * bar, bar: 168.35, gain: db(7), over: 0.2 },
      { at: land + 1.7 * bar, bar: 169.2, gain: db(7), over: 0.25 },
      { at: land + 2.2 * bar, bar: 169.2, gain: db(7), over: 0.25 },
    ],
    thin: [],
    rings: [[no, 0.1, 1.6]],
    fade: 2.4,
  };
};

const SONGS = [deepUrban(DEEP_URBAN), mySystem(MY_SYSTEM)];

// --- the effects ------------------------------------------------------------------------

type Clip = Stereo & { hit: number; end: number };
/** `hit` is where it strikes and `end` where there is nothing more, both in ms; `cut` takes out rumble. */
const clip = (file: string, hit: number, until: number, cut = 0): Clip => {
  const s = load(file);
  const c = cut ? lowCut(s, cut, SRC) : s;
  let max = 0;
  for (let i = 0; i < c.L.length; i++) max = Math.max(max, Math.abs(c.L[i]), Math.abs(c.R[i]));
  for (const x of [c.L, c.R]) for (let i = 0; i < x.length; i++) x[i] /= max;
  return { ...c, hit: (hit / 1000) * SRC, end: (until / 1000) * SRC };
};
const KEYS = [clip("mixkit/key-1.wav", 4, 90, 160), clip("mixkit/key-2.wav", 113, 175, 160)];
const CLICK = clip("mixkit/mouse-click.wav", 11, 150);
const QUICK = clip("mixkit/swoosh-quick.wav", 90, 280, 130);
const SHORT = clip("mixkit/swoosh-short.wav", 163, 320, 110);
const POP = clip("mixkit/pop.wav", 28, 165, 90);
const IMPACT = clip("mixkit/impact.wav", 82, 3000);
const CONFIRM = clip("mixkit/confirm.wav", 5, 410);

// --- one film's sound -----------------------------------------------------------------------

const make = (song: Song) => {
  const { at: AT, ask: ASK_T, title: TITLE_T, review: REVIEW_T, catch: CATCH_T, fix: FIX_T, yes: YES_T, line: LINE_T, end: END_T } = song.clock;
  const N = Math.ceil(AT.total * SR);
  seed = 7;

  // in film time
  const ask = (t: number) => AT.ask + t;
  const title = (t: number) => AT.title + t;
  const review = (t: number) => AT.review + t;
  const caught = (t: number) => AT.catch + t;
  const fix = (t: number) => AT.fix + t;
  const yes = (t: number) => AT.yes + t;
  const line = (t: number) => AT.line + t;
  const end = (t: number) => AT.end + t;
  const DROP = dropOf(song.clock);
  const NO = caught(CATCH_T.click);
  const RAN = yes(YES_T.table);
  const LAND = end(END_T.landed);

  // the song
  const track = load(song.file);
  const BAR = (240 / song.bpm) * SRC;
  const music = stereo(N);
  song.cut.forEach((part, n) => {
    // each part runs on a little under the next, which starts just ahead of its beat
    const over = part.over ?? JOIN;
    const next = song.cut[n + 1];
    const to = next?.at ?? AT.total;
    const out = next?.over ?? JOIN;
    for (let i = Math.max(0, Math.round((part.at - over) * SR)); i < Math.min(N, Math.round(to * SR)); i++) {
      const t = i / SR;
      const k = Math.min(1, (t - part.at + over) / over, (to - t) / out) * (part.gain ?? 1);
      const p = song.first * SRC + (part.bar + (t - part.at) / song.bar) * BAR;
      music.L[i] += read(track.L, p) * k;
      music.R[i] += read(track.R, p) * k;
    }
  });
  if (song.thin.length) {
    const thin = lowCut(music, 230, SR);
    for (const [a, b] of song.thin)
      for (let i = Math.round(a * SR); i < Math.round(b * SR); i++) {
        const k = Math.min(1, (i / SR - a) / 0.02, (b - i / SR) / 0.02);
        music.L[i] += (thin.L[i] - music.L[i]) * k;
        music.R[i] += (thin.R[i] - music.R[i]) * k;
      }
  }
  // what was playing when it stopped, ringing on
  const ring = (at: number, gain: number, secs: number) => {
    const take = Math.round(0.35 * SR);
    const a = Math.round(at * SR) - take;
    const src = lowCut({ L: music.L.slice(a, a + take), R: music.R.slice(a, a + take) }, 200, SR);
    const len = Math.round(secs * SR);
    for (const side of ["L", "R"] as const) {
      // sparse at first and then too dense to pick apart, darker as it goes
      const hits: [number, number][] = [];
      for (let i = Math.round(0.012 * SR); i < len; i += 1 + Math.floor(rnd() * 46)) hits.push([i, (rnd() * 2 - 1) * Math.exp((-6.2 * i) / len)]);
      const wet = new Float64Array(take + len);
      for (const [d, g] of hits) for (let i = 0; i < take; i++) wet[i + d] += src[side][i] * g;
      let lp = 0;
      for (let i = 0; i < wet.length && a + i < N; i++) {
        lp += (wet[i] - lp) * (0.5 - 0.38 * Math.min(1, i / wet.length));
        if (i >= take) music[side][a + i] += lp * gain;
      }
    }
  };
  for (const [at, gain, secs] of song.rings) ring(at, gain, secs);
  // in from nothing at the start, and away at the end
  for (let i = 0; i < N; i++) {
    const k = Math.min(1, i / (0.03 * SR)) * Math.min(1, (N - 1 - i) / (song.fade * SR)) ** 1.5;
    music.L[i] *= k;
    music.R[i] *= k;
  }

  const effects = stereo(N);
  /** A recording striking at `t`. `rate` is its speed, and so its pitch. */
  const play = (c: Clip, t: number, gain: number, rate = 1, pan = 0) => {
    const step = (SRC / SR) * rate;
    const a = Math.round((t - c.hit / (SRC * rate)) * SR);
    const n = Math.floor(c.end / step);
    const l = gain * Math.cos(((pan + 1) * Math.PI) / 4) * Math.SQRT2;
    const r = gain * Math.sin(((pan + 1) * Math.PI) / 4) * Math.SQRT2;
    for (let i = 0; i < n; i++) {
      const at = a + i;
      if (at < 0 || at >= N) continue;
      // the last third fades, so a long tail is never cut off
      const k = Math.min(1, i / 48, (n - i) / (n / 3));
      effects.L[at] += read(c.L, i * step) * l * k;
      effects.R[at] += read(c.R, i * step) * r * k;
    }
  };
  const key = (t: number, g = 1, rate = 1) => play(KEYS[rnd() < 0.5 ? 0 : 1], t, 0.34 * g * (0.75 + rnd() * 0.45), rate * (0.92 + rnd() * 0.2), rnd() * 0.3 - 0.15);
  /** One key for each character that is not a space, at the rate the film types them. */
  const keys = (text: string, at: number, cps: number, g = 1, every = 1) =>
    [...text].forEach((c, i) => {
      if (c !== " " && i % every === 0) key(at + (i + 1) / cps + (rnd() - 0.5) * 0.008, g);
    });
  /** The caption's words, as they arrive. */
  const words = (at: number, n: number) => {
    for (let i = 0; i < n; i++) play(POP, at + i * 0.06, 0.2, 0.9 + i * 0.05);
  };
  /** If the song is slowed, a note that has to agree with it is too. */
  const TUNED = 240 / song.bar / song.bpm;
  /** Where an ease-in-out (the film's E.inOut, 0.65 0 0.35 1) reaches `v`. */
  const easeAt = (v: number) => {
    let lo = 0;
    let hi = 1;
    const at = (s: number, a: number, b: number) => 3 * (1 - s) ** 2 * s * a + 3 * (1 - s) * s * s * b + s ** 3;
    for (let i = 0; i < 40; i++) {
      const m = (lo + hi) / 2;
      if (at(m, 0, 1) < v) lo = m;
      else hi = m;
    }
    return at(lo, 0.65, 0.35);
  };

  // 1. the ask
  play(POP, ask(ASK_T.up + 0.12), 0.1, 0.75);
  keys("take 10% off every product", ask(ASK_T.type), ASK_T.cps);
  play(CLICK, ask(ASK_T.send), 0.4);
  play(SHORT, ask(ASK_T.out + 0.2), 0.3);
  // 2. the title
  play(IMPACT, title(TITLE_T.land), 0.4, 1.25);
  keys("See every change", title(TITLE_T.l1), TITLE_T.cps, 0.6, 2);
  keys("before it runs.", title(TITLE_T.l2), TITLE_T.cps, 0.6, 2);
  // 3. the SQL
  play(SHORT, review(REVIEW_T.rise + 0.18), 0.28, 0.85);
  play(POP, review(REVIEW_T.read), 0.14, 1.1);
  for (let i = 0; i < 12; i++) key(review(REVIEW_T.sql + i * 0.064), 0.4, 1.1);
  words(review(REVIEW_T.cap), 4);
  play(QUICK, review(REVIEW_T.back + 0.3), 0.18, 0.75);
  // 4 and 5. the catch
  play(SHORT, caught(CATCH_T.rise + 0.2), 0.32, 0.85);
  play(IMPACT, DROP - 0.03, 0.95, 0.85);
  play(POP, caught(CATCH_T.jump + 0.87), 0.2, 0.7);
  for (let i = 0; i < 3; i++) play(POP, caught(CATCH_T.mark + i * CATCH_T.step), 0.42, [1, 0.89, 0.79][i]);
  words(caught(CATCH_T.cap), 3);
  play(IMPACT, caught(CATCH_T.cap + 0.04), 0.4, 1.1);
  play(CLICK, NO, 0.5);
  play(QUICK, caught(CATCH_T.click + 0.2), 0.16);
  play(QUICK, caught(CATCH_T.click + 0.65), 0.12, 0.8);
  play(POP, caught(CATCH_T.click + 0.99), 0.22, 0.7);
  // 6. one digit
  play(SHORT, fix(FIX_T.fall + 0.24), 0.28, 0.8);
  play(POP, fix(FIX_T.say + 0.04), 0.14, 0.95);
  keys("10% off, not 90", fix(FIX_T.type), FIX_T.cps);
  key(fix(FIX_T.send), 1.5, 0.9);
  for (let d = 0; d < 8; d++) key(fix(FIX_T.roll + (FIX_T.rolled - FIX_T.roll) * easeAt((d + 0.5) / 8)), 0.8, 1 + d * 0.05);
  play(CONFIRM, fix(FIX_T.rolled), 0.15, TUNED);
  words(fix(FIX_T.cap), 2);
  // 7. the yes
  play(SHORT, yes(YES_T.rise + 0.2), 0.3, 0.85);
  play(IMPACT, yes(YES_T.card + 0.15), 0.7, 0.95);
  for (let i = 0; i < 3; i++) play(POP, yes(YES_T.mark + i * YES_T.step), 0.36, [1, 1.12, 1.26][i]);
  keys("products", yes(YES_T.type), YES_T.cps);
  // Approve unlocks
  play(POP, yes(YES_T.live), 0.4, 0.6);
  play(CLICK, yes(YES_T.click), 0.5);
  play(IMPACT, RAN, 0.55, 1.05);
  for (let i = 0; i < 8; i++) play(POP, yes(YES_T.flip + 0.14 + i * YES_T.flipStep), 0.14, 1.1 + i * 0.07, i / 7 - 0.5);
  play(CONFIRM, yes(YES_T.toast + 0.12), 0.17, TUNED);
  // 8. the line
  keys("The rows didn't.", line(LINE_T.l2), LINE_T.cps, 0.8);
  // 9 and 10. try it, and the logo
  play(SHORT, end(END_T.rise + 0.2), 0.28, 0.85);
  play(CLICK, end(END_T.click), 0.5);
  play(QUICK, end(END_T.jump + 0.14), 0.16, 0.9);
  play(SHORT, end(END_T.fall + 0.28), 0.26, 0.75);
  play(IMPACT, LAND, 0.95, 0.9);
  play(QUICK, end(END_T.morph + 0.2), 0.2, 0.7);
  keys("LiteDB", end(END_T.word), END_T.cps, 0.9);

  /** The two are played on top of each other, so they are held under this together. */
  const CEILING = db(-1.2);
  const LEVEL = { music: song.level, effects: 0.95 };
  // the music leans back a little for what lands on it
  const bow = new Float64Array(N).fill(1);
  for (const [t, depth] of [[DROP, 0.3], [yes(YES_T.card + 0.15), 0.3], [LAND, 0.2]] as [number, number][])
    for (let i = Math.round((t - 0.02) * SR); i < Math.min(N, Math.round((t + 1) * SR)); i++) {
      const x = i / SR - t;
      bow[i] = Math.min(bow[i], 1 - depth * (x < 0 ? 1 + x / 0.02 : Math.exp(-x / 0.18)));
    }
  for (let i = 0; i < N; i++) {
    music.L[i] *= LEVEL.music * bow[i];
    music.R[i] *= LEVEL.music * bow[i];
    effects.L[i] *= LEVEL.effects;
    effects.R[i] *= LEVEL.effects;
  }
  // one limiter for both: it looks 4 ms ahead and lets go over 90
  const hold = new Float64Array(N);
  const AHEAD = Math.round(0.004 * SR);
  for (let i = 0; i < N; i++) hold[i] = Math.min(1, CEILING / Math.max(1e-9, Math.abs(music.L[i] + effects.L[i]), Math.abs(music.R[i] + effects.R[i])));
  {
    let g = 1;
    for (let i = 0; i < N; i++) {
      g = Math.min(hold[i], g + (1 - g) / (0.09 * SR));
      hold[i] = g;
    }
    g = 1;
    for (let i = N - 1; i >= 0; i--) {
      g = Math.min(hold[i], g + 1 / AHEAD);
      hold[i] = g;
    }
  }

  const dir = join(out, song.name);
  mkdirSync(dir, { recursive: true });
  const write = (name: string, s: Stereo) => {
    const pcm = Buffer.alloc(44 + N * 4);
    pcm.write("RIFF", 0);
    pcm.writeUInt32LE(36 + N * 4, 4);
    pcm.write("WAVEfmt ", 8);
    pcm.writeUInt32LE(16, 16);
    pcm.writeUInt16LE(1, 20);
    pcm.writeUInt16LE(2, 22);
    pcm.writeUInt32LE(SR, 24);
    pcm.writeUInt32LE(SR * 4, 28);
    pcm.writeUInt16LE(4, 32);
    pcm.writeUInt16LE(16, 34);
    pcm.write("data", 36);
    pcm.writeUInt32LE(N * 4, 40);
    for (let i = 0; i < N; i++) {
      pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s.L[i] * hold[i])) * 32767), 44 + i * 4);
      pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s.R[i] * hold[i])) * 32767), 46 + i * 4);
    }
    const wav = join(temp, `${name}.wav`);
    writeFileSync(wav, pcm);
    ffmpeg(["-i", wav, "-c:a", "libmp3lame", "-b:a", "256k", join(dir, `${name}.mp3`)]);
    console.log(`public/film2/${song.name}/${name}.mp3`);
  };
  write("music", music);
  write("effects", effects);
};

const only = process.argv.slice(2);
for (const song of SONGS) if (!only.length || only.includes(song.name)) make(song);
rmSync(temp, { recursive: true });
