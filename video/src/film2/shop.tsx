// The window of the release after LiteDB 2.11.0, dark, with the sample shop open: every position, size
// and colour read from the running app at 1280x800. Text sits in boxes as high as
// its own glyphs, so `y` is the measured top of the text.
import React from "react";
import { Img, staticFile } from "remotion";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  Download,
  FilePlus2,
  Filter,
  FolderOpen,
  GitBranch,
  HardDrive,
  KeyRound,
  Minus,
  Moon,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  Table2,
  TableOfContents,
  Terminal,
  Upload,
  X,
} from "lucide-react";
import { sans } from "../film/kit";
import { CURSOR_H, CursorState, MacCursor } from "../film/cursor";
import { CODE_FONT } from "../film/desktop";
import { StarFrame } from "../film/rig";
import { Said, StarHands, StarOnEdge } from "./star";

export const APP_W = 1280;
export const APP_H = 800;

const S = {
  bg: "#141415",
  side: "#0f0f10",
  card: "#18181b",
  raised: "#232325",
  line: "#28282a",
  row: "rgba(40,40,42,0.6)",
  input: "#2d2d2f",
  fg: "#ededed",
  muted: "#a0a0a6",
  soft: "rgba(160,160,166,0.7)",
  key: "#f6ae31",
  red: "#e5484d",
  green: "#4bc389",
};

/** Height of a line of text's own glyphs: Inter, and the mono. */
const GLYPH: Record<number, number> = { 11: 14, 12: 15, 14: 17, 15: 19, 16: 20, 18: 21 };
const MONO_GLYPH: Record<number, number> = { 11: 13, 12: 14 };

const T: React.FC<{ x?: number; r?: number; y: number; s?: number; w?: number; c?: string; mono?: boolean; children: React.ReactNode; style?: React.CSSProperties }> = ({ x, r, y, s = 14, w = 400, c = S.fg, mono, children, style }) => (
  <div style={{ position: "absolute", left: x, right: r === undefined ? undefined : APP_W - r, top: y, fontFamily: mono ? CODE_FONT : sans, fontSize: s, fontWeight: w, lineHeight: `${(mono ? MONO_GLYPH : GLYPH)[s]}px`, color: c, whiteSpace: "pre", ...style }}>
    {children}
  </div>
);
const B: React.FC<{ x: number; y: number; w: number; h: number; bg?: string; bd?: string; r?: number; style?: React.CSSProperties; children?: React.ReactNode }> = ({ x, y, w, h, bg, bd, r = 0, style, children }) => (
  <div style={{ position: "absolute", left: x, top: y, width: w, height: h, boxSizing: "border-box", background: bg, border: bd ? `1px solid ${bd}` : undefined, borderRadius: r, ...style }}>{children}</div>
);
const Ico: React.FC<{ i: React.ElementType; x: number; y: number; s?: number; c?: string; sw?: number }> = ({ i: Icon, x, y, s = 16, c = S.fg, sw = 2 }) => <Icon size={s} strokeWidth={sw} color={c} style={{ position: "absolute", left: x, top: y }} />;
/** Claude Code's mark, as src/components/AgentIcon.tsx draws it. */
const ClaudeCode: React.FC<{ x: number; y: number; s: number }> = ({ x, y, s }) => (
  <svg width={s} height={s} viewBox="0 0 24 24" style={{ position: "absolute", left: x, top: y }}>
    <path d="M21 10.5h3v3h-3v3h-1.5v3H18v-3h-1.5v3H15v-3H9v3H7.5v-3H6v3H4.5v-3H3v-3H0v-3h3v-6h18Zm-15 0h1.5v-3H6Zm10.5 0H18v-3h-1.5z" fill="#D97757" />
  </svg>
);

const TitleBar: React.FC<{ tab?: boolean }> = ({ tab }) => (
  <>
    <B x={0} y={0} w={1280} h={36} bg={S.side} style={{ borderBottom: `1px solid ${S.line}` }} />
    {tab ? (
      <>
        <B x={6} y={7} w={129.5} h={28} bg={S.bg} style={{ borderRadius: "8px 8px 0 0" }} />
        <Ico i={HardDrive} x={16} y={15} s={12} />
        <T x={34} y={13} s={12}>
          Sample shop
        </T>
      </>
    ) : null}
    <div style={{ opacity: 0.7 }}>
      <Ico i={Plus} x={tab ? 143.5 : 14} y={9.5} />
      <B x={948.6} y={5.5} w={115.4} h={24} bd={S.line} r={8} />
      <Ico i={Search} x={957.6} y={11.5} s={12} />
      <T x={977.6} y={10.3} s={11}>
        Search
      </T>
      <T x={1022.1} y={10.3} s={11} style={{ opacity: 0.7 }}>
        Ctrl+P
      </T>
    </div>
    <div style={{ opacity: 0.7 }}>
      <Ico i={Moon} x={1078} y={9.5} />
      <Ico i={Settings2} x={1118} y={9.5} />
      <Ico i={Minus} x={1162} y={9.5} />
      <Ico i={Copy} x={1206} y={9.5} />
      <Ico i={X} x={1250} y={9.5} />
    </div>
  </>
);

const Sidebar: React.FC = () => (
  <>
    <B x={0} y={36} w={240} h={764} bg={S.side} style={{ borderRight: `1px solid ${S.line}` }} />
    <B x={0} y={36} w={239} h={48} style={{ borderBottom: `1px solid ${S.line}` }} />
    <Img src={staticFile("titlebaricon2.png")} style={{ position: "absolute", left: 16, top: 48, width: 24, height: 24, borderRadius: 6 }} />
    <T x={48} y={49.3} s={15} w={500}>
      LiteDB
    </T>
    <Ico i={ArrowLeft} x={20} y={102} c={S.muted} />
    <T x={46} y={101} w={500} c={S.muted}>
      Back
    </T>
    <B x={8} y={130} w={223} h={1} bg={S.line} />
    <B x={8} y={133} w={223} h={36} bg={S.raised} r={8} />
    <Ico i={Table2} x={20} y={143} />
    <T x={46} y={142} w={500}>
      Table Editor
    </T>
    <Ico i={GitBranch} x={20} y={181} c={S.muted} />
    <T x={46} y={180} w={500} c={S.muted}>
      Schema Visualizer
    </T>
    <Ico i={Terminal} x={20} y={219} c={S.muted} />
    <T x={46} y={218} w={500} c={S.muted}>
      SQL Editor
    </T>
    <B x={0} y={253} w={239} h={1} bg={S.line} />
    <T x={20} y={272} s={12} w={500} c={S.muted}>
      Collapse
    </T>
    <Ico i={ChevronLeft} x={203} y={272} c={S.muted} />
  </>
);

const Header: React.FC = () => (
  <>
    <B x={240} y={36} w={1040} h={48} style={{ borderBottom: `1px solid ${S.line}` }} />
    <T x={256} y={50.5} w={600}>
      Table editor
    </T>
    <T x={348} y={51.5} s={12} c={S.soft}>
      Double-click a cell to edit · Enter saves · Esc cancels
    </T>
    <Ico i={RefreshCw} x={1020.4} y={51.5} />
    <B x={1056.4} y={43.5} w={99.8} h={32} bd={S.input} r={8} />
    <Ico i={Upload} x={1069.4} y={51.5} />
    <T x={1099.4} y={50.5} w={500}>
      Import
    </T>
    <B x={1164.2} y={43.5} w={99.8} h={32} bd={S.input} r={8} />
    <Ico i={Download} x={1177.2} y={51.5} />
    <T x={1207.2} y={50.5} w={500}>
      Export
    </T>
  </>
);

const Tables: React.FC = () => (
  <>
    <B x={240} y={84} w={240} h={692} style={{ borderRight: `1px solid ${S.line}` }} />
    <T x={252} y={102} s={12} w={500} c={S.muted}>
      Tables
    </T>
    <Ico i={ChevronLeft} x={445} y={102} c={S.muted} />
    <B x={240} y={136} w={239} h={1} bg={S.line} />
    <Ico i={Table2} x={252} y={150} s={14} c={S.muted} />
    <T x={272} y={149} s={12} c={S.muted}>
      3 tables
    </T>
    <B x={240} y={177} w={239} h={1} bg={S.line} />
    <B x={252} y={190} w={215} h={32} bd={S.input} r={8} />
    <Ico i={Plus} x={315.7} y={198} />
    <T x={345.7} y={198} s={12} w={500}>
      New table
    </T>
    <B x={252} y={234} w={215} h={36} bd={S.input} r={8} />
    <Ico i={Search} x={262} y={244} c={S.muted} sw={1.5} />
    <T x={285} y={244} c={S.muted}>
      Search tables
    </T>
    <B x={240} y={282} w={239} h={1} bg={S.line} />
    <B x={248} y={363} w={223} h={36} bg={S.raised} r={8} />
    {["customers", "orders", "products"].map((t, i) => (
      <React.Fragment key={t}>
        <Ico i={TableOfContents} x={260} y={301 + i * 36} c={S.muted} />
        <T x={286} y={300 + i * 36}>{t}</T>
      </React.Fragment>
    ))}
    <Ico i={ChevronRight} x={443} y={373} c={S.muted} />
  </>
);

export const PRODUCTS: [string, number][] = [
  ["Notebook", 12],
  ["Desk lamp", 45],
  ["Headphones", 129],
  ["Backpack", 79],
  ["Water bottle", 18],
  ["Keyboard", 95],
  ["Coffee beans", 16],
  ["Monitor stand", 59],
];
/** A price as the app prints it after ROUND(price * by, 2). */
export const priced = (by: number) => PRODUCTS.map(([, p]) => String(Math.round(p * by * 100) / 100));
export const OLD_PRICES = priced(1);

const Box: React.FC<{ y: number }> = ({ y }) => <B x={491.5} y={y} w={16} h={16} bd={S.fg} r={4} />;

/** Where each row of the products table sits. */
export const ROW = (i: number) => ({ y: 169 + i * 32, h: 32 });

const Grid: React.FC<{ price: (i: number) => React.ReactNode; tint?: (i: number) => number }> = ({ price, tint }) => (
  <>
    <B x={480} y={84} w={800} h={49} style={{ borderBottom: `1px solid ${S.line}` }} />
    <Ico i={Database} x={496} y={100} c={S.muted} sw={1.5} />
    <T x={520} y={99} w={500}>
      products
    </T>
    <T x={587.6} y={101} s={12} mono c={S.muted}>
      8 rows
    </T>
    <B x={637.8} y={94} w={123.8} h={28} bg={S.raised} r={8} />
    <B x={639.8} y={96} w={46.4} h={24} bg={S.bg} r={6} />
    <T x={649.8} y={100} s={12} w={500}>
      Data
    </T>
    <T x={696.2} y={100} s={12} w={500} c={S.muted}>
      Structure
    </T>
    <B x={779.5} y={92} w={224} h={32} bd={S.input} r={8} />
    <Ico i={Search} x={789.5} y={100} c={S.muted} />
    <T x={812.5} y={100} c={S.muted}>
      Search rows
    </T>
    <B x={1011.5} y={92} w={85} h={32} bd={S.input} r={8} />
    <Ico i={Filter} x={1024.5} y={100} />
    <T x={1054.5} y={100} s={12} w={500}>
      Filter
    </T>
    <B x={1104.5} y={92} w={42} h={32} bd={S.input} r={8} />
    <Ico i={Upload} x={1117.5} y={100} />
    <B x={1154.5} y={92} w={109.5} h={32} bg={S.fg} r={8} />
    <Ico i={Plus} x={1166.5} y={100} c={S.bg} />
    <T x={1194.5} y={100} s={12} w={500} c={S.bg}>
      Insert row
    </T>

    <B x={480} y={133} w={800} h={36} style={{ borderBottom: `1px solid ${S.line}` }} />
    <Box y={142.5} />
    <T x={528} y={142.5} s={12} w={500} c={S.muted}>
      id
    </T>
    <Ico i={KeyRound} x={544} y={144.5} s={12} c={S.key} />
    <T x={593} y={142.5} s={12} w={500} c={S.muted}>
      name
    </T>
    <T x={717} y={142.5} s={12} w={500} c={S.muted}>
      price
    </T>
    {PRODUCTS.map(([name], i) => {
      const { y } = ROW(i);
      const on = tint?.(i) ?? 0;
      return (
        <React.Fragment key={name}>
          {on > 0 ? <B x={710} y={y} w={85} h={31} bg={`rgba(76,195,138,${(0.22 * on).toFixed(3)})`} /> : null}
          <B x={480} y={y + 31} w={800} h={1} bg={S.row} />
          <Box y={y + 7.5} />
          <T r={576} y={y + 7.5} s={12}>
            {i + 1}
          </T>
          <T x={593} y={y + 7.5} s={12}>
            {name}
          </T>
          <T r={787} y={y + 7.5} s={12} style={{ fontVariantNumeric: "tabular-nums" }}>
            {price(i)}
          </T>
        </React.Fragment>
      );
    })}
    {[519, 584, 708, 795].map((x) => (
      <B key={x} x={x} y={133} w={1} h={292} bg={S.row} />
    ))}

    <B x={480} y={735} w={800} h={1} bg={S.line} />
    <T x={496} y={748} s={12} c={S.muted}>
      1–8 of 8
    </T>
    <B x={994.2} y={742} w={124.2} h={28} bd={S.input} r={8} />
    <T x={1007.2} y={748} s={12}>
      100 per page
    </T>
    <Ico i={ChevronDown} x={1089.4} y={748} c={S.muted} />
    <T x={1126.4} y={748} s={12} c={S.muted}>
      Page 1 of 1
    </T>
    <div style={{ opacity: 0.5 }}>
      <B x={1200} y={742} w={28} h={28} bd={S.input} r={8} />
      <Ico i={ChevronLeft} x={1206} y={748} />
      <B x={1236} y={742} w={28} h={28} bd={S.input} r={8} />
      <Ico i={ChevronRight} x={1242} y={748} />
    </div>
  </>
);

const StatusBar: React.FC = () => (
  <>
    <B x={240} y={776} w={1040} h={24} bg={S.card} style={{ borderTop: `1px solid ${S.line}` }} />
    <B x={252} y={784.5} w={8} h={8} r={4} bg={S.green} />
    <T x={266} y={780.5} s={12} c={S.muted}>
      Connected
    </T>
    <B x={340.2} y={782.5} w={1} h={12} bg={S.line} />
    <Ico i={HardDrive} x={353.2} y={782.5} s={12} c={S.muted} />
    <T x={371.2} y={780.5} s={12} c={S.muted}>
      Sample shop
    </T>
    <T x={450.7} y={780.5} s={12} c={S.soft}>
      SQLite 3.53.4
    </T>
    <B x={539.4} y={782.5} w={1} h={12} bg={S.line} />
    <T x={552.4} y={780.5} s={12} c={S.muted}>
      3 tables
    </T>
    <Ico i={ShieldCheck} x={1139.9} y={782.5} s={12} c={S.muted} />
    <T x={1157.9} y={780.5} s={12} c={S.muted}>
      Guarded
    </T>
    <Ico i={Plug} x={1222.7} y={782.5} s={12} c={S.muted} />
    <T x={1240.7} y={780.5} s={12} c={S.muted}>
      MCP
    </T>
  </>
);

const Frame: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div style={{ position: "relative", width: APP_W, height: APP_H, background: S.bg, color: S.fg, fontFamily: sans, overflow: "hidden", borderRadius: 12, fontFeatureSettings: '"ss01", "ss02", "cv01", "cv02", "cv03"' }}>{children}</div>
);

/** The sample shop on its products table. Star at home sits under a card's dim layer, on a card above it. */
export const Shop: React.FC<{
  price?: (i: number) => React.ReactNode;
  tint?: (i: number) => number;
  star?: StarFrame | null;
  said?: Said;
  scrim?: number;
  cursor?: CursorState | null;
  /** The card. */
  children?: React.ReactNode;
  /** Above everything: the message. */
  top?: React.ReactNode;
}> = ({ price = (i) => OLD_PRICES[i], tint, star, said, scrim = 0, cursor, children, top }) => {
  const home = star?.home ?? true;
  return (
    <Frame>
      <TitleBar tab />
      <Sidebar />
      <Header />
      <Tables />
      <Grid price={price} tint={tint} />
      <StatusBar />
      {star && home ? (
        <>
          <StarOnEdge f={star} said={said} />
          <StarHands f={star} />
        </>
      ) : null}
      {scrim > 0 ? <B x={0} y={0} w={APP_W} h={APP_H} bg={`rgba(0,0,0,${(0.8 * scrim).toFixed(3)})`} /> : null}
      {star && !home ? <StarOnEdge f={star} said={said} /> : null}
      {children}
      {star && !home ? <StarHands f={star} /> : null}
      {top}
      {cursor ? <MacCursor c={cursor} h={CURSOR_H.app} /> : null}
    </Frame>
  );
};

// --- the approval card ---------------------------------------------------------

/** Where the card and its parts are, app px. */
export const CARD = {
  x: 320,
  y: 133,
  w: 640,
  h: 534,
  decline: { x: 754.3, y: 602, w: 84.1, h: 40 },
  approve: { x: 846.4, y: 602, w: 88.6, h: 40 },
};
/** A changed row's new value: its place and width, for the red marks. */
const CH = 6.45;

/** AgentApprovalDialog.tsx for an UPDATE with no WHERE, at the size and place the app draws it. */
export const UpdateCard: React.FC<{
  by: "0.1" | "0.9";
  prices: string[];
  /** Red over a new value, 0..1; green when the numbers are `good`. */
  mark?: (i: number) => number;
  good?: boolean;
  /** What has been typed to approve it. */
  typed?: string;
  caret?: boolean;
  /** Approve is live, 0..1. */
  live?: number;
  hot?: "decline" | "approve";
  press?: { decline?: number; approve?: number };
  expires: string;
  o?: number;
  s?: number;
  /** Down, as a share of its height. */
  dy?: number;
}> = ({ by, prices, mark = () => 0, good, typed = "", caret, live = 0, hot, press = {}, expires, o = 1, s = 1, dy = 0 }) => (
  <div style={{ position: "absolute", left: 0, top: 0, width: APP_W, height: APP_H, transformOrigin: `${CARD.x + CARD.w / 2}px ${CARD.y + CARD.h / 2}px`, transform: `translateY(${(dy * CARD.h).toFixed(2)}px) scale(${s})`, opacity: o }}>
    <B x={CARD.x} y={CARD.y} w={CARD.w} h={CARD.h} bg={S.card} bd={S.line} r={16} style={{ boxShadow: "0 10px 15px -3px rgba(0,0,0,0.35), 0 16px 48px rgba(0,0,0,0.45)" }} />
    <Ico i={X} x={927} y={150} c={S.muted} />
    <ClaudeCode x={345} y={158} s={16} />
    <T x={369} y={156} s={16} w={500}>
      Claude Code wants to change Sample shop
    </T>
    <T x={345} y={181} c={S.muted}>
      Generated SQL contains a destructive statement: UPDATE with no WHERE clause,
    </T>
    <T x={345} y={201} c={S.muted}>
      rewrites every row in products. Nothing runs until you approve it here.
    </T>
    <B x={345} y={236} w={586} h={32} bg={S.raised} r={8} />
    <T x={357} y={245} s={12} mono>{`UPDATE products SET price = ROUND(price * ${by}, 2)`}</T>
    <T x={345} y={277} w={500} c={S.red}>
      Affects 8 of 8 rows in products, every row in the table
    </T>
    <T x={345} y={304} s={12} c={S.muted}>
      Rows it changes
    </T>
    <div style={{ position: "absolute", left: 345, top: 324, width: 586, height: 192, boxSizing: "border-box", border: `1px solid ${S.line}`, borderRadius: 8, overflow: "hidden" }}>
      <div style={{ position: "absolute", left: -346, top: -325, width: APP_W, height: APP_H }}>
        <B x={346} y={325} w={584} h={25} bg={S.raised} />
        <T x={354} y={330} s={11} w={500} mono c={S.muted}>
          id
        </T>
        <T x={515.5} y={330} s={11} w={500} mono c={S.muted}>
          price
        </T>
        {PRODUCTS.map(([name, was], i) => {
          const y = 350 + i * 25.5;
          const w = String(was).length * CH;
          const x = 515.5 + w + 4 + CH + 4;
          const m = mark(i);
          return (
            <React.Fragment key={name}>
              <B x={346} y={y} w={584} h={1} bg={S.line} />
              <T x={354} y={y + 5.5} s={11} mono>
                {i + 1}
              </T>
              <T x={515.5} y={y + 5.5} s={11} mono c={S.muted} style={{ textDecoration: "line-through" }}>
                {was}
              </T>
              <T x={515.5 + w + 4} y={y + 5.5} s={11} mono c={S.muted}>
                →
              </T>
              {m > 0 ? <B x={x - 2.5} y={y + 3.5} w={(prices[i].length * CH + 5) * Math.min(1, 0.3 + 0.7 * m)} h={17.5} r={3} bg={good ? `rgba(76,195,138,${(0.3 * m).toFixed(3)})` : `rgba(229,72,77,${(0.5 * m).toFixed(3)})`} /> : null}
              <T x={x} y={y + 5.5} s={11} w={500} mono c={m > 0.4 ? (good ? "#a6f0c9" : "#ffd9da") : S.fg}>
                {prices[i]}
              </T>
            </React.Fragment>
          );
        })}
      </div>
    </div>
    <T x={345} y={532} s={12} c={S.muted}>
      This destroys data with nothing limiting it. Type
    </T>
    <T x={615.2} y={533} s={12} w={500} mono>
      products
    </T>
    <T x={675} y={532} s={12} c={S.muted}>
      to approve.
    </T>
    <B x={345} y={554} w={590} h={32} bg={S.bg} bd={S.input} r={8} style={{ boxShadow: "0 0 0 2px rgba(237,237,237,0.34)" }} />
    <T x={358} y={561.5}>
      {typed}
      {caret ? <span style={{ display: "inline-block", width: 1, height: 16, marginLeft: typed ? 1 : 0, background: S.fg, verticalAlign: -3 }} /> : null}
    </T>
    <T x={345} y={614} s={12} c={S.muted}>
      Claude Code is waiting · expires in {expires}
    </T>
    <B {...CARD.decline} bg={hot === "decline" ? S.raised : S.bg} bd={S.input} r={8} style={{ transform: `scale(${1 - 0.05 * (press.decline ?? 0)})` }}>
      <span style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", fontSize: 14, fontWeight: 500 }}>Decline</span>
    </B>
    <B {...CARD.approve} bg={hot === "approve" ? "#d04146" : S.red} r={8} style={{ opacity: 0.5 + 0.5 * live, transform: `scale(${1 - 0.05 * (press.approve ?? 0)})` }}>
      <span style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", fontSize: 14, fontWeight: 500, color: "#fafafa" }}>Approve</span>
    </B>
  </div>
);

/** The message after a change, top centre, with Undo on it. */
export const Changed: React.FC<{ k: number }> = ({ k }) => (
  <div style={{ opacity: Math.min(1, k * 1.6), transform: `translateY(${((1 - k) * -28).toFixed(2)}px)` }}>
    <B x={451.4} y={40} w={377.2} h={66.5} bg={S.card} bd={S.line} r={12} style={{ boxShadow: "0 16px 40px rgba(0,0,0,0.5)" }} />
    <Ico i={Check} x={468.4} y={55} c={S.green} sw={1.5} />
    <T x={494.4} y={54} w={500}>
      Claude Code changed the database
    </T>
    <T x={494.4} y={75.3} c={S.muted}>
      8 rows changed.
    </T>
    <B x={749.7} y={53} w={61.9} h={32} bd={S.line} r={8} />
    <T x={762.7} y={60} w={500}>
      Undo
    </T>
  </div>
);

// --- the first screen ------------------------------------------------------------

/** The row the film sends people to. */
export const TRY = { x: 280, y: 156, w: 720, h: 162 };
/** The button inside it. */
export const OPEN = { x: 305, y: 261, w: 141.08, h: 32 };

const Choice: React.FC<{ x: number; y: number; w: number; icon: React.ElementType; title: string; sub: string }> = ({ x, y, w, icon, title, sub }) => (
  <>
    <B x={x} y={y} w={w} h={70} bd={S.line} r={12} />
    <B x={x + 17} y={y + 19} w={32} h={32} bg={S.raised} r={10} />
    <Ico i={icon} x={x + 25} y={y + 27} />
    <T x={x + 61} y={y + 18} w={500}>
      {title}
    </T>
    <T x={x + 61} y={y + 37} s={12} c={S.muted}>
      {sub}
    </T>
  </>
);

export const FirstScreen: React.FC<{ hot?: boolean; press?: number; cursor?: CursorState | null }> = ({ hot, press = 0, cursor }) => (
  <Frame>
    <TitleBar />
    <Img src={staticFile("titlebaricon2.png")} style={{ position: "absolute", left: 280, top: 82, width: 36, height: 36, borderRadius: 10 }} />
    <T x={328} y={79} s={18} w={600}>
      Welcome to LiteDB
    </T>
    <T x={328} y={105} c={S.muted}>
      Let AI agents work on your databases. No change runs until you approve it.
    </T>
    <B {...TRY} bg={hot ? "rgba(35,35,37,0.7)" : S.card} bd={S.line} r={12} style={{ overflow: "hidden" }}>
      <div style={{ position: "absolute", left: -TRY.x - 1, top: -TRY.y - 1, width: APP_W, height: APP_H }}>
        <T x={305} y={183} s={16} w={500}>
          Try it on a sample shop database
        </T>
        <T x={305} y={209} s={12} c={S.muted}>
          Point Claude Code, Cursor or any MCP agent at it, approve the
        </T>
        <T x={305} y={225} s={12} c={S.muted}>
          exact rows it changes, then undo them.
        </T>
        <div style={{ position: "absolute", left: 0, top: 0, width: APP_W, height: APP_H, transformOrigin: `${OPEN.x + OPEN.w / 2}px ${OPEN.y + OPEN.h / 2}px`, transform: `scale(${1 - 0.03 * press})` }}>
          <B {...OPEN} bg={hot ? "rgba(237,237,237,0.9)" : S.fg} r={8} />
          <T x={317} y={269} s={12} w={500} c={S.bg}>
            Open the sample
          </T>
          <Ico i={ArrowRight} x={420.08} y={270} s={14} c={S.bg} />
        </div>
        <T x={458.08} y={269} s={12} c={S.muted}>
          About a minute
        </T>
        {/* The top of the approval the sample leads to, cropped by the card. */}
        <B x={703} y={173} w={296} h={190} bg={S.bg} style={{ borderLeft: `1px solid ${S.line}`, borderTop: `1px solid ${S.line}`, borderTopLeftRadius: 10 }} />
        <ClaudeCode x={716} y={187} s={14} />
        <T x={736} y={186} s={12} w={500}>
          Claude Code wants to change Sample shop
        </T>
        <T x={716} y={206} s={12} c={S.muted}>
          Affects 13 of 40 rows in customers
        </T>
        <B x={716} y={230} w={283} h={140} style={{ borderLeft: `1px solid ${S.line}`, borderTop: `1px solid ${S.line}`, borderTopLeftRadius: 8, overflow: "hidden" }}>
          <B x={0} y={0} w={282} h={24} bg={S.raised} />
        </B>
        <T x={725} y={236} s={11} w={500} mono c={S.muted}>
          id
        </T>
        <T x={789} y={236} s={11} w={500} mono c={S.muted}>
          country
        </T>
        {["1", "3", "6"].map((id, i) => (
          <React.Fragment key={id}>
            <B x={717} y={255 + i * 25} w={282} h={1} bg={S.line} />
            <T x={725} y={261 + i * 25} s={11} mono>
              {id}
            </T>
            <T x={789} y={261 + i * 25} s={11} mono c={S.muted} style={{ textDecoration: "line-through" }}>
              FR
            </T>
            <T x={805.89} y={261 + i * 25} s={11} mono c={S.muted}>
              →
            </T>
            <T x={816.34} y={261 + i * 25} s={11} w={500} mono>
              DE
            </T>
          </React.Fragment>
        ))}
      </div>
    </B>
    <Choice x={280} y={330} w={354} icon={FolderOpen} title="Open file" sub="SQLite, CSV, Excel, JSON" />
    <Choice x={646} y={330} w={354} icon={FilePlus2} title="New SQLite database" sub="an empty file" />
    <Choice x={280} y={412} w={354} icon={Server} title="Connect to Postgres" sub="or paste a postgres:// URL" />
    <Choice x={646} y={412} w={354} icon={Server} title="Connect to MySQL" sub="or MariaDB, or paste a mysql:// URL" />
    <Choice x={280} y={514} w={720} icon={Plug} title="Connect your agent" sub="One command for Claude Code, one click for Claude Desktop. Works with Cursor and VS Code too." />
    {cursor ? <MacCursor c={cursor} h={CURSOR_H.app} /> : null}
  </Frame>
);
