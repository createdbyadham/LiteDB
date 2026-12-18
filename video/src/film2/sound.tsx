// The second film's sound: a song and recorded effects, cut to the scenes' own
// clock by scripts/film2-sound.mts. No voice; everything the film says is on
// screen. The two files share one limiter, so play both at full volume.
import React from "react";
import { Audio, staticFile } from "remotion";

export const Sound: React.FC<{ song: string }> = ({ song }) => (
  <>
    <Audio name="Music" src={staticFile(`film2/${song}/music.mp3`)} />
    <Audio name="Effects" src={staticFile(`film2/${song}/effects.mp3`)} />
  </>
);
