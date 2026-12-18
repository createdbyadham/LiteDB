// Star for the second film, drawn by the app's own code (src/components/Mascot/art.ts)
// so its paws, glasses and eyes are the ones people will see. What it does comes
// from the film's rig (../film/rig.ts), simulated once and read frame by frame.
import React, { useId, useLayoutEffect, useRef } from "react";
import { useCurrentFrame } from "remotion";
import { AT_REST, makeStar, StarArt, StarState } from "@/components/Mascot/art";
import { sans, starBlink } from "../film/kit";
import { PEEK, speech, STAR_H, STAR_W, StarFrame } from "../film/rig";

/** The springs inside the art itself, set from the rig rather than stepped. */
type Limbs = { spin?: number; lag?: number; splay?: number };
/** Their places in `art.springs`. */
const SPIN = 0;
const LAG = 1;
const SPLAY = 7;

export const StarDrawing: React.FC<{ size?: number; state?: Partial<StarState> & Limbs; color?: "white" | "graphite"; style?: React.CSSProperties }> = ({ size = STAR_W, state = {}, color = "white", style }) => {
  const ref = useRef<SVGSVGElement>(null);
  const art = useRef<StarArt | null>(null);
  const id = `s${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  useLayoutEffect(() => {
    if (ref.current) art.current = makeStar(ref.current, id, { color, eyes: "cutout", mouth: false }, () => undefined);
  }, [id, color]);
  useLayoutEffect(() => {
    const a = art.current;
    if (!a) return;
    const { spin = 0, lag = 0, splay = 0, ...st } = state;
    a.springs[SPIN].snap(spin);
    a.springs[LAG].snap(lag);
    a.springs[SPLAY].snap(splay);
    a.render({ ...AT_REST, ...st });
  });
  return <svg ref={ref} width={size} height={size} viewBox="0 0 64 64" style={{ display: "block", overflow: "visible", ...style }} />;
};

/** The rig's frame as the art wants it. It does not blink while its eyes are covered or smiling. */
export const drawn = (f: StarFrame, rt: number): Partial<StarState> & Limbs => ({
  ex: f.ex,
  ey: f.ey,
  joy: f.joy,
  cover: f.cover,
  part: f.part,
  specs: f.specs,
  widen: f.widen,
  open: f.joy > 0.5 || f.cover > 0.2 ? 1 : 1 - starBlink(rt),
  spin: f.spin,
  lag: f.lag,
  splay: f.splay,
});

/** Body, tilted and squashed about its feet, in its own 64 px box. */
export const StarBody: React.FC<{ f: StarFrame; color?: "white" | "graphite" }> = ({ f, color }) => {
  const rt = useCurrentFrame() / 60;
  return (
    <div style={{ transform: `rotate(${f.angle.toFixed(2)}deg) scale(${f.sx.toFixed(4)}, ${f.sy.toFixed(4)})`, transformOrigin: "50% 100%" }}>
      <StarDrawing state={drawn(f, rt)} color={color} />
    </div>
  );
};

/** Fingertips on the edge, in front of it. They let go to hop, and to cover its eyes. */
export const StarHands: React.FC<{ f: StarFrame }> = ({ f }) =>
  f.grip <= 0.01 ? null : (
    <div style={{ position: "absolute", left: f.handsX, top: f.handsY, width: STAR_W, height: STAR_H, opacity: Math.min(1, f.grip * 1.6) }}>
      {[12.1, 51.9].map((x) => (
        <div
          key={x}
          style={{ position: "absolute", left: x - 4.5, top: PEEK - 4, width: 9, height: 6, boxSizing: "border-box", borderRadius: 3, background: "#ededed", border: "0.5px solid rgba(16,16,18,0.3)", boxShadow: "0 1px 1.5px rgba(0,0,0,0.45)", transform: `translateY(${((1 - f.grip) * 3).toFixed(2)}px)` }}
        />
      ))}
    </div>
  );

export type Said = { say: ReturnType<typeof speech>; right?: boolean };

/** Star in the app's window: clipped at the edge it peeks over, with its speech bubble (Star.tsx). */
export const StarOnEdge: React.FC<{ f: StarFrame; said?: Said }> = ({ f, said }) => {
  const say = said?.say;
  const right = said?.right;
  return (
    <div style={{ position: "absolute", left: f.x, top: f.y, width: STAR_W, height: STAR_H, clipPath: `inset(-200px -320px ${f.hidden.toFixed(2)}px -320px)` }}>
      {say ? (
        <div
          style={{
              position: "absolute",
              bottom: STAR_H + 10,
              left: right ? undefined : STAR_W / 2,
              right: right ? 0 : undefined,
              transform: `${right ? "" : "translateX(-50%) "}translateY(${say.dy}px) scale(${say.s})`,
              transformOrigin: right ? "100% 100%" : "50% 100%",
              opacity: say.o,
              // two even lines, hugged by the bubble, as the app balances them
              whiteSpace: "pre",
              background: "#18181b",
              border: "1px solid #28282a",
              borderRadius: 12,
              padding: "6px 12px",
              fontFamily: sans,
              fontSize: 12,
              lineHeight: 1.625,
              color: "#ededed",
              boxShadow: "0 10px 30px rgba(0,0,0,0.4)",
          }}
        >
          {say.text}
        </div>
      ) : null}
      <StarBody f={f} />
    </div>
  );
};
