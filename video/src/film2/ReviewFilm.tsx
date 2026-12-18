// LiteDB's second film: "See every change before it runs". No voice, works muted.
// The scenes run back to back, and where one window leads into the next the second
// scene starts on the frame the first one ended on. It is cut to two songs: 47 s to
// "Deep Urban" and 49 s to "You Are In My System".
import React from "react";
import { AbsoluteFill, Sequence } from "remotion";
import { P, sec } from "../film/kit";
import { type Clock, DEEP_URBAN, MY_SYSTEM } from "./clock";
import { CutProvider } from "./cut";
import { Ask, Catch, End, Fix, Review, TheLine, Title, Yes } from "./scenes";
import { Sound } from "./sound";

/** [name on Studio's timeline, scene, its times] */
const LIST: [string, React.FC, Exclude<keyof Clock, "at">][] = [
  ["1 The ask", Ask, "ask"],
  ["2 The title", Title, "title"],
  ["3 The SQL", Review, "review"],
  ["4-5 The catch", Catch, "catch"],
  ["6 One digit", Fix, "fix"],
  ["7 The yes", Yes, "yes"],
  ["8 The line", TheLine, "line"],
  ["9-10 Try it, the logo", End, "end"],
];

const Film: React.FC<{ clock: Clock; song: string }> = ({ clock, song }) => (
  <AbsoluteFill style={{ background: P.ink }}>
    <CutProvider clock={clock}>
      {LIST.map(([name, Scene, key]) => {
        // a beat is not a whole number of frames at 140 BPM, so each scene runs to where the next one starts
        const from = sec(clock.at[key]);
        return (
          <Sequence key={name} name={name} from={from} durationInFrames={sec(clock.at[key] + clock[key].len) - from}>
            <Scene />
          </Sequence>
        );
      })}
    </CutProvider>
    <Sound song={song} />
  </AbsoluteFill>
);

export const REVIEW_FRAMES = sec(DEEP_URBAN.at.total);
export const ReviewFilm: React.FC = () => <Film clock={DEEP_URBAN} song="deep-urban" />;

export const REVIEW_SYSTEM_FRAMES = sec(MY_SYSTEM.at.total);
export const ReviewFilmSystem: React.FC = () => <Film clock={MY_SYSTEM} song="my-system" />;
