// The second film's scenes, modeled on Anthropic's "Claude Code Review" film:
// the same beats on the same clock, with LiteDB's look and its own story. You
// ask for 10% off everything, the agent writes price * 0.1, and the rows give it
// away. Every time is in ./clock.ts, which the sound reads too and which has one
// set of them for each song the film is cut to.
import React from "react";
import { AbsoluteFill } from "remotion";
import { Cam, Caret, clamp01, E, headline, lerp, mono, p, P, pressAt, spr, Stage, typed, typedEnd, useT } from "../film/kit";
import { glide } from "../film/motion";
import { over } from "../film/cursor";
import { DESKTOP, Line } from "../film/desktop";
import { dialogAnim } from "../film/app";
import { PEEK, perchDialog, perchHome, speech, starAt } from "../film/rig";
import { squircle } from "../launch/art";
import { useClock } from "./cut";
import { ASK, BACK, Caption, Claude, Desk, FIX, move, Perched, Sql, SQL_CAM, WIDE } from "./desk";
import { CARD, Changed, FirstScreen, OLD_PRICES, OPEN, priced, Shop, TRY, UpdateCard } from "./shop";
import { StarToLogo } from "./morph";
import { StarBody } from "./star";

/** A window coming to rest: most of the way at once, then a long soft landing. */
const settle = (t: number, a: number, d = 0.6) => E.out(clamp01((t - a) / d));
/** A line of the transcript arriving. */
const arrive = (t: number, at: number) => p(t, at, at + 0.22);
const lines = (...l: (Line | false)[]) => l.filter(Boolean) as Line[];
/** A text cursor waiting: on for half a second, off for half. */
const blink = (t: number) => Math.floor(t * 2) % 2 === 0;
/** The card's clock, from five minutes. */
const expires = (since: number) => `4:${String(59 - Math.floor(Math.max(0, since))).padStart(2, "0")}`;
/** Star's script is simulated from a second early, so a scene can open with it already settled. */
const PRE = 1;

// --- 1. The ask -----------------------------------------------------------------

const SEND_CAM: Cam = { x: 747.5, y: 600, s: 1.64 };
/** Star at 170 px on Claude's wide window: px of the window to one of Star's. */
const ON_CLAUDE = 170 / 0.72 / 64;

export const Ask: React.FC = () => {
  const A = useClock().ask;
  const t = useT();
  const cam = move(t, A.push, A.close, WIDE, SEND_CAM);
  const f = starAt("ask", t, A.len, [
    { at: 0, look: { x: -140, y: 260 } },
    { at: A.hands, climb: { x: 0, y: -PEEK }, show: 21 },
    { at: A.up, climb: { x: 0, y: -PEEK } },
    { at: A.up + 0.25, widen: 1.08 },
  ]);
  const cur = t >= A.glide ? glide(t, A.glide, A.land - A.glide, { x: 930, y: 560 }, { x: DESKTOP.send.x + 4, y: DESKTOP.send.y + 4 }) : null;
  const gone = p(t, A.out, A.len, E.in);
  return (
    <Desk t={t}>
      <AbsoluteFill style={{ filter: gone > 0 ? `blur(${(26 * gone).toFixed(1)}px)` : undefined, opacity: 1 - gone, transform: `scale(${1 + 0.05 * gone})` }}>
        <Claude
          cam={cam}
          lines={[]}
          input={typed(ASK, t, A.type, A.cps)}
          caret={t < typedEnd(ASK, A.type, A.cps) || blink(t)}
          press={pressAt(t, A.send)}
          cursor={cur ? { ...cur, hand: over(cur, { x: DESKTOP.send.x - 14, y: DESKTOP.send.y - 14, w: 28, h: 28 }) } : null}
          behind={t > A.hands ? <Perched f={f} left={1390} k={ON_CLAUDE} /> : null}
          front={t > A.hands ? <Perched f={f} left={1390} k={ON_CLAUDE} hands /> : null}
        />
      </AbsoluteFill>
    </Desk>
  );
};

// --- 2. The title -----------------------------------------------------------------

const L1 = "See every change";
const L2 = "before it runs.";
/** Where Star stands on the title card, screen px. */
const STAND = { left: 835, top: 196, size: 250 };

export const Title: React.FC = () => {
  const T = useClock().title;
  const t = useT();
  const f = starAt("title", t, T.len, [
    // 131 px is a quarter of a second of falling
    { at: 0, drop: { x: 0, y: 0 }, from: -131 * (T.land / 0.25) ** 2 },
    { at: T.specs - 0.16, widen: 1.12 },
    { at: T.specs, specs: 0 },
    { at: T.specs + 0.3, widen: 1 },
    { at: T.l1 + 0.1, look: { x: 10, y: 190 } },
    { at: T.l1 + 0.45, look: { x: 80, y: 190 } },
    { at: T.l2 + 0.1, look: { x: 5, y: 200 } },
    { at: T.l2 + 0.45, look: { x: 60, y: 200 } },
    { at: T.out - 0.35, look: null },
  ]);
  const out = p(t, T.out, T.len - 0.02, E.in);
  return (
    <Desk t={t} ink={1}>
      <Perched f={f} left={STAND.left} top={STAND.top} k={STAND.size / 64} />
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 520,
          ...headline,
          fontSize: 134,
          textAlign: "center",
          lineHeight: 1.04,
          opacity: 1 - out,
          filter: out > 0 ? `blur(${(10 * out).toFixed(1)}px)` : undefined,
          transform: `translateY(${(40 * out).toFixed(1)}px)`,
        }}
      >
        {/* tall enough that the next line's caret clears the tail of the g in "change" */}
        <div style={{ color: P.fg, height: "1.15em" }}>
          {typed(L1, t, T.l1, T.cps)}
          {t >= T.l1 && t < T.l2 ? <Caret t={t} idleFrom={typedEnd(L1, T.l1, T.cps)} /> : null}
        </div>
        <div style={{ color: P.muted, height: "1.04em" }}>
          {typed(L2, t, T.l2, T.cps)}
          {t >= T.l2 ? <Caret t={t} idleFrom={typedEnd(L2, T.l2, T.cps)} /> : null}
        </div>
      </div>
    </Desk>
  );
};

// --- 3. The SQL --------------------------------------------------------------------

const SAY = "I'll take 10% off all 8 products:";
const asked: Line = { kind: "user", text: ASK };
const read: Line = { kind: "tool", text: "Read the products table", state: "ok" };
const wrote: Line = {
  kind: "say",
  text: (
    <>
      {SAY}
      <Sql />
    </>
  ),
};
const run: Line = { kind: "tool", text: "Run SQL", state: "run" };

export const Review: React.FC = () => {
  const R = useClock().review;
  const t = useT();
  const cam = t < R.back ? move(t, R.push, R.close, WIDE, SQL_CAM) : move(t, R.back, R.len, SQL_CAM, BACK);
  // Star comes over from the title card, standing, and ends up with its hands on the window that rises in front of it.
  const f = starAt("review", t + PRE, PRE + R.close + 0.25, [
    { at: 0, place: { x: 0, y: 0 } },
    { at: 0, specs: 0 },
    { at: PRE + 0.05, look: { x: 20, y: 200 } },
  ]);
  const k = spr(t, R.lift, 0.5, 0.66);
  const w = (v: number) => v / WIDE.s;
  const star = {
    left: lerp(w(STAND.left - 268.8), w(875 - 268.8), k),
    top: lerp(w(STAND.top - 218), -PEEK * ON_CLAUDE, k),
    k: lerp(w(STAND.size) / 64, ON_CLAUDE, k),
  };
  const talk = lines(
    asked,
    { ...read, state: t < R.read ? "run" : "ok" } as Line,
    t >= R.say && {
      kind: "say",
      text: (
        <>
          {SAY.slice(0, Math.floor((t - R.say) * R.cps))}
          {t >= R.sql - 0.06 ? <Sql shown={(t - R.sql) * R.sqlCps} o={p(t, R.sql - 0.06, R.sql + 0.12)} /> : null}
        </>
      ),
    },
    t >= R.run && { ...run, o: arrive(t, R.run) },
  );
  return (
    <Desk t={t} ink={1 - p(t, 0, 0.6, E.inOut)}>
      <Claude
        cam={cam}
        dy={(1 - settle(t, R.rise, 0.75)) * 900}
        lines={talk}
        input=""
        caret={false}
        running
        behind={t < R.close ? <Perched f={f} left={star.left} top={star.top} k={star.k} /> : null}
        front={t < R.close ? <Perched f={f} left={star.left} top={star.top} k={star.k} hands o={p(t, R.lift + 0.2, R.lift + 0.32)} /> : null}
      />
      <Caption t={t} at={R.cap} until={R.capOut} words={[["Would"], ["you"], ["approve", true], ["this?"]]} />
    </Desk>
  );
};

// --- 4 and 5. LiteDB, and the catch ---------------------------------------------------

/** LiteDB's window in front of Claude's, then close enough that it is the frame. */
const FRONT: Cam = { x: 639.6, y: 351, s: 1.11 };
const LANDING: Cam = { x: 640, y: 384, s: 1.5 };
const ROWS: Cam = { x: 534, y: 392, s: 4.6 };
const FACE: Cam = { x: 856, y: 98, s: 6.6 };
/** The card's lower half, edge to edge: what you have to type, and the two buttons. */
const ANSWER: Cam = { x: 640, y: 496, s: 2.9 };
/** Star on top of the card as it closes; the camera follows it home from here. */
const LEAVING: Cam = { x: 800, y: 236, s: 2.4 };
/** Star back home on the status bar, saying what happened. */
const SAFE: Cam = { x: 752, y: 628, s: 2.9 };
const HOME = perchHome(760, 776);
const ON_CARD = perchDialog(CARD.x + CARD.w, CARD.y);
const middle = (b: { x: number; y: number; w: number; h: number }) => ({ x: b.x + b.w * 0.6, y: b.y + b.h * 0.56 });

export const Catch: React.FC = () => {
  const C = useClock().catch;
  const t = useT();
  const f = starAt("catch2", t + PRE, PRE + C.len, [
    { at: 0, place: HOME },
    { at: 0, look: { x: 700, y: 300 } },
    { at: PRE + C.jump, jump: ON_CARD },
    { at: PRE + C.jump, look: { x: 560, y: 430 } },
    { at: PRE + C.brace, brace: true },
    { at: PRE + C.peek, part: 1 },
    { at: PRE + C.peek + 0.06, widen: 1.24 },
    { at: PRE + C.hide, part: 0 },
    { at: PRE + C.click, brace: false },
    { at: PRE + C.click, widen: 1 },
    { at: PRE + C.click + 0.12, jump: HOME },
    { at: PRE + C.click + 0.12, look: null },
    { at: PRE + C.click + 1.08, gesture: "shake" },
  ]);
  const say = speech(t, [
    ["Claude Code wants to run UPDATE on\nproducts. It's waiting for your approval", C.brace + 0.05, C.rows],
    ["Claude Code's UPDATE on\nproducts didn't run. You declined it", C.click + 0.95, C.len - 0.2],
  ]);
  const dlg = dialogAnim(t, C.card, C.click);
  const cam = t < C.rows ? move(t, C.push, C.close, FRONT, LANDING) : t < C.star ? ROWS : t < C.decline ? FACE : t < C.home ? ANSWER : move(t, C.click + 0.5, C.click + 1.16, LEAVING, SAFE);
  const cur = t >= C.decline && t < C.home ? glide(t, C.decline + 0.05, C.land - C.decline - 0.05, { x: 1000, y: 700 }, middle(CARD.decline)) : null;
  const drop = (1 - settle(t, C.rise, 0.7)) * 1010;
  return (
    <Desk t={t}>
      {t < C.close ? <Claude cam={BACK} dim={0.62 * p(t, C.rise, C.rise + 0.45, E.inOut)} lines={[asked, read, wrote, run]} input="" caret={false} running /> : null}
      <Stage cam={cam} cy={540 + drop}>
        <Shop star={f} said={{ say, right: t < C.click + 0.3 }} scrim={dlg.o} cursor={cur ? { ...cur, hand: over(cur, CARD.decline) } : null}>
          {dlg.o > 0 ? (
            <UpdateCard
              by="0.1"
              prices={priced(0.1)}
              mark={(i) => (i < 3 ? p(t, C.mark + i * C.step, C.mark + i * C.step + 0.2) : 0)}
              caret={blink(t)}
              expires={expires(t - C.card)}
              hot={cur && over(cur, CARD.decline) ? "decline" : undefined}
              press={{ decline: pressAt(t, C.click) }}
              o={dlg.o}
              s={dlg.s}
              dy={dlg.dy}
            />
          ) : null}
        </Shop>
      </Stage>
      <Caption t={t} at={C.cap} until={C.star} words={[["That's"], ["90%", true], ["off."]]} shade />
    </Desk>
  );
};

// --- 6. One digit ------------------------------------------------------------------------

/** The end of the conversation and the box you type in. */
const TALK: Cam = { x: 747.5, y: 545, s: 1.6 };
const corrected = (fix: number, mark: number): Line[] => [
  { kind: "user", text: FIX },
  read,
  {
    kind: "say",
    text: (
      <>
        10% off keeps 90% of the price:
        <Sql fix={fix} mark={mark} />
      </>
    ),
  },
];

export const Fix: React.FC = () => {
  const F = useClock().fix;
  const t = useT();
  if (t >= F.digit) {
    return (
      <Desk t={t}>
        <Claude cam={SQL_CAM} lines={corrected(p(t, F.roll, F.rolled, E.inOut), p(t, F.rolled - 0.16, F.rolled + 0.06))} input="" caret={false} running />
        <Caption t={t} at={F.cap} words={[["One"], ["digit.", true]]} />
      </Desk>
    );
  }
  const sent = t >= F.send;
  const fall = p(t, F.fall, F.fallen, E.in);
  const star = starAt("rest", 2, 3, [
    { at: 0, place: HOME },
    { at: 0, look: null },
  ]);
  return (
    <Desk t={t}>
      <Claude
        cam={move(t, F.fall + 0.05, F.fallen + 0.25, BACK, TALK)}
        dim={0.62 * (1 - p(t, F.fall, F.fallen, E.inOut))}
        end
        lines={lines(
          asked,
          wrote,
          { kind: "tool", text: "Run SQL", state: "fail" },
          t >= F.say && { kind: "say", text: "You declined it in LiteDB, so nothing ran. What should I change?", o: arrive(t, F.say) },
          sent && { kind: "user", text: FIX, o: arrive(t, F.send) },
        )}
        input={sent ? "" : typed(FIX, t, F.type, F.cps)}
        caret={!sent && ((t > F.type && t < typedEnd(FIX, F.type, F.cps)) || blink(t))}
        running={sent}
        press={pressAt(t, F.send)}
      />
      {fall < 1 ? (
        <Stage cam={move(t, F.fall, F.fallen, SAFE, FRONT)} cy={540 + fall * 1150}>
          <Shop star={star} />
        </Stage>
      ) : null}
    </Desk>
  );
};

// --- 7. The yes ------------------------------------------------------------------------------

const READY: Cam = { x: 640, y: 372, s: 1.7 };
const DONE: Cam = { x: 655, y: 240, s: 2.3 };

/** A price changing in place: the old one leaves upward as the new one comes up under it. */
const Flip: React.FC<{ from: string; to: string; k: number }> = ({ from, to, k }) => {
  if (k <= 0) return <>{from}</>;
  if (k >= 1) return <>{to}</>;
  return (
    <span style={{ position: "relative", display: "inline-block", color: "#a6f0c9" }}>
      <span style={{ position: "absolute", right: 0, top: 0, opacity: 1 - Math.min(1, k * 1.8), transform: `translateY(${(-9 * k).toFixed(2)}px)`, color: "#ededed" }}>{from}</span>
      <span style={{ display: "inline-block", opacity: Math.max(0, k * 1.8 - 0.8), transform: `translateY(${(9 * (1 - k)).toFixed(2)}px)` }}>{to}</span>
    </span>
  );
};

export const Yes: React.FC = () => {
  const Y = useClock().yes;
  const t = useT();
  const prices = priced(0.9);
  if (t >= Y.table) {
    const k = (i: number) => p(t, Y.flip + i * Y.flipStep, Y.flip + i * Y.flipStep + 0.3, E.inOut);
    return (
      <Desk t={t}>
        <Stage cam={DONE}>
          <Shop
            price={(i) => <Flip from={OLD_PRICES[i]} to={prices[i]} k={k(i)} />}
            tint={(i) => k(i) * (1 - 0.75 * p(t, Y.flip + 0.95 + i * 0.03, Y.flip + 1.6 + i * 0.03, E.inOut))}
            star={null}
            top={t >= Y.toast ? <Changed k={spr(t, Y.toast, 0.5, 0.8)} /> : null}
          />
        </Stage>
      </Desk>
    );
  }
  const f = starAt("yes", t + PRE, PRE + Y.table, [
    { at: 0, place: HOME },
    { at: 0, look: { x: 640, y: 300 } },
    { at: PRE + Y.jump, jump: ON_CARD },
    { at: PRE + Y.jump, look: { x: 560, y: 430 } },
    { at: PRE + Y.rows + 0.2, brace: true },
    { at: PRE + Y.rows + 0.6, part: 1 },
    { at: PRE + Y.click, look: null },
    { at: PRE + Y.smile, brace: false },
    { at: PRE + Y.smile + 0.16, mood: "happy" },
    { at: PRE + Y.smile + 0.2, gesture: "nod" },
  ]);
  const dlg = dialogAnim(t, Y.card);
  const cam = t < Y.rows ? READY : t < Y.answer ? ROWS : t < Y.smile ? ANSWER : FACE;
  const live = p(t, Y.live, Y.live + 0.15);
  const cur = t >= Y.glide ? glide(t, Y.glide, Y.land - Y.glide, { x: 985, y: 700 }, middle(CARD.approve)) : null;
  const on = !!cur && live > 0 && over(cur, CARD.approve);
  return (
    <Desk t={t}>
      {t < 0.6 ? <Claude cam={SQL_CAM} dim={0.6 * p(t, 0, 0.4, E.inOut)} lines={[...corrected(1, 1), run]} input="" caret={false} running /> : null}
      <Stage cam={cam} cy={540 + (1 - settle(t, Y.rise, 0.55)) * 1080}>
        <Shop star={f} scrim={dlg.o} cursor={cur ? { ...cur, hand: on } : null}>
          {dlg.o > 0 ? (
            <UpdateCard
              by="0.9"
              prices={prices}
              good
              mark={(i) => (i < 3 ? p(t, Y.mark + i * Y.step, Y.mark + i * Y.step + 0.2) : 0)}
              typed={typed("products", t, Y.type, Y.cps)}
              caret={t < Y.live || blink(t)}
              live={live}
              expires={expires(t - Y.card)}
              hot={on ? "approve" : undefined}
              press={{ approve: pressAt(t, Y.click) }}
              o={dlg.o}
              s={dlg.s}
              dy={dlg.dy}
            />
          ) : null}
        </Shop>
      </Stage>
    </Desk>
  );
};

// --- 8. The line --------------------------------------------------------------------------------


export const TheLine: React.FC = () => {
  const L = useClock().line;
  const t = useT();
  const f = starAt("line", t + PRE, PRE + L.len, [
    { at: 0, place: { x: 0, y: 0 } },
    { at: 0, specs: 0 },
    { at: 0, look: { x: -30, y: 190 } },
    { at: PRE + 0.1, look: { x: 90, y: 190 } },
    { at: PRE + L.l2, look: { x: -20, y: 210 } },
    { at: PRE + L.l2 + 0.35, look: { x: 80, y: 210 } },
    // it looks up at you over the top of its glasses
    { at: PRE + L.peer, specs: 3.2 },
    { at: PRE + L.peer, look: { x: 32, y: 22 } },
    { at: PRE + L.peer + 0.05, widen: 1.1 },
  ]);
  const said = "The rows didn't.";
  return (
    <Desk t={t} ink={1}>
      <Perched f={f} left={855} top={214} k={210 / 64} />
      <div style={{ position: "absolute", left: 0, right: 0, top: 500, ...headline, fontSize: 146, textAlign: "center", lineHeight: 1.04 }}>
        <div style={{ color: P.fg, height: "1.04em" }}>The SQL looked fine.</div>
        <div style={{ color: P.key, height: "1.04em" }}>
          {typed(said, t, L.l2, L.cps)}
          <Caret t={t} idleFrom={typedEnd(said, L.l2, L.cps)} />
        </div>
      </div>
    </Desk>
  );
};

// --- 9 and 10. Try it, and the logo -----------------------------------------------------------------

const FIRST = { k: 1.3, left: 128, top: 196 };
/** Close on the card to press. */
const PRESS: Cam = { x: 640, y: 254, s: 2.5 };
/** The logo: where its square sits alone, and the word it moves over for. */
const LOGO = { size: 190, x: 960, y: 500, gap: 40, word: 621 };
const PERCH = { left: 1330, k: 170 / 64, down: 200 };

/** The app icon's square as a clip path, centred at (x, y). */
const square = (x: number, y: number, w: number, h: number) =>
  `path("${squircle(w, h).replace(/(-?[\d.]+),(-?[\d.]+)/g, (_, a, b) => `${(Number(a) + x - w / 2).toFixed(1)},${(Number(b) + y - h / 2).toFixed(1)}`)}")`;

export const End: React.FC = () => {
  const N = useClock().end;
  const t = useT();
  // The rig keeps a hop's arc on screen by its own px, so its edge is set well down from 0.
  const origin = FIRST.top - PERCH.down * PERCH.k;
  const into = { x: (LOGO.x - 85 - PERCH.left) / PERCH.k, y: (LOGO.y - 85 - origin) / PERCH.k };
  const f = starAt("end", t, N.len, [
    { at: 0, look: { x: -200, y: PERCH.down + 60 } },
    { at: N.hands, climb: { x: 0, y: PERCH.down - PEEK } },
    { at: N.jump, jump: into, free: true },
    { at: N.jump, look: null },
    { at: N.happy, mood: "happy" },
  ]);
  const cur = t >= N.glide ? glide(t, N.glide, N.land - N.glide, { x: 960, y: 470 }, { x: OPEN.x + 121, y: OPEN.y + 22 }) : null;
  const screen = <FirstScreen hot={cur ? over(cur, TRY) : false} press={pressAt(t, N.click)} cursor={cur ? { ...cur, hand: over(cur, TRY) } : null} />;
  if (t >= N.close && t < N.wide) {
    return (
      <Desk t={t}>
        <Stage cam={PRESS}>{screen}</Stage>
      </Desk>
    );
  }
  const fall = p(t, N.fall, N.fall + 0.5, E.in);
  const rise = (1 - settle(t, N.rise, 0.6)) * 240;
  const k = lerp(PERCH.k, (LOGO.size * 0.72) / 64, p(t, N.jump + 0.12, N.landed, E.inOut));
  // the square gives a little as Star lands in it
  const hit = t > N.landed ? Math.exp(-(t - N.landed) * 9) * Math.sin((t - N.landed) * 24) * 0.09 : 0;
  const size = LOGO.size * Math.max(0, spr(t, N.square, 0.42, 0.62));
  const x = LOGO.x - ((LOGO.gap + LOGO.word) / 2) * p(t, N.word - 0.08, N.word + 0.5, E.inOut);
  // White on the desk and dark on the square, so it changes colour exactly where it crosses the square's edge.
  const body = (color: "white" | "graphite") => (
    <div
      style={{
        position: "absolute",
        left: PERCH.left + (f.x + 32) * PERCH.k - 32 * k + (x - LOGO.x),
        top: origin + (f.y + 32) * PERCH.k - 32 * k + hit * 60,
        width: 64,
        height: 64,
        transformOrigin: "0 0",
        transform: `scale(${k})`,
      }}
    >
      <StarBody f={f} color={color} />
    </div>
  );
  // Star's middle on screen, and the asterisk's where the app icon has it: one of its px in 256 down.
  const middle = { x: PERCH.left + (f.x + 32) * PERCH.k + (x - LOGO.x), y: origin + (f.y + 32) * PERCH.k + hit * 60, s: k };
  const mark = { x, y: LOGO.y + LOGO.size / 256, s: (0.55 * LOGO.size) / 256 };
  const foot = p(t, N.foot, N.foot + 0.35);
  return (
    <Desk t={t}>
      {t > N.hands && t < N.morph ? body("white") : null}
      {fall < 1 ? (
        <div
          style={{
            position: "absolute",
            left: FIRST.left,
            top: FIRST.top,
            width: 1280,
            height: 800,
            transformOrigin: "0 0",
            transform: `translateY(${(rise + fall * 1000).toFixed(1)}px) scale(${FIRST.k})`,
            opacity: p(t, N.rise, N.rise + 0.2),
            borderRadius: 12,
            boxShadow: "0 0 0 1px rgba(255,255,255,0.1), 0 40px 120px rgba(0,0,0,0.7)",
          }}
        >
          {screen}
        </div>
      ) : null}
      {t > N.hands && t < N.jump + 0.12 ? <Perched f={f} left={PERCH.left} top={origin} k={PERCH.k} hands /> : null}
      {size > 0 ? (
        <AbsoluteFill style={{ clipPath: square(x, LOGO.y, size * (1 + hit * 0.6), size * (1 - hit)) }}>
          <AbsoluteFill style={{ background: `linear-gradient(#ffffff ${LOGO.y - LOGO.size / 2}px, #e9e9ed ${LOGO.y + LOGO.size / 2}px)` }} />
          {t < N.morph ? body("graphite") : <StarToLogo f={f} k={spr(t, N.morph, 1.1, 0.8)} smile={1 - p(t, N.morph, N.morph + 0.2, E.inOut)} from={middle} to={mark} />}
        </AbsoluteFill>
      ) : null}
      <div style={{ position: "absolute", left: x + LOGO.size / 2 + LOGO.gap, top: LOGO.y, transform: "translateY(-50%)", ...headline, fontSize: 206, fontWeight: 600, color: P.fg, letterSpacing: "-0.05em" }}>{typed("LiteDB", t, N.word, N.cps)}</div>
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 690,
          textAlign: "center",
          fontFamily: mono,
          fontWeight: 500,
          fontSize: 25,
          letterSpacing: "-0.02em",
          color: P.fg,
          whiteSpace: "nowrap",
          opacity: foot,
          transform: `translateY(${((1 - foot) * 14).toFixed(1)}px)`,
        }}
      >
        FREE AND OPEN SOURCE · GITHUB.COM/CREATEDBYADHAM/LITEDB
      </div>
    </Desk>
  );
};
