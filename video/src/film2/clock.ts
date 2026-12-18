// Every time in the second film, in each scene's own seconds. The scenes and the
// sound (scripts/film2-sound.mts) both read these, so a beat moved here moves in
// both; run `npm run film2-sound` after changing one. The film is cut twice, once
// to each song, and the two differ only in what is in this file and in the sound.

/** To "Deep Urban", at 120 BPM: a beat is half a second. The hits sit on quarters of a beat where they can. */
const deepUrban = {
  /** 1. You ask for 10% off everything. */
  ask: { hands: 0.1, up: 0.5, type: 0.375, cps: 17, push: 0.85, close: 2.05, glide: 2.0, land: 2.7, send: 3.0, out: 3.1, len: 3.5 },
  /** 2. See every change before it runs. */
  title: { land: 0.25, specs: 0.6, l1: 0.75, l2: 1.5, cps: 24, out: 3.2, len: 3.5 },
  /** 3. The SQL, and the hold: would you approve this? */
  review: { rise: 0.02, lift: 0.2, read: 0.75, say: 0.95, cps: 95, sql: 1.32, sqlCps: 64, push: 0.95, close: 2.75, cap: 3.0, capOut: 5.4, run: 5.45, back: 5.6, len: 6.5 },
  /** 4 and 5. LiteDB comes up, the card lands, the rows give it away, you decline. */
  catch: { rise: 0, push: 0.95, close: 1.6, card: 1.25, jump: 1.28, brace: 2.33, rows: 3.25, mark: 3.5, step: 0.25, cap: 4.5, star: 6.0, peek: 6.25, hide: 7.0, decline: 7.25, land: 7.92, click: 8.25, home: 8.34, len: 10.5 },
  /** 6. You say what you meant, and one digit changes. */
  fix: { fall: 0.02, fallen: 0.5, say: 0.5, type: 1.05, cps: 19, send: 2.0, digit: 2.75, roll: 3.2, rolled: 3.75, cap: 4.0, len: 5.5 },
  /** 7. The card again, with the right prices. You approve, and it runs. */
  yes: { rise: 0, card: 0.4, jump: 0.42, rows: 1.25, mark: 1.5, step: 0.25, answer: 2.5, type: 2.6, cps: 17, live: 3.125, glide: 2.75, land: 3.4, click: 3.75, smile: 3.85, table: 4.5, toast: 4.6, flip: 4.75, flipStep: 0.0625, len: 6.5 },
  /** 8. The SQL looked fine. The rows didn't. */
  line: { l2: 0.5, cps: 21, peer: 1.5, len: 3.0 },
  /** 9 and 10. The button to press, and the logo. */
  end: { rise: 0, hands: 0.25, close: 1.0, glide: 1.03, land: 1.68, click: 2.0, wide: 2.12, jump: 2.44, fall: 2.53, landed: 3.0, square: 2.7, happy: 3.25, morph: 3.75, word: 4.25, cps: 14, foot: 5.0, len: 8.0 },
};
type Times = typeof deepUrban;

/** Beats of the second song, 140 BPM, in seconds. */
const b = (beats: number) => (beats * 60) / 140;
/**
 * To "You Are In My System". Its drop is on beat 35, its full stop on 51, and the
 * drums come back on 67 and again on 83: the card, Decline, the digit, the approved
 * change. Star lands in the logo on 103.
 */
const mySystem: Times = {
  ask: { hands: 0.1, up: 0.45, type: 0.3, cps: 19, push: 0.75, close: 1.8, glide: 1.75, land: 2.3, send: b(6), out: 2.65, len: b(7) },
  title: { land: b(0.5), specs: b(1.25), l1: b(1.5), l2: b(3), cps: 24, out: 3.12, len: b(8) },
  review: { rise: 0.02, lift: 0.2, read: 0.8, say: 1.15, cps: 95, sql: b(4), sqlCps: 64, push: 1.2, close: 3.15, cap: b(8), capOut: b(14), run: 6.05, back: 6.2, len: b(16) },
  catch: {
    rise: 0,
    push: 1.1,
    close: 1.8,
    card: b(4) - 0.25,
    jump: b(4) - 0.22,
    brace: 2.55,
    rows: b(8),
    mark: b(9),
    step: b(0.5),
    cap: b(11),
    star: b(15),
    peek: b(15.5),
    hide: 7.4,
    decline: b(18),
    land: 8.25,
    click: b(20),
    home: b(20) + 0.09,
    len: b(26),
  },
  fix: { fall: 0.02, fallen: 0.5, say: 0.5, type: 1.1, cps: 19, send: b(5), digit: b(7), roll: b(9), rolled: b(10), cap: b(10.5), len: b(14) },
  yes: {
    rise: 0,
    card: b(2) - 0.25,
    jump: b(2) - 0.23,
    rows: b(4),
    mark: b(4.5),
    step: b(0.5),
    answer: b(7),
    type: b(7.25),
    cps: 17,
    live: b(8.5),
    glide: 3.2,
    land: 4.0,
    click: b(10),
    smile: b(10) + 0.1,
    table: b(12),
    toast: b(12) + 0.1,
    flip: b(12.5),
    flipStep: b(1 / 8),
    len: b(18),
  },
  line: { l2: b(1), cps: 21, peer: b(3.5), len: b(6) },
  end: { rise: 0, hands: 0.25, close: b(3), glide: 1.32, land: 2.0, click: b(5.5), wide: 2.48, jump: b(8) - 0.56, fall: b(8) - 0.47, landed: b(8), square: b(8) - 0.3, happy: b(8) + 0.25, morph: b(10), word: b(11), cps: 14, foot: b(13), len: b(19) },
};

/** Each scene's times, and where each one starts in the film, seconds. */
const clock = (t: Times) => {
  const at = { ask: 0, title: 0, review: 0, catch: 0, fix: 0, yes: 0, line: 0, end: 0, total: 0 };
  let start = 0;
  for (const scene of ["ask", "title", "review", "catch", "fix", "yes", "line", "end"] as const) {
    at[scene] = start;
    start += t[scene].len;
  }
  at.total = start;
  return { ...t, at };
};
export type Clock = ReturnType<typeof clock>;
export const DEEP_URBAN = clock(deepUrban);
export const MY_SYSTEM = clock(mySystem);
