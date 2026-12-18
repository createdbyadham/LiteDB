// Star becoming the logo's asterisk: one outline that changes shape, never two
// drawings fading into each other. Both shapes are read as a distance from the
// middle at each angle. Star's arms are paired with the asterisk's, a fifth of a
// turn on, so every arm swings into the next place round while its end goes from
// round to cut; the sixth draws in between two of the others.
import React from "react";
import { lerp } from "../film/kit";
import { StarFrame } from "../film/rig";
import { ASTERISK } from "../launch/art";

const RAD = Math.PI / 180;

// Star, in its own px from its middle: src/components/Mascot/art.ts.
const ARM = 23;
const ROUND = 8.6 / 2;
const CORE = 14.6;

/** How far Star's outline is from its middle toward `a` degrees, its arms at 30, 90, 150 and so on. */
const starAt = (a: number, arm: number): number => {
  const d = (((a % 60) + 60) % 60) - 30; // from the nearest arm
  const s = Math.abs(Math.sin(d * RAD));
  const c = Math.cos(d * RAD);
  const side = s > 1e-6 ? ROUND / s : Infinity;
  // along the arm's straight side until it ends, then round its end
  const reach = side * c <= arm ? side : arm * c + Math.sqrt(Math.max(0, ROUND * ROUND - arm * arm * s * s));
  return Math.max(CORE, reach);
};

/** The asterisk's corners from its middle, y up, in the px of its own 256 px drawing. */
const MIDDLE = 127;
const corners = ASTERISK.split(" ").map((c) => {
  const [x, y] = c.split(",").map(Number);
  return { x: x - MIDDLE, y: MIDDLE - y };
});
const angleOf = (p: { x: number; y: number }) => Math.atan2(p.y, p.x) / RAD;

/** How far the asterisk's outline is from its middle toward `a` degrees. */
const asteriskAt = (a: number): number => {
  const dx = Math.cos(a * RAD);
  const dy = Math.sin(a * RAD);
  let far = 0;
  corners.forEach((p, i) => {
    const q = corners[(i + 1) % corners.length];
    const ex = q.x - p.x;
    const ey = q.y - p.y;
    const det = ex * dy - ey * dx;
    if (Math.abs(det) < 1e-9) return;
    const r = (ex * p.y - ey * p.x) / det;
    const along = (dx * p.y - dy * p.x) / det;
    if (r > 0 && along >= -1e-6 && along <= 1 + 1e-6) far = Math.max(far, r);
  });
  return far;
};

/** The angle of corner `i`, taken to be within half a turn of `near`. */
const at = (i: number, near: number) => {
  const a = angleOf(corners[i]);
  return a + Math.round((near - a) / 360) * 360;
};
/** Where one of Star's arms turns round at its end, and where it meets its middle: degrees off the arm. */
const END = Math.atan2(ROUND, ARM) / RAD;
const ROOT = Math.asin(ROUND / CORE) / RAD;

/**
 * An arm and the gap after it, Star's angle to the asterisk's: end to end, side to
 * side, and the curve of Star's middle to the notch. `first` is the corner of the
 * asterisk's arm met first going round; its corners run the other way.
 */
const arm = (star: number, first: number, near: number): [number, number][] => {
  const before = at((first + 1) % 15, near);
  const lo = at(first, near);
  const hi = at((first + 14) % 15, near);
  const after = at((first + 13) % 15, near);
  return [
    [star - 30, before],
    [star - ROOT, lerp(before, lo, 0.12)],
    [star - END, lo],
    [star, (lo + hi) / 2],
    [star + END, hi],
    [star + ROOT, lerp(after, hi, 0.12)],
    [star + 30, after],
  ];
};

type Sample = { from: number; to: number; r: number; sixth: boolean };
/** Every point of the outline: its angle on Star, its angle on the asterisk, and the asterisk's distance there. */
const SAMPLES: Sample[] = [];
const run = (pairs: [number, number][], sixth = false) =>
  pairs.slice(1).forEach(([b, y], i) => {
    const [a, x] = pairs[i];
    for (let n = 0; n < 24; n++) {
      const to = lerp(x, y, n / 24);
      SAMPLES.push({ from: lerp(a, b, n / 24), to, r: asteriskAt(to), sixth });
    }
  });
/** The notch the sixth arm draws in to. */
const NOTCH = at(5, -22);
run([
  [-120, NOTCH],
  [-60, NOTCH],
], true);
run(arm(-30, 4, 16));
run(arm(30, 1, 90));
run(arm(90, 13, 162));
run(arm(150, 10, 234));
run(arm(210, 7, 306));

const EYE = { y: -1, x: 4.4 };

/**
 * `k` 0 is Star exactly as the rig has it, smiling; 1 is the asterisk. `from` and
 * `to` are where each one's middle is and how many px one of its own is drawn at.
 * `smile` goes from 1 to 0 as its eyes close.
 */
export const StarToLogo: React.FC<{
  f: StarFrame;
  k: number;
  smile: number;
  from: { x: number; y: number; s: number };
  to: { x: number; y: number; s: number };
}> = ({ f, k, smile, from, to }) => {
  // It has turned one sixth to smile, which looks the same as not having turned.
  const turned = f.spin - 60 + f.lag;
  const cx = lerp(from.x, to.x, k);
  const cy = lerp(from.y, to.y, k);
  const tilt = lerp(f.angle, 0, k) * RAD;
  const sx = lerp(f.sx, 1, k);
  const sy = lerp(f.sy, 1, k);
  /** Squashed and tilted about its feet, 32 of its px below its middle. */
  const place = (x: number, y: number, foot: number): [number, number] => {
    const px = x * sx;
    const py = (y - foot) * sy;
    return [cx + px * Math.cos(tilt) - py * Math.sin(tilt), cy + foot + px * Math.sin(tilt) + py * Math.cos(tilt)];
  };
  const foot = 32 * from.s;
  // The sixth arm is back inside Star's middle by the time the others are halfway round.
  const left = 1 - Math.min(1, k / 0.5);
  const d = SAMPLES.map(({ from: a, to: b, r, sixth }) => {
    const angle = lerp(a + turned, b, k) * RAD;
    const long = ARM + f.splay;
    const far = lerp(starAt(a, sixth ? lerp(CORE - ROUND, long, left * left * (3 - 2 * left)) : long) * from.s, r * to.s, k);
    const [x, y] = place(far * Math.cos(angle), -far * Math.sin(angle), foot);
    return `${x.toFixed(2)} ${y.toFixed(2)}`;
  }).join("L");
  const tone = (a: number, b: number) => Math.round(lerp(a, b, Math.min(1, Math.max(0, k))));
  const eye = (side: number) => {
    const dot = (x: number, y: number) => place((side * EYE.x + x) * from.s, (EYE.y + y * smile) * from.s, foot).map((n) => n.toFixed(2)).join(" ");
    return <path d={`M${dot(-2.4, 0.9)} Q${dot(0, -2.7)} ${dot(2.4, 0.9)}`} fill="none" stroke="#f4f4f6" strokeWidth={1.6 * from.s * smile} strokeLinecap="round" />;
  };
  return (
    <svg width={1920} height={1080} style={{ position: "absolute", inset: 0 }}>
      <path d={`M${d}Z`} fill={`rgb(${tone(0x2b, 0x0d)},${tone(0x2b, 0x0d)},${tone(0x2f, 0x0e)})`} />
      {smile > 0.02 ? (
        <>
          {eye(-1)}
          {eye(1)}
        </>
      ) : null}
    </svg>
  );
};
