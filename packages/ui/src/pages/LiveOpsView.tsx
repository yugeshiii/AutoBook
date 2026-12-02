import { useState } from 'react';
import {
  AlertOctagon,
  Clock,
  Crosshair,
  Eye,
  Play,
  RefreshCw,
  Repeat,
  Terminal,
  Trash2,
  Zap,
} from 'lucide-react';
import type { SessionState } from '@autobook/shared';
import { cn } from '@/lib/utils';
import { api } from '@/api/client';
import { useAppStore } from '@/store/useAppStore';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';

function dotClass(state: SessionState): string {
  switch (state) {
    case 'NEEDS_CAPTCHA_1':
    case 'NEEDS_CAPTCHA_2':
      return 'bg-warning';
    case 'READY':
    case 'UPI_SENT':
    case 'DONE':
      return 'bg-success';
    case 'ARMED':
    case 'BURST_CONTINUE':
    case 'PAYMENT_PAGE':
    case 'PAYMENT_PROVIDER':
      return 'bg-info';
    case 'FAILED':
      return 'bg-destructive';
    default:
      return 'bg-muted-foreground/40';
  }
}

export function LiveOpsView() {
  const {
    run,
    storageMode,
    coordinatorAvailable,
    sessions,
    logs,
    workers,
    focusQueues,
    refreshSelectedRun,
    clearLogs,
    syncLocalRunToCoordinator,
    setBanner,
  } = useAppStore();
  const [busy, setBusy] = useState(false);
  const [logsOpen, setLogsOpen] = useState(true);
  const [logFilter, setLogFilter] = useState<'all' | 'error'>('all');

  if (!run) return null;

  if (storageMode === 'local') {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center justify-between border-b px-5">
          <h1 className="text-sm font-semibold tracking-tight">Live Staging &amp; Burst Ops</h1>
        </header>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-sm font-medium">Local Browser Storage mode active</p>
          <p className="max-w-md text-xs text-muted-foreground">
            Run <code className="font-mono text-foreground">npm.cmd start</code> and sync this batch to the local SQLite Coordinator when you are ready to launch sharded Playwright windows.
          </p>
          {coordinatorAvailable && (
            <Button
              size="sm"
              onClick={async () => {
                await syncLocalRunToCoordinator();
                setBanner({ level: 'success', message: 'Synced run to local Coordinator' });
              }}
            >
              Sync to Local Coordinator
            </Button>
          )}
        </div>
      </div>
    );
  }

  const readyCount = sessions.filter((s) => s.state === 'READY' || s.state === 'ARMED').length;
  const doneCount = sessions.filter((s) => s.state === 'DONE' || s.state === 'UPI_SENT').length;
  const failedCount = sessions.filter((s) => s.state === 'FAILED').length;
  const activeQueues = Object.values(focusQueues);

  const handleStartStaging = async () => {
    setBusy(true);
    try {
      const res = await api.startStaging(run.id);
      await refreshSelectedRun();
      setBanner({ level: 'success', message: `Staging ${res.assignedBatches} sessions` });
    } catch (err) {
      setBanner({ level: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleArm = async () => {
    setBusy(true);
    try {
      await api.armRun(run.id);
      await refreshSelectedRun();
      setBanner({ level: 'success', message: 'ARMED — asset blocking & MutationObserver active' });
    } catch (err) {
      setBanner({ level: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleAbort = async () => {
    setBusy(true);
    try {
      await api.abortRun(run.id);
      await refreshSelectedRun();
      setBanner({ level: 'info', message: 'Run aborted' });
    } catch (err) {
      setBanner({ level: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const triggerMockTimer = async (seconds: number) => {
    try {
      const origin = new URL(run.targetUrl).origin;
      await fetch(`${origin}/admin/trigger-in`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seconds }),
      });
      setBanner({ level: 'info', message: `Mock T=0 set in ${seconds}s` });
    } catch {
      setBanner({ level: 'error', message: 'Mock portal unreachable' });
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b px-5">
        <div className="flex items-center gap-4">
          <h1 className="text-sm font-semibold tracking-tight">Live Ops</h1>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            Ready {readyCount}/{sessions.length} · Sent {doneCount} · Failed {failedCount} · Workers {workers.filter((w) => w.status === 'ONLINE').length}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <Button size="sm" disabled={busy} onClick={handleStartStaging}>
            <Play data-icon="inline-start" />
            Start Staging
          </Button>

          <AlertDialog>
            <AlertDialogTrigger render={<Button variant="outline" size="sm" disabled={busy || readyCount === 0} />}>
              <Zap data-icon="inline-start" />
              ARM ({readyCount})
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>ARM {readyCount} ready sessions?</AlertDialogTitle>
                <AlertDialogDescription>
                  Activates native C++ asset blocking, payment preconnect, and sub-5ms MutationObserver clicks.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={() => void handleArm()}>ARM All Ready</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          <AlertDialog>
            <AlertDialogTrigger render={<Button variant="destructive" size="sm" disabled={busy} />}>
              <AlertOctagon data-icon="inline-start" />
              Abort
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Abort active run?</AlertDialogTitle>
                <AlertDialogDescription>
                  Stops pending sessions. Already-submitted UPI requests are never retried.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={() => void handleAbort()}>
                  Confirm Abort
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          {run.adapterName === 'mock' && (
            <Button variant="ghost" size="sm" onClick={() => void triggerMockTimer(8)}>
              <Clock data-icon="inline-start" />
              Mock T=0 (8s)
            </Button>
          )}
        </div>
      </header>

      {/* Quiet Focus Queue strip */}
      <div className="flex h-9 shrink-0 items-center justify-between border-b bg-muted/25 px-5 text-xs">
        <div className="flex items-center gap-2 text-muted-foreground">
          <Crosshair className="size-3.5 text-foreground" />
          <span>
            {activeQueues.length === 0 || activeQueues.every((q) => !q.activeSessionRunId && q.queuedCount === 0)
              ? 'Focus Queue idle — windows pop to front one at a time on CAPTCHA #1 & #2.'
              : activeQueues
                  .map((q) => `${q.workerId}: ${q.activeLabel ?? '—'} (${q.activeStage ?? '-'}) · ${q.queuedCount} queued`)
                  .join(' | ')}
          </span>
        </div>
        <Button variant="ghost" size="xs" onClick={() => void refreshSelectedRun()}>
          <RefreshCw data-icon="inline-start" />
          Refresh
        </Button>
      </div>

      {/* 50-Tile Dense Grid */}
      <div className="min-h-0 flex-1 overflow-auto p-5">
        {sessions.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            Click Start Staging once your batches are assigned.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5">
            {sessions.map((s) => {
              const clickMs = s.tUnlockMs && s.tContinueMs ? s.tContinueMs - s.tUnlockMs : null;
              const totalMs = s.tUnlockMs && s.tUpiSentMs ? s.tUpiSentMs - s.tUnlockMs : null;

              return (
                <div key={s.id} className="flex flex-col gap-2 rounded-lg border bg-card p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 truncate font-medium">
                      <span className={cn('size-2 shrink-0 rounded-full', dotClass(s.state))} />
                      <span className="truncate">{s.loginLabel}</span>
                    </span>
                    <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                      {s.customerCount}/4 · S{s.shardId ?? '-'}
                    </span>
                  </div>

                  <div className="flex items-center justify-between font-mono text-[11px] text-muted-foreground">
                    <span>{s.state}</span>
                    {s.upiSubmittedFlag && <span className="text-success">UPI locked</span>}
                  </div>

                  {(clickMs !== null || totalMs !== null) && (
                    <div className="flex justify-between font-mono text-[11px] text-foreground tabular-nums">
                      <span>+{clickMs ?? '—'}ms</span>
                      <span>UPI +{totalMs ?? '—'}ms</span>
                    </div>
                  )}

                  {s.errorMessage && (
                    <div className="truncate text-[11px] text-destructive" title={s.errorMessage}>
                      {s.errorCode}: {s.errorMessage}
                    </div>
                  )}

                  <div className="flex gap-1 border-t pt-2">
                    <Button
                      variant="ghost"
                      size="xs"
                      className="flex-1"
                      onClick={() => void api.focusSession(run.id, s.id)}
                    >
                      <Eye data-icon="inline-start" />
                      Focus
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      className="flex-1"
                      disabled={s.upiSubmittedFlag}
                      onClick={() => void api.retrySession(run.id, s.id)}
                    >
                      <RefreshCw data-icon="inline-start" />
                      Retry
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      className="flex-1"
                      disabled={s.upiSubmittedFlag}
                      onClick={async () => {
                        try {
                          await api.swapBackupLogin(run.id, s.id);
                          await refreshSelectedRun();
                        } catch (err) {
                          setBanner({ level: 'error', message: err instanceof Error ? err.message : String(err) });
                        }
                      }}
                    >
                      <Repeat data-icon="inline-start" />
                      Swap
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Collapsible Live Event & Error Log Panel */}
      <div className="flex shrink-0 flex-col border-t bg-muted/15">
        <div className="flex h-9 items-center justify-between px-5 text-xs">
          <button
            type="button"
            onClick={() => setLogsOpen((v) => !v)}
            className="flex items-center gap-2 font-medium text-foreground"
          >
            <Terminal className="size-3.5 text-muted-foreground" />
            <span>Live Logs ({logs.length})</span>
            {logs.filter((l) => l.level === 'error').length > 0 && (
              <span className="rounded bg-destructive-subtle px-1.5 py-0.5 font-mono text-[10px] font-semibold text-destructive tabular-nums">
                {logs.filter((l) => l.level === 'error').length} error(s)
              </span>
            )}
          </button>

          {logsOpen && (
            <div className="flex items-center gap-1.5">
              <Button
                variant={logFilter === 'all' ? 'secondary' : 'ghost'}
                size="xs"
                onClick={() => setLogFilter('all')}
              >
                All
              </Button>
              <Button
                variant={logFilter === 'error' ? 'secondary' : 'ghost'}
                size="xs"
                onClick={() => setLogFilter('error')}
              >
                Errors
              </Button>
              {logs.length > 0 && (
                <Button variant="ghost" size="icon-xs" aria-label="Clear logs" onClick={() => void clearLogs()}>
                  <Trash2 className="text-muted-foreground" />
                </Button>
              )}
            </div>
          )}
        </div>

        {logsOpen && (
          <div className="max-h-44 overflow-y-auto border-t bg-background font-mono text-[11px]">
            {logs.filter((l) => logFilter === 'all' || l.level === 'error').length === 0 ? (
              <div className="px-5 py-4 text-muted-foreground">
                No {logFilter === 'error' ? 'errors' : 'events'} logged yet.
              </div>
            ) : (
              <div className="divide-y">
                {logs
                  .filter((l) => logFilter === 'all' || l.level === 'error')
                  .slice(0, 80)
                  .map((entry) => (
                    <div
                      key={entry.id}
                      className={cn(
                        'flex items-start gap-3 px-5 py-1.5',
                        entry.level === 'error' && 'bg-destructive-subtle/40 text-destructive'
                      )}
                    >
                      <span className="shrink-0 text-muted-foreground tabular-nums">
                        {new Date(entry.createdAt).toLocaleTimeString()}
                      </span>
                      <span className="w-12 shrink-0 uppercase">{entry.level}</span>
                      <span className="w-20 shrink-0 truncate text-muted-foreground">
                        {entry.loginLabel ?? entry.stage}
                      </span>
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="break-words">{entry.message}</span>
                        {(entry.source || entry.selector || entry.url) && (
                          <span className="truncate text-[10px] text-muted-foreground">
                            {[
                              entry.source ? `at ${entry.source}` : null,
                              entry.selector ? `selector=${entry.selector}` : null,
                              entry.url ? `url=${entry.url}` : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
