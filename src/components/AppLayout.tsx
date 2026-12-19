import { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useSidebar } from '@/contexts/SidebarContext';
import { cn } from '@/lib/utils';
import {
  Table2,
  GitBranch,
  Terminal,
  ChevronLeft,
  ChevronRight,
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
  connectionType?: 'sqlite' | 'postgres' | 'mysql' | null;
  databaseName?: string;
  hasPgVector?: boolean;
  /** Sits under the navigation, above Collapse, like the sample guide. */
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

  const renderNavItem = (item: NavItem, isActive: boolean) => {
    const content = (
      <Button
        variant="ghost"
        className={cn(
          "w-full justify-start gap-2.5 h-9 px-3 transition-colors [&_svg]:size-4",
          sidebarCollapsed && "justify-center px-0",
          isActive 
            ? "bg-accent text-accent-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]" 
            : "text-muted-foreground hover:text-foreground hover:bg-muted/50"
        )}
        onClick={item.onClick}
        aria-label={sidebarCollapsed ? item.label : undefined}
      >
        {item.icon}
        {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
      </Button>
    );

    if (sidebarCollapsed) {
      return (
        <Tooltip key={item.id} delayDuration={0}>
          <TooltipTrigger asChild>
            {content}
          </TooltipTrigger>
          <TooltipContent side="right" className="font-medium">
            {item.label}
          </TooltipContent>
        </Tooltip>
      );
    }

    return <div key={item.id}>{content}</div>;
  };

  return (
    <div className="flex h-full w-full overflow-hidden">
      {/* Sidebar */}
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
        <div className={cn(
          "flex items-center h-12 px-4 border-b border-sidebar-border",
          sidebarCollapsed ? "justify-center" : "justify-between"
        )}>
          {!sidebarCollapsed && (
            <div className="flex items-center gap-2">
              <img src={icon} alt="" className="w-6 h-6" />
              <span className="font-medium text-[15px]">LiteDB</span>
            </div>
          )}
          {sidebarCollapsed && (
            <img src={icon} alt="LiteDB" className="w-6 h-6" />
          )}
        </div>

        {/* Navigation */}
        {/* With a panel below, the navigation keeps its rows' height and the panel takes the rest. */}
        <ScrollArea className={sidebarPanel ? "shrink-0" : "flex-1"}>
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

        {/* Sidebar Footer */}
        <div className="border-t border-sidebar-border p-2">
          <Button
            variant="ghost"
            size="sm"
            className={cn(
              "w-full justify-center text-muted-foreground hover:text-foreground",
              !sidebarCollapsed && "justify-between"
            )}
            onClick={toggleNavSidebar}
            aria-label={sidebarCollapsed ? 'Expand menu' : undefined}
          >
            {!sidebarCollapsed && <span className="text-xs">Collapse</span>}
            {sidebarCollapsed ? (
              <ChevronRight className="w-4 h-4" />
            ) : (
              <ChevronLeft className="w-4 h-4" />
            )}
          </Button>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {children}
      </main>
    </div>
  );
};

export default AppLayout;
