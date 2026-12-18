// What the second film's scenes share: the desk the windows sit on, Claude's
// window seen by a camera, the SQL in its transcript, and the type.
import React from "react";
import { AbsoluteFill } from "remotion";
import { Cam, clamp01, DotField, E, headline, lerp, P } from "../film/kit";
import { ClaudeDesktop, CODE_FONT, Groups } from "../film/desktop";
import { PopWord } from "../film/ui";
import { StarFrame, STAR_W } from "../film/rig";
import { StarBody, StarHands } from "./star";

export const ASK = "take 10% off every product";
export const FIX = "10% off, not 90";

/**
 * A camera move between two framings. The zoom is even to the eye (its log is
 * eased), and whatever point both framings agree on stays put while it zooms,
 * so a push goes straight in instead of curving.
 */
export const move = (t: number, a: number, b: number, from: Cam, to: Cam, ease: (x: number) => number = E.inOut): Cam => {
  const k = ease(clamp01((t - a) / (b - a)));
  if (k <= 0) return from;
  if (k >= 1) return to;
  const s = Math.exp(lerp(Math.log(from.s), Math.log(to.s), k));
  const u = Math.abs(to.s / from.s - 1) < 0.02 ? k : (1 / from.s - 1 / s) / (1 / from.s - 1 / to.s);
  return { x: lerp(from.x, to.x, u), y: lerp(from.y, to.y, u), s };
};

/** The dark desk behind the windows. `ink` is the title cards' darker one, 0..1. */
export const Desk: React.FC<{ t: number; ink?: number; children?: React.ReactNode }> = ({ t, ink = 0, children }) => (
  <AbsoluteFill style={{ background: P.paper, overflow: "hidden" }}>
    {ink < 1 ? <DotField t={t} color="#ffffff" opacity={0.05 * (1 - ink)} seed={7} /> : null}
    {ink > 0 ? (
      <AbsoluteFill style={{ background: P.ink, opacity: ink }}>
        <DotField t={t} color="#ffffff" opacity={0.07} seed={1} />
      </AbsoluteFill>
    ) : null}
    {children}
  </AbsoluteFill>
);

const GROUPS: Groups = [
  ["shop", ["Winter sale", "Orders dashboard", "Checkout bug"]],
  ["docs", ["Release notes", "API reference"]],
];

/** Claude's window, wide on the desk. */
export const WIDE: Cam = { x: 640, y: 298.15, s: 0.72 };
/** The statement fills the frame. Scenes 3 and 6 both cut to exactly this. */
export const SQL_CAM: Cam = { x: 542, y: 226, s: 2.75 };
/** Set back and dimmed, with LiteDB in front of it. */
export const BACK: Cam = { x: 640.2, y: 508, s: 0.656 };

/** Claude's window on the desk. `cam` is in the window's 1280x720 px; `behind` and `front` are in its 1920x1080 ones. */
export const Claude: React.FC<
  { cam: Cam; dy?: number; dim?: number; behind?: React.ReactNode; front?: React.ReactNode } & Omit<React.ComponentProps<typeof ClaudeDesktop>, "cam" | "title" | "groups">
> = ({ cam, dy = 0, dim = 0, behind, front, ...window }) => (
  <div style={{ position: "absolute", left: 0, top: 0, width: 1920, height: 1080, transformOrigin: "0 0", transform: `translate(${960 - cam.x * 1.5 * cam.s}px, ${540 - cam.y * 1.5 * cam.s}px) scale(${cam.s})` }}>
    {behind}
    <div style={{ position: "absolute", inset: 0, transform: `translateY(${dy / cam.s}px)`, borderRadius: 18, overflow: "hidden", boxShadow: "0 0 0 2px rgba(255,255,255,0.1), 0 50px 160px rgba(0,0,0,0.75)" }}>
      <ClaudeDesktop title="Winter sale" groups={GROUPS} {...window} />
      {dim > 0 ? <div style={{ position: "absolute", inset: 0, background: `rgba(5,5,6,${dim})` }} /> : null}
    </div>
    {front}
  </div>
);

/** Star over a window's edge at any size: `k` px of the parent to one of Star's own, the edge at y 0. */
export const Perched: React.FC<{ f: StarFrame; left: number; top?: number; k: number; hands?: boolean; o?: number }> = ({ f, left, top = 0, k, hands, o = 1 }) =>
  o <= 0 ? null : (
    <div style={{ position: "absolute", left, top, width: 0, height: 0, transformOrigin: "0 0", transform: `scale(${k})`, opacity: o }}>
      {hands ? (
        <StarHands f={f} />
      ) : (
        <div style={{ position: "absolute", left: f.x, top: f.y, width: STAR_W, height: STAR_W }}>
          <StarBody f={f} />
        </div>
      )}
    </div>
  );

/** One digit turning over to another, every digit in between going past. */
const Roll: React.FC<{ from: number; to: number; k: number }> = ({ from, to, k }) => {
  const at = from + (to - from) * k;
  const blur = k > 0 && k < 1 ? Math.sin(Math.PI * k) * 0.7 : 0;
  return (
    <span style={{ display: "inline-block", position: "relative", width: "1ch", height: 24, overflow: "hidden", verticalAlign: "top" }}>
      {Array.from({ length: 10 }, (_, d) => d)
        .filter((d) => Math.abs(d - at) < 1.2)
        .map((d) => (
          <span key={d} style={{ position: "absolute", left: 0, top: 0, transform: `translateY(${((d - at) * 24).toFixed(2)}px)`, filter: blur > 0.05 ? `blur(${blur.toFixed(2)}px)` : undefined }}>
            {d}
          </span>
        ))}
    </span>
  );
};

const HEAD = "UPDATE products\nSET price = ROUND(price * ";
const TAIL = ", 2)";
/** The statement as Claude's transcript shows it. `shown` characters have streamed in; `fix` turns 0.1 into 0.9. */
export const Sql: React.FC<{ shown?: number; fix?: number; mark?: number; o?: number }> = ({ shown = Infinity, fix = 0, mark = 0, o = 1 }) => {
  const on = Math.max(0, Math.min(HEAD.length, Math.floor(shown)));
  const past = (n: number): React.CSSProperties => ({ visibility: shown > n ? undefined : "hidden" });
  return (
    <div style={{ marginTop: 12, width: "fit-content", background: "#262626", borderRadius: 10, padding: "12px 18px", fontFamily: CODE_FONT, fontSize: 14.5, lineHeight: "24px", whiteSpace: "pre", color: "rgba(255,255,255,0.93)", opacity: o }}>
      {HEAD.slice(0, on)}
      <span style={{ visibility: "hidden" }}>{HEAD.slice(on)}</span>
      <span style={{ ...past(HEAD.length), position: "relative", color: mark > 0.4 ? "#a6f0c9" : undefined }}>
        {mark > 0 ? <span style={{ position: "absolute", left: -3, right: -3, top: -2, bottom: -2, borderRadius: 4, background: `rgba(76,195,138,${(0.28 * mark).toFixed(3)})` }} /> : null}
        <span style={{ position: "relative" }}>
          0.
          <Roll from={1} to={9} k={fix} />
        </span>
      </span>
      <span style={past(HEAD.length + 3)}>{TAIL}</span>
    </div>
  );
};

/** The first film's caption: big words that pop in along the bottom, the point in blue. */
export const Caption: React.FC<{ t: number; at: number; until?: number; words: [string, boolean?][]; shade?: boolean; step?: number }> = ({ t, at, until = Infinity, words, shade, step = 0.06 }) => {
  if (t < at - 0.12 || t > until) return null;
  const out = clamp01((until - t) / 0.14);
  const dark = clamp01((t - at + 0.12) / 0.2) * out;
  return (
    <AbsoluteFill
      style={{
        justifyContent: "flex-end",
        alignItems: "center",
        paddingBottom: 96,
        background: shade ? `linear-gradient(to top, rgba(5,5,6,${0.97 * dark}) 0%, rgba(5,5,6,${0.9 * dark}) 22%, rgba(5,5,6,0) 44%)` : undefined,
      }}
    >
      <div style={{ ...headline, fontSize: 100, height: 100, color: P.fg, display: "flex", alignItems: "flex-end", gap: "0.24em", opacity: out }}>
        {words.map(([text, point], i) => (
          <PopWord key={text} t={t} at={at + i * step} text={text} color={point ? P.key : P.fg} />
        ))}
      </div>
    </AbsoluteFill>
  );
};
