import { useEffect, useState } from 'react';
import { Download, RefreshCw, ShieldOff, Trash2 } from 'lucide-react';
import type { RunReportDto } from '@autobook/shared';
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';

export function ReportsView() {
  const { run, storageMode, logs, clearLogs, purgePii, setBanner } = useAppStore();
  const [report, setReport] = useState<RunReportDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<'waterfall' | 'logs'>('waterfall');
  const [levelFilter, setLevelFilter] = useState<'all' | 'info' | 'warn' | 'error'>('all');

  const fetchReport = async () => {
    if (!run || storageMode !== 'coordinator') {
      setReport(null);
      return;
    }
    setLoading(true);
    try {
      const { report: data } = await api.getReport(run.id);
      setReport(data);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchReport();
  }, [run?.id, storageMode]);

  if (!run) return null;

  const fmt = (ms: number | null | undefined) => (ms === null || ms === undefined ? '—' : `${ms}ms`);

  const errorCount = logs.filter((l) => l.level === 'error').length;
  const filteredLogs = logs.filter((l) => levelFilter === 'all' || l.level === levelFilter);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b px-5">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1 rounded-lg bg-muted/70 p-1">
            <button
              type="button"
              onClick={() => setTab('waterfall')}
              className={cn(
                'flex h-7 items-center rounded-md px-3 text-xs transition-colors',
                tab === 'waterfall'
                  ? 'bg-primary font-semibold text-primary-foreground shadow-2xs'
                  : 'font-medium text-muted-foreground hover:text-foreground'
              )}
            >
              Latency Waterfall
            </button>
            <button
              type="button"
              onClick={() => setTab('logs')}
              className={cn(
                'flex h-7 items-center gap-1.5 rounded-md px-3 text-xs transition-colors',
                tab === 'logs'
                  ? 'bg-primary font-semibold text-primary-foreground shadow-2xs'
                  : 'font-medium text-muted-foreground hover:text-foreground'
              )}
            >
              <span>Run Logs</span>
              <span
                className={cn(
                  'font-mono text-[11px] tabular-nums',
                  errorCount > 0 && tab !== 'logs'
                    ? 'text-destructive font-semibold'
                    : tab === 'logs'
                      ? 'text-primary-foreground/80'
                      : 'text-muted-foreground'
                )}
              >
                {logs.length}
              </span>
            </button>
          </div>
          {errorCount > 0 && (
            <span className="font-mono text-xs font-medium text-destructive tabular-nums">
              {errorCount} error(s)
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {storageMode === 'coordinator' && (
            <>
              <Button variant="ghost" size="sm" onClick={() => void fetchReport()} disabled={loading}>
                <RefreshCw data-icon="inline-start" />
                Refresh
              </Button>
              <Button
                variant="outline"
                size="sm"
                render={<a href={`/api/runs/${run.id}/report?format=csv`} />}
                nativeButton={false}
              >
                <Download data-icon="inline-start" />
                Export CSV
              </Button>
            </>
          )}

          <AlertDialog>
            <AlertDialogTrigger render={<Button variant="destructive" size="sm" />}>
              <ShieldOff data-icon="inline-start" />
              Purge PII
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Purge passwords and Aadhaar numbers?</AlertDialogTitle>
                <AlertDialogDescription>
                  Permanently clears login passwords, Aadhaar numbers, and mobile numbers for "{run.name}" while keeping anonymized latency metrics.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={async () => {
                    const res = await purgePii();
                    await fetchReport();
                    setBanner({
                      level: 'success',
                      message: `Purged PII across ${res.purgedLogins} login(s) and ${res.purgedCustomers} customer(s)`,
                    });
                  }}
                >
                  Confirm Purge
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </header>

      {tab === 'logs' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex h-11 shrink-0 items-center justify-between border-b px-5">
            <ToggleGroup
              variant="outline"
              size="sm"
              spacing={0}
              value={[levelFilter]}
              onValueChange={(v) => {
                const next = v[0] as 'all' | 'info' | 'warn' | 'error' | undefined;
                if (next) setLevelFilter(next);
              }}
            >
              <ToggleGroupItem value="all" className="text-xs">All ({logs.length})</ToggleGroupItem>
              <ToggleGroupItem value="error" className="text-xs">Errors ({errorCount})</ToggleGroupItem>
              <ToggleGroupItem value="warn" className="text-xs">Warn</ToggleGroupItem>
              <ToggleGroupItem value="info" className="text-xs">Info</ToggleGroupItem>
            </ToggleGroup>

            {logs.length > 0 && (
              <Button variant="ghost" size="sm" onClick={() => void clearLogs()}>
                <Trash2 data-icon="inline-start" />
                Clear Logs
              </Button>
            )}
          </div>

          {filteredLogs.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 text-center">
              <p className="text-sm font-medium">No log entries</p>
              <p className="text-xs text-muted-foreground">
                Login events, staging milestones, and errors will appear here automatically.
              </p>
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-auto">
              <Table>
                <TableHeader className="sticky top-0 bg-muted/40">
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="w-36 pl-5">Time</TableHead>
                    <TableHead className="w-20">Level</TableHead>
                    <TableHead className="w-24">Stage</TableHead>
                    <TableHead className="w-28">Batch</TableHead>
                    <TableHead className="w-44">Location / Code</TableHead>
                    <TableHead className="pr-5">Message &amp; Pinpoint Details</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="font-mono text-xs">
                  {filteredLogs.map((l) => (
                    <TableRow
                      key={l.id}
                      className={cn('align-top', l.level === 'error' && 'bg-destructive-subtle/40')}
                    >
                      <TableCell className="pl-5 text-muted-foreground tabular-nums">
                        {new Date(l.createdAt).toLocaleTimeString()}
                      </TableCell>
                      <TableCell
                        className={cn(
                          'uppercase font-semibold',
                          l.level === 'error'
                            ? 'text-destructive'
                            : l.level === 'warn'
                              ? 'text-warning'
                              : 'text-muted-foreground'
                        )}
                      >
                        {l.level}
                      </TableCell>
                      <TableCell className="text-muted-foreground">{l.stage}</TableCell>
                      <TableCell className="font-sans font-medium">{l.loginLabel ?? '—'}</TableCell>
                      <TableCell className="text-muted-foreground">
                        <div className="flex flex-col gap-0.5">
                          <span className="font-medium text-foreground">{l.source ?? '—'}</span>
                          <span className="text-[11px]">{l.code ?? ''}</span>
                        </div>
                      </TableCell>
                      <TableCell className="pr-5 font-sans">
                        <div className="flex flex-col gap-1">
                          <span className="break-words">{l.message}</span>
                          {(l.selector || l.url) && (
                            <span className="font-mono text-[11px] text-muted-foreground break-all">
                              {l.selector ? `selector: ${l.selector}` : ''}
                              {l.selector && l.url ? ' · ' : ''}
                              {l.url ? `url: ${l.url}` : ''}
                            </span>
                          )}
                          {l.stack && (
                            <details className="text-[11px] text-muted-foreground">
                              <summary className="cursor-pointer select-none hover:text-foreground">
                                Stack trace
                              </summary>
                              <pre className="mt-1 max-h-40 overflow-auto rounded border bg-muted/40 p-2 font-mono text-[10px] whitespace-pre-wrap">
                                {l.stack}
                              </pre>
                            </details>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      ) : !report ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <p className="text-sm font-medium">No burst telemetry recorded yet</p>
          <p className="max-w-md text-xs text-muted-foreground">
            Run a staging &amp; burst session through the local Coordinator to view per-session millisecond waterfalls here. You can still purge local Aadhaar numbers &amp; passwords above at any time.
          </p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="grid shrink-0 grid-cols-2 divide-x border-b bg-muted/20 md:grid-cols-4">
            <div className="px-5 py-3">
              <div className="text-xs text-muted-foreground">UPI Sent</div>
              <div className="font-mono text-lg font-semibold tabular-nums">
                {(report.countsByState.DONE ?? 0) + (report.countsByState.UPI_SENT ?? 0)}/{report.sessions.length}
              </div>
            </div>
            <div className="px-5 py-3">
              <div className="text-xs text-muted-foreground">Failed</div>
              <div className="font-mono text-lg font-semibold text-destructive tabular-nums">
                {report.countsByState.FAILED ?? 0}
              </div>
            </div>
            <div className="px-5 py-3">
              <div className="text-xs text-muted-foreground">Continue (p50 / p95 / max)</div>
              <div className="font-mono text-sm font-semibold tabular-nums">
                {fmt(report.continueLatency.p50Ms)} / {fmt(report.continueLatency.p95Ms)} / {fmt(report.continueLatency.maxMs)}
              </div>
            </div>
            <div className="px-5 py-3">
              <div className="text-xs text-muted-foreground">Total UPI (p50 / p95 / max)</div>
              <div className="font-mono text-sm font-semibold tabular-nums">
                {fmt(report.totalBurstLatency.p50Ms)} / {fmt(report.totalBurstLatency.p95Ms)} / {fmt(report.totalBurstLatency.maxMs)}
              </div>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-auto">
            <Table>
              <TableHeader className="sticky top-0 bg-muted/40">
                <TableRow className="hover:bg-transparent">
                  <TableHead className="pl-5">Batch</TableHead>
                  <TableHead>UPI ID</TableHead>
                  <TableHead>Shard</TableHead>
                  <TableHead>State</TableHead>
                  <TableHead>Continue</TableHead>
                  <TableHead>Pay Page</TableHead>
                  <TableHead>Provider</TableHead>
                  <TableHead>UPI Sent</TableHead>
                  <TableHead className="pr-5">Error</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="font-mono text-xs">
                {report.sessions.map((s) => {
                  const rel = (t: number | null) =>
                    s.tUnlockMs !== null && t !== null ? `+${t - s.tUnlockMs}ms` : '—';
                  return (
                    <TableRow key={s.id} className="h-10">
                      <TableCell className="pl-5 font-sans font-medium">{s.loginLabel}</TableCell>
                      <TableCell>{s.upiId}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {s.workerId ?? '-'}#{s.shardId ?? '-'}
                      </TableCell>
                      <TableCell>{s.state}</TableCell>
                      <TableCell>{rel(s.tContinueMs)}</TableCell>
                      <TableCell>{rel(s.tPaymentPageMs)}</TableCell>
                      <TableCell>{rel(s.tProviderMs)}</TableCell>
                      <TableCell className="font-semibold text-success">{rel(s.tUpiSentMs)}</TableCell>
                      <TableCell className="max-w-[200px] truncate pr-5 font-sans text-destructive">
                        {s.errorMessage ?? '—'}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
    </div>
  );
}
