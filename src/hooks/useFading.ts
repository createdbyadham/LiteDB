// A side bar that folds keeps what it holds for a moment, so it fades under
// the closing edge instead of blinking out in the first frame of the slide.

import { useEffect, useState } from 'react';

/** A little longer than the fade itself (duration-100), and over well before the slide is. */
const FADE_MS = 130;

/** True from when a bar starts to fold until what it held has faded out. */
export function useFading(folded: boolean): boolean {
    const [gone, setGone] = useState(folded);
    useEffect(() => {
        if (!folded) {
            setGone(false);
            return;
        }
        const timer = setTimeout(() => setGone(true), FADE_MS);
        return () => clearTimeout(timer);
    }, [folded]);
    return folded && !gone;
}
