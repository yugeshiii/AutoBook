import { useState } from 'react';
import { CloudUpload, Plus, Trash2 } from 'lucide-react';
import type { BurstConfig, SiteConfig } from '@autobook/shared';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store/useAppStore';
import { Button } from '@/components/ui/button';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';

const ADAPTER_ITEMS = [
  { label: 'Mock Site (Local)', value: 'mock' },
  { label: 'Live Site (Phase 6)', value: 'live' },
];

const BURST_MODE_ITEMS = [
  { label: 'All at once', value: 'all_at_once' },
  { label: 'Priority micro-waves', value: 'priority_waves' },
];

const PARK_MODE_ITEMS = [
  { label: 'Minimized (lowest GPU)', value: 'minimized' },
  { label: 'Parked normal', value: 'parked-normal' },
];

const PROVIDER_MODE_ITEMS = [
  { label: 'Auto-detect', value: 'auto' },
  { label: 'Same-page redirect', value: 'redirect' },
  { label: 'Embedded iframe', value: 'iframe' },
  { label: 'New popup tab', value: 'popup' },
];

export function RunsView() {
  const {
    runs,
    run,
    selectedRunId,
    storageMode,
    coordinatorAvailable,
    systemCheck,
    workers,
    selectRun,
    createRun,
    updateRun,
    deleteRun,
    syncLocalRunToCoordinator,
    setBanner,
  } = useAppStore();

  const [name, setName] = useState('Morning Quota Run');
  const [adapterName, setAdapterName] = useState<'mock' | 'live'>('mock');
  const [targetUrl, setTargetUrl] = useState('http://127.0.0.1:4100');
  const [creating, setCreating] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    try {
      const created = await createRun({ name, adapterName, targetUrl });
      setBanner({ level: 'success', message: `Created "${created.name}"` });
    } catch (err) {
      setBanner({ level: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setCreating(false);
    }
  };

  const patchBurst = async (patch: Partial<BurstConfig>) => {
    if (!run) return;
    await updateRun(run.id, { burstConfig: { ...run.burstConfig, ...patch } });
  };

  const patchSite = async (patch: Partial<SiteConfig>) => {
    if (!run) return;
    await updateRun(run.id, { siteConfig: { ...run.siteConfig, ...patch } });
  };

  const onlineWorkers = workers.filter((w) => w.status === 'ONLINE');

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b px-5">
        <div className="flex items-center gap-4">
          <h1 className="text-sm font-semibold tracking-tight">Runs &amp; Configuration</h1>
          {systemCheck && (
            <span className="hidden text-xs text-muted-foreground tabular-nums md:inline">
              {systemCheck.cpuThreads}T · {(systemCheck.freeRamMb / 1024).toFixed(1)}/{(systemCheck.totalRamMb / 1024).toFixed(0)} GB free · {onlineWorkers.length} worker(s)
            </span>
          )}
        </div>

        {storageMode === 'local' && coordinatorAvailable && run && (
          <Button
            size="sm"
            disabled={syncing}
            onClick={async () => {
              setSyncing(true);
              try {
                await syncLocalRunToCoordinator();
                setBanner({ level: 'success', message: 'Synced run to Local SQLite Coordinator' });
              } catch (err) {
                setBanner({ level: 'error', message: err instanceof Error ? err.message : String(err) });
              } finally {
                setSyncing(false);
              }
            }}
          >
            <CloudUpload data-icon="inline-start" />
            {syncing ? 'Syncing...' : 'Sync to Coordinator'}
          </Button>
        )}
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left: Run List & Quick Create */}
        <aside className="flex w-80 shrink-0 flex-col border-r bg-muted/15">
          <form onSubmit={handleCreate} className="flex flex-col gap-3 border-b p-4">
            <span className="text-xs font-semibold">New Run</span>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Run name"
              required
            />
            <div className="grid grid-cols-2 gap-2">
              <Select
                items={ADAPTER_ITEMS}
                value={adapterName}
                onValueChange={(v) => {
                  if (!v) return;
                  const next = v as 'mock' | 'live';
                  setAdapterName(next);
                  if (next === 'mock') setTargetUrl('http://127.0.0.1:4100');
                  else setTargetUrl(systemCheck?.liveLoginUrl ?? '');
                }}
              >
                <SelectTrigger className="h-9 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  <SelectGroup>
                    {ADAPTER_ITEMS.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              <Input
                value={targetUrl}
                onChange={(e) => setTargetUrl(e.target.value)}
                placeholder={adapterName === 'live' ? 'Uses LIVE_LOGIN_URL from .env' : 'http://127.0.0.1:4100'}
                required={adapterName === 'mock'}
              />
            </div>
            <Button type="submit" size="sm" disabled={creating} className="w-full">
              <Plus data-icon="inline-start" />
              Create Run
            </Button>
          </form>

          <div className="flex min-h-0 flex-1 flex-col divide-y overflow-y-auto">
            {runs.map((r) => (
              <div
                key={r.id}
                onClick={() => void selectRun(r.id)}
                className={cn(
                  'group flex cursor-pointer items-center justify-between gap-2 px-4 py-3 text-xs transition-colors',
                  r.id === selectedRunId ? 'bg-accent font-medium' : 'hover:bg-muted/40'
                )}
              >
                <div className="min-w-0">
                  <div className="truncate text-foreground">{r.name}</div>
                  <div className="font-mono text-[11px] text-muted-foreground">
                    {r.adapterName} · {r.status}
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Delete ${r.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void deleteRun(r.id);
                  }}
                  className="opacity-0 transition-opacity group-hover:opacity-100"
                >
                  <Trash2 className="text-destructive" />
                </Button>
              </div>
            ))}
          </div>
        </aside>

        {/* Right: Burst Settings */}
        <section className="min-w-0 flex-1 overflow-y-auto p-6">
          {run && (
            <div className="flex max-w-2xl flex-col gap-6">
              <div>
                <h2 className="text-sm font-semibold">{run.name}</h2>
                <p className="font-mono text-xs text-muted-foreground">{run.targetUrl}</p>
              </div>

              <FieldGroup className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field>
                  <FieldLabel>Burst firing mode</FieldLabel>
                  <Select
                    items={BURST_MODE_ITEMS}
                    value={run.burstConfig.mode}
                    onValueChange={(v) => v && void patchBurst({ mode: v as BurstConfig['mode'] })}
                  >
                    <SelectTrigger className="h-9 w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent alignItemWithTrigger={false}>
                      <SelectGroup>
                        {BURST_MODE_ITEMS.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>

                <Field>
                  <FieldLabel>Window park mode</FieldLabel>
                  <Select
                    items={PARK_MODE_ITEMS}
                    value={run.burstConfig.windowParkMode}
                    onValueChange={(v) =>
                      v && void patchBurst({ windowParkMode: v as BurstConfig['windowParkMode'] })
                    }
                  >
                    <SelectTrigger className="h-9 w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent alignItemWithTrigger={false}>
                      <SelectGroup>
                        {PARK_MODE_ITEMS.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>

                <Field>
                  <FieldLabel htmlFor="wave-size">Wave size</FieldLabel>
                  <Input
                    id="wave-size"
                    type="number"
                    min={1}
                    max={100}
                    value={run.burstConfig.waveSize}
                    onChange={(e) => void patchBurst({ waveSize: Math.max(1, Number(e.target.value) || 1) })}
                    className="tabular-nums"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="wave-delay">Wave delay (ms)</FieldLabel>
                  <Input
                    id="wave-delay"
                    type="number"
                    min={0}
                    max={5000}
                    step={50}
                    value={run.burstConfig.waveDelayMs}
                    onChange={(e) => void patchBurst({ waveDelayMs: Math.max(0, Number(e.target.value) || 0) })}
                    className="tabular-nums"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="max-renders">Max concurrent payment renders</FieldLabel>
                  <Input
                    id="max-renders"
                    type="number"
                    min={1}
                    max={100}
                    value={run.burstConfig.maxConcurrentPaymentRenders}
                    onChange={(e) =>
                      void patchBurst({ maxConcurrentPaymentRenders: Math.max(1, Number(e.target.value) || 1) })
                    }
                    className="tabular-nums"
                  />
                </Field>

                <Field>
                  <FieldLabel>Payment provider mode</FieldLabel>
                  <Select
                    items={PROVIDER_MODE_ITEMS}
                    value={run.siteConfig.paymentProviderMode}
                    onValueChange={(v) =>
                      v && void patchSite({ paymentProviderMode: v as SiteConfig['paymentProviderMode'] })
                    }
                  >
                    <SelectTrigger className="h-9 w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent alignItemWithTrigger={false}>
                      <SelectGroup>
                        {PROVIDER_MODE_ITEMS.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
              </FieldGroup>

              <Separator />

              <FieldGroup className="gap-4">
                <Field orientation="horizontal">
                  <FieldContent>
                    <FieldLabel htmlFor="sw-assets">Native C++ asset blocking post-CAPTCHA</FieldLabel>
                    <FieldDescription>
                      Blocks images, fonts, and trackers via CDP Network.setBlockedURLs at ARM time.
                    </FieldDescription>
                  </FieldContent>
                  <Switch
                    id="sw-assets"
                    checked={run.burstConfig.blockAssetsPostCaptcha}
                    onCheckedChange={(checked) => void patchBurst({ blockAssetsPostCaptcha: checked })}
                  />
                </Field>

                <Field orientation="horizontal">
                  <FieldContent>
                    <FieldLabel htmlFor="sw-close">Close tab immediately on UPI sent</FieldLabel>
                    <FieldDescription>
                      Enable only for S2S webhook gateways; leave off if browser redirect callback is required.
                    </FieldDescription>
                  </FieldContent>
                  <Switch
                    id="sw-close"
                    checked={run.burstConfig.closeTabOnUpiSent}
                    onCheckedChange={(checked) => void patchBurst({ closeTabOnUpiSent: checked })}
                  />
                </Field>

                <Field orientation="horizontal">
                  <FieldContent>
                    <FieldLabel htmlFor="sw-vpa">Verify VPA before Pay Now</FieldLabel>
                    <FieldDescription>Clicks Verify VPA and waits for Pay Now to enable.</FieldDescription>
                  </FieldContent>
                  <Switch
                    id="sw-vpa"
                    checked={run.siteConfig.requiresVerifyVpa}
                    onCheckedChange={(checked) => void patchSite({ requiresVerifyVpa: checked })}
                  />
                </Field>
              </FieldGroup>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
