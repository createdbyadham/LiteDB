import { createRoot } from 'react-dom/client'
import ErrorBoundary from './components/ErrorBoundary.tsx'
import CrashScreen from './components/CrashScreen.tsx'
import { applyStoredTheme } from './lib/theme'
import { offerUpdate } from './lib/updates'
import './index.css'

applyStoredTheme();

// Before the app loads, so that a release which fails while starting can
// still offer the one that fixes it.
if ('__TAURI_INTERNALS__' in globalThis) void offerUpdate({ quiet: true });

const root = createRoot(document.getElementById("root")!);

// The app is imported rather than bundled with this file. A throw while its
// modules load then rejects this import, and the window says what failed. In
// one bundle it stopped the page before anything was drawn, where the error
// boundary cannot reach: the window stayed blank.
import('./App.tsx').then(
  ({ default: App }) => {
    root.render(
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    );
  },
  (error: unknown) => {
    console.error('LiteDB could not start:', error);
    root.render(<CrashScreen error={error} starting />);
  },
);
