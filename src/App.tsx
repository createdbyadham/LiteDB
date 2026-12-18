import { Toaster } from "@/components/ui/toaster";
import { HashRouter, Routes, Route } from "react-router-dom";
import { ThemeProvider } from "next-themes";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider } from "@/contexts/SidebarContext";
import DatabaseView from "./components/DatabaseView";
import ConnectionsView from '@/components/Connections/ConnectionsView';
import TitleBar from '@/components/TitleBar';
import { AgentApprovalDialog } from '@/components/AgentApprovalDialog';
import { UndoHost } from '@/components/UndoHost';
import { CommandPalette } from '@/components/CommandPalette';
import { useEffect } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { sealHandoff } from '@/lib/mcpHandoff';
import { inTauri } from '@/lib/db/native';
import { THEME_STORAGE_KEY } from '@/lib/theme';

const App = () => {
  useEffect(() => {
    if (!inTauri()) return;
    // Agents reach the database through this window: `LiteDB --mcp`. Loaded
    // after startup; the MCP SDK is not needed to draw the first screen.
    void import('@/lib/mcp/host').then(({ startMcpHost }) => startMcpHost());
    // The update check is main.tsx's, so it runs even when this cannot.

    let cancelled = false;
    let unlistenClose: (() => void) | undefined;
    void getCurrentWindow()
      .onCloseRequested(async () => {
        await sealHandoff();
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlistenClose = fn;
      });

    return () => {
      cancelled = true;
      unlistenClose?.();
    };
  }, []);

  return (
    <ThemeProvider attribute="class" defaultTheme="dark" enableSystem storageKey={THEME_STORAGE_KEY} disableTransitionOnChange>
      <SidebarProvider>
        <TooltipProvider>
          <HashRouter>
            <div className="flex flex-col h-screen overflow-hidden">
              <TitleBar />
              <div className="flex-1 overflow-hidden relative">
                <Routes>
                  <Route path="/" element={<ConnectionsView />} />
                  <Route path="/database" element={<DatabaseView />} />
                </Routes>
              </div>
            </div>
            <CommandPalette />
            <AgentApprovalDialog />
            <UndoHost />
          </HashRouter>
          <Toaster />
        </TooltipProvider>
      </SidebarProvider>
    </ThemeProvider>
  );
};

export default App;
