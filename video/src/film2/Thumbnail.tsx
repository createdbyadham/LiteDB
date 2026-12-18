// The second film's thumbnail: the moment the rows give it away. You asked for
// 10% off and the card says 129 becomes 12.9. Everything is drawn big enough to
// read in a phone's list of videos, where this is about 170 px wide, so the card
// shows its price column alone. The play button lands in the middle and the
// video's length in the bottom right corner, so neither has anything to cover.
import React from "react";
import { AbsoluteFill } from "remotion";
import { headline, P } from "../film/kit";
import { CODE_FONT } from "../film/desktop";
import { PEEK } from "../film/rig";
import { AppIcon } from "../launch/art";
import { Desk } from "./desk";
import { OLD_PRICES, priced } from "./shop";
import { StarDrawing } from "./star";

const CARD = { x: 984, y: 318, w: 836, head: 104, row: 190 };
const STAR = 6.1;
const SIZE = 124;
/** The app's own colours for the card (./shop.tsx). */
const S = { card: "#18181b", raised: "#232325", line: "#343437", muted: "#a0a0a6" };

const Row: React.FC<{ was: string; now: string }> = ({ was, now }) => (
  <div
    style={{
      display: "flex",
      alignItems: "center",
      height: CARD.row,
      boxSizing: "border-box",
      borderTop: `3px solid ${S.line}`,
      paddingLeft: 60,
      fontFamily: CODE_FONT,
      fontSize: SIZE,
      letterSpacing: "-0.04em",
      color: S.muted,
      whiteSpace: "pre",
    }}
  >
    <span style={{ width: 226, flex: "none", textAlign: "right", textDecoration: "line-through", textDecorationThickness: 9 }}>{was}</span>
    <svg width={76} height={60} viewBox="0 0 76 60" fill="none" stroke={S.muted} strokeWidth={9} strokeLinecap="round" strokeLinejoin="round" style={{ flex: "none", margin: "0 38px 0 42px" }}>
      <path d="M6 30h62M46 8l22 22-22 22" />
    </svg>
    <span style={{ color: "#ffe3e4", fontWeight: 600, background: "#a5343a", borderRadius: 22, padding: "0 22px", lineHeight: "142px" }}>{now}</span>
  </div>
);

export const ReviewThumbnail: React.FC = () => {
  const now = priced(0.1);
  return (
    <Desk t={1} ink={1}>
      {/* a little light behind the card, so its edge and Star's read when small */}
      <AbsoluteFill style={{ background: "radial-gradient(760px 620px at 1402px 420px, rgba(255,255,255,0.075), rgba(255,255,255,0))" }} />
      <div style={{ position: "absolute", left: CARD.x + CARD.w / 2 - 32 * STAR, top: CARD.y - PEEK * STAR, width: 64 * STAR, height: PEEK * STAR, overflow: "hidden" }}>
        <StarDrawing size={64 * STAR} state={{ cover: 1, part: 1, widen: 1.24, ex: 0, ey: 1.4 }} />
      </div>
      <div style={{ position: "absolute", left: CARD.x, top: CARD.y, width: CARD.w, height: 900, boxSizing: "border-box", background: S.card, border: "3px solid #3a3a3e", borderRadius: 44, overflow: "hidden", boxShadow: "0 40px 120px rgba(0,0,0,0.6)" }}>
        <div style={{ height: CARD.head, background: S.raised, display: "flex", alignItems: "center", paddingLeft: 78, fontFamily: CODE_FONT, fontSize: 54, fontWeight: 500, color: S.muted }}>price</div>
        {[0, 1, 2, 3].map((i) => (
          <Row key={i} was={OLD_PRICES[i]} now={now[i]} />
        ))}
      </div>
      <div style={{ position: "absolute", left: 96, top: 206, ...headline, fontSize: 290, fontWeight: 600, color: P.fg, lineHeight: 0.94 }}>{"10%\noff?"}</div>
      <div style={{ position: "absolute", left: 108, top: 800, display: "flex", alignItems: "center", gap: 22 }}>
        <AppIcon size={90} />
        <div style={{ ...headline, fontSize: 86, fontWeight: 600, color: P.fg }}>LiteDB</div>
      </div>
    </Desk>
  );
};
