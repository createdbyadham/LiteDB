// Which of the film's two cuts a scene is playing in.
import React, { createContext, useContext } from "react";
import { type Clock, DEEP_URBAN } from "./clock";

const Cut = createContext<Clock>(DEEP_URBAN);
export const useClock = () => useContext(Cut);
export const CutProvider: React.FC<{ clock: Clock; children: React.ReactNode }> = ({ clock, children }) => <Cut.Provider value={clock}>{children}</Cut.Provider>;
