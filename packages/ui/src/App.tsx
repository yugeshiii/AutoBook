import { useEffect } from 'react';
import {
  Activity,
  BarChart3,
  CheckCircle2,
  Database,
  FolderKanban,
  HardDrive,
  LayoutGrid,
  Users,
  X,
  AlertCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { ThemeToggle } from '@/components/theme-provider';
import { Button } from '@/components/ui/button';
import { AssignmentBoardView } from '@/pages/AssignmentBoardView';
import { IntakeView } from '@/pages/IntakeView';
import { LiveOpsView } from '@/pages/LiveOpsView';
import { ReportsView } from '@/pages/ReportsView';
import { RunsView } from '@/pages/RunsView';
import { useAppStore, type NavTab } from '@/store/useAppStore';

export function App() {
  const {
    activeTab,
    setActiveTab,
    storageMode,
    setStorageMode,
    coordinatorAvailable,
    run,
    customers,
    logins,
    logs,
    toasts,
    dismissToast,
    loadBootstrap,
    connectWs,
  } = useAppStore();

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    if (!coordinatorAvailable && storageMode === 'local') return;
    const disconnect = connectWs();
    return disconnect;
  }, [coordinatorAvailable, storageMode, connectWs]);

  const activeLoginCount = logins.filter((l) => !l.isBackup).length;
  const errorLogCount = logs.filter((l) => l.level === 'error').length;

  const navItems: Array<{ id: NavTab; label: string; icon: typeof Users; count?: number; isAlert?: boolean }> = [
    { id: 'intake', label: 'Roster', icon: Users, count: customers.length || undefined },
    { id: 'assign', label: 'Batches (4/4)', icon: LayoutGrid, count: activeLoginCount || undefined },
    { id: 'runs', label: 'Runs & Config', icon: FolderKanban },
    { id: 'live', label: 'Live Ops', icon: Activity },
    { id: 'reports', label: 'Reports & Logs', icon: BarChart3, count: errorLogCount || undefined, isAlert: errorLogCount > 0 },
  ];

  return (
    <div className="flex h-screen overflow-hidden bg-background text-foreground">
      {/* Slim architectural sidebar */}
      <aside className="flex w-56 shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
        {/* Brand header */}
        <div className="flex h-12 items-center gap-2.5 border-b border-sidebar-border px-4">
          <span className="flex size-6 items-center justify-center rounded-md border bg-background font-mono text-[11px] font-semibold tracking-tight text-foreground">
            AB
          </span>
          <span className="text-sm font-semibold tracking-tight text-foreground">AutoBook</span>
        </div>

        {/* Navigation */}
        <nav className="flex flex-1 flex-col gap-0.5 p-2.5" aria-label="Main navigation">
          {navItems.map(({ id, label, icon: Icon, count, isAlert }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={cn(
                  'flex h-8 w-full items-center justify-between rounded-md px-2.5 text-[13px] transition-colors',
                  active
                    ? 'bg-background font-semibold text-foreground shadow-2xs ring-1 ring-border'
                    : 'text-muted-foreground hover:bg-sidebar-accent/70 hover:text-sidebar-foreground'
                )}
              >
                <span className="flex items-center gap-2 truncate">
                  <Icon className={cn('size-4 shrink-0', active ? 'text-foreground' : 'opacity-70')} />
                  <span className="truncate">{label}</span>
                </span>
                {count !== undefined && (
                  <span
                    className={cn(
                      'font-mono text-[11px] tabular-nums',
                      isAlert
                        ? 'rounded bg-destructive-subtle px-1.5 py-0.5 font-semibold text-destructive'
                        : active
                          ? 'font-semibold text-foreground'
                          : 'text-muted-foreground'
                    )}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Minimal footer: active batch, local storage status, theme switch */}
        <div className="flex flex-col gap-3 border-t border-sidebar-border p-3">
          {run && (
            <div className="flex flex-col gap-0.5">
              <span className="text-[11px] text-muted-foreground">Active batch</span>
              <span className="truncate text-xs font-medium text-foreground">{run.name}</span>
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => void setStorageMode(storageMode === 'local' ? 'coordinator' : 'local')}
              className="flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
              title={
                coordinatorAvailable
                  ? 'Click to switch between Local Browser storage and Local SQLite Coordinator'
                  : 'All data stored locally in browser — click to connect once Coordinator is started'
              }
            >
              {storageMode === 'local' ? (
                <HardDrive className="size-3.5 text-success" />
              ) : (
                <Database className="size-3.5 text-info" />
              )}
              <span>{storageMode === 'local' ? 'Local' : 'SQLite'}</span>
            </button>

            <ThemeToggle />
          </div>
        </div>
      </aside>

      {/* Full-bleed operational workspace */}
      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        {activeTab === 'intake' && <IntakeView />}
        {activeTab === 'assign' && <AssignmentBoardView />}
        {activeTab === 'runs' && <RunsView />}
        {activeTab === 'live' && <LiveOpsView />}
        {activeTab === 'reports' && <ReportsView />}

        {/* Stacked bottom-right toaster (errors stay visible longer and never shift layout) */}
        {toasts.length > 0 && (
          <div
            aria-live="polite"
            className="fixed right-5 bottom-5 flex w-96 max-w-[calc(100vw-2.5rem)] flex-col gap-2"
          >
            {toasts.map((t) => (
              <div
                key={t.id}
                role={t.level === 'error' ? 'alert' : 'status'}
                className={cn(
                  'flex items-start gap-2.5 rounded-lg border bg-popover px-3.5 py-2.5 text-xs text-popover-foreground shadow-lg',
                  t.level === 'error' && 'border-destructive/60 bg-destructive-subtle text-foreground'
                )}
              >
                {t.level === 'error' ? (
                  <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
                ) : (
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
                )}
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  {(t.title || t.source) && (
                    <span className="font-mono text-[11px] font-semibold">
                      {t.title}
                      {t.source ? ` · ${t.source}` : ''}
                    </span>
                  )}
                  <span className="leading-snug break-words">{t.message}</span>
                  {(t.selector || t.url) && (
                    <span className="truncate font-mono text-[10px] text-muted-foreground">
                      {t.selector ? `selector: ${t.selector}` : ''}
                      {t.selector && t.url ? ' · ' : ''}
                      {t.url ? `url: ${t.url}` : ''}
                    </span>
                  )}
                </div>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Dismiss"
                  onClick={() => dismissToast(t.id)}
                >
                  <X />
                </Button>
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
