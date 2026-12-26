import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useSidebar } from '@/contexts/SidebarContext';
import { cn } from '@/lib/utils';
import type { SqlDialect } from '@/lib/schemaTypes';
import {
  Table2,
  GitBranch,
  Terminal,
  PanelLeftClose,
  PanelLeftOpen,
  ArrowLeft,
  Box,
  Dices
} from 'lucide-react';
import icon from '/titlebaricon2.png';

interface NavItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  path?: string;
  onClick?: () => void;
}

interface AppLayoutProps {
  children: React.ReactNode;
  activeTab?: string;
  onTabChange?: (tab: string) => void;
  isConnected?: boolean;
  connectionType?: SqlDialect | null;
  databaseName?: string;
  hasPgVector?: boolean;
  /** Sits under the navigation, at the bottom, like the sample guide. */
  sidebarPanel?: React.ReactNode;
}

const AppLayout = ({ 
  children, 
  activeTab = 'browse',
  onTabChange,
  hasPgVector = false,
  sidebarPanel,
}: AppLayoutProps) => {
  const { navSidebarCollapsed: sidebarCollapsed, toggleNavSidebar } = useSidebar();
  const navigate = useNavigate();
  const location = useLocation();
  const [showMockData, setShowMockData] = useState(false);
  const collapseButton = useRef<HTMLButtonElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);

  const byKeyboard = useRef(false);

  // The button just pressed goes out of reach, so a keyboard moves on to the one that undoes it.
  // After a click nothing keeps the focus: it would open the other button's tooltip by itself.
  useEffect(() => {
    const [from, to] = sidebarCollapsed ? [collapseButton.current, expandButton.current] : [expandButton.current, collapseButton.current];
    if (!from || document.activeElement !== from) return;
    if (byKeyboard.current) to?.focus({ preventScroll: true });
    else from.blur();
  }, [sidebarCollapsed]);
  const toggleMenu = (event: MouseEvent) => {
    byKeyboard.current = event.detail === 0;
    toggleNavSidebar();
  };

  // Easter egg: Toggle mock data tab with Ctrl+Shift+M
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key === 'M') {
        setShowMockData(prev => !prev);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const isInDatabase = location.pathname === '/database';

  const mainNavItems: NavItem[] = [
    {
      id: 'back',
      label: 'Back',
      icon: <ArrowLeft className="w-4 h-4" />,
      onClick: () => navigate('/'),
    },
  ];

  const databaseNavItems: NavItem[] = isInDatabase ? [
    {
      id: 'browse',
      label: 'Table Editor',
      icon: <Table2 className="w-4 h-4" />,
      onClick: () => onTabChange?.('browse'),
    },
    {
      id: 'schema',
      label: 'Schema Visualizer',
      icon: <GitBranch className="w-4 h-4" />,
      onClick: () => onTabChange?.('schema'),
    },
    {
      id: 'query',
      label: 'SQL Editor',
      icon: <Terminal className="w-4 h-4" />,
      onClick: () => onTabChange?.('query'),
    },
    // Only show Vectors tab for PostgreSQL with pgvector
    ...(hasPgVector ? [
      {
        id: 'vectors',
        label: 'Vector Search',
        icon: <Box className="w-4 h-4" />,
        onClick: () => onTabChange?.('vectors'),
      },
      // Easter egg: Mock Data Generator (Ctrl+Shift+M)
      ...(showMockData || activeTab === 'mock' ? [{
        id: 'mock',
        label: 'Mock Data',
        icon: <Dices className="w-4 h-4" />,
        onClick: () => onTabChange?.('mock'),
      }] : [])
    ] : []),
  ] : [];

  // Words leave before the closing edge gets to them, and come back once it has passed.
  const wordsFade = cn(
    "transition-opacity motion-reduce:transition-none",
    sidebarCollapsed ? "opacity-0 duration-100" : "opacity-100 duration-150 delay-75"
  );

  const renderNavItem = (item: NavItem, isActive: boolean) => {
    const content = (
      <Button
        variant="ghost"
        className={cn(
          "w-full justify-start gap-2.5 overflow-hidden h-9 px-3 transition-colors [&_svg]:size-4",
          isActive 
            ? "bg-accent text-accent-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]" 
            : "text-muted-foreground hover:text-foreground hover:bg-muted/50"
        )}
        onClick={item.onClick}
        aria-label={sidebarCollapsed ? item.label : undefined}
      >
        {item.icon}
        <span className={wordsFade}>{item.label}</span>
      </Button>
    );

    return (
      <Tooltip key={item.id} delayDuration={0}>
        <TooltipTrigger asChild>
          {content}
        </TooltipTrigger>
        {sidebarCollapsed && (
          <TooltipContent side="right" className="font-medium">
            {item.label}
          </TooltipContent>
        )}
      </Tooltip>
    );
  };

  return (
    <div className="flex h-full w-full overflow-hidden">
      {/* Sidebar */}
      {/* What it holds is laid out once, for the open width, and stays where it is while the edge
          passes over it. Centred in the width, or wrapped to it, the icons would jump to the middle
          and the text break differently in every frame of the slide. */}
      <aside 
        className={cn(
          "flex flex-col h-full bg-sidebar border-r border-sidebar-border shrink-0 overflow-hidden",
          // Slides between its two widths, in step with the Ask Star panel opening beside the table.
          // A gentle start: the frame that starts the slide redraws the page and can run long,
          // and a curve that moves most at the start would jump there.
          "transition-[width] duration-300 ease-in-out motion-reduce:transition-none",
          sidebarCollapsed ? "w-14" : "w-60"
        )}
      >
        {/* Sidebar Header */}
        <div className="relative flex items-center h-12 shrink-0 border-b border-sidebar-border">
          {/* Folded, the logo is what opens the menu again. */}
          <Tooltip delayDuration={0}>
            <TooltipTrigger asChild>
              <button
                ref={expandButton}
                type="button"
                onClick={toggleMenu}
                aria-label="Expand menu"
                aria-hidden={!sidebarCollapsed}
                tabIndex={sidebarCollapsed ? undefined : -1}
                className={cn(
                  "group relative ml-2 flex h-9 w-10 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  sidebarCollapsed ? "hover:bg-accent" : "pointer-events-none"
                )}
              >
                <img
                  src={icon}
                  alt=""
                  className={cn("w-6 h-6 transition-opacity duration-150", sidebarCollapsed && "group-hover:opacity-0 group-focus-visible:opacity-0")}
                />
                <PanelLeftOpen
                  className={cn("absolute w-4 h-4 opacity-0 transition-opacity duration-150", sidebarCollapsed && "group-hover:opacity-100 group-focus-visible:opacity-100")}
                />
              </button>
            </TooltipTrigger>
            {sidebarCollapsed && <TooltipContent side="right">Expand menu</TooltipContent>}
          </Tooltip>
          <span className={cn("font-medium text-[15px]", wordsFade)}>LiteDB</span>
          <Tooltip delayDuration={0}>
            <TooltipTrigger asChild>
              <Button
                ref={collapseButton}
                variant="ghost"
                size="icon"
                onClick={toggleMenu}
                aria-label="Collapse menu"
                aria-hidden={sidebarCollapsed}
                tabIndex={sidebarCollapsed ? -1 : undefined}
                className={cn("absolute left-[204px] top-2.5 h-7 w-7 text-muted-foreground hover:text-foreground", sidebarCollapsed && "pointer-events-none", wordsFade)}
              >
                <PanelLeftClose className="w-4 h-4" />
              </Button>
            </TooltipTrigger>
            {!sidebarCollapsed && <TooltipContent side="right">Collapse menu</TooltipContent>}
          </Tooltip>
        </div>

        {/* Navigation */}
        {/* With a panel below, the navigation keeps its rows' height and the panel takes the rest. */}
        <ScrollArea className={cn("[&_[data-radix-scroll-area-viewport]>div]:!block", sidebarPanel ? "shrink-0" : "flex-1")}>
          <div className="p-2 space-y-0.5">
            {/* Main Nav */}
            {mainNavItems.map((item) => renderNavItem(item, location.pathname === '/'))}
            
            {/* Database Nav */}
            {databaseNavItems.length > 0 && (
              <>
                <Separator className="my-2" />
                {databaseNavItems.map((item) => renderNavItem(item, activeTab === item.id))}
              </>
            )}
          </div>
        </ScrollArea>

        {sidebarPanel}
      </aside>

      {/* Main Content */}
      <main className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {children}
      </main>
    </div>
  );
};

export default AppLayout;
