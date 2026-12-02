import { useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  GripVertical,
  Search,
  UserMinus,
  Wand2,
} from 'lucide-react';
import { isValidUpiVpa, MAX_CUSTOMERS_PER_LOGIN } from '@autobook/shared';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store/useAppStore';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';

export function AssignmentBoardView() {
  const {
    run,
    logins,
    customers,
    assignCustomer,
    autoFillAssignments,
    updateLogin,
    setBanner,
  } = useAppStore();

  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [dragCustomerId, setDragCustomerId] = useState<string | null>(null);
  const [dropTargetLoginId, setDropTargetLoginId] = useState<string | null>(null);

  if (!run) return null;

  const activeLogins = logins.filter((l) => !l.isBackup);
  const backupLogins = logins.filter((l) => l.isBackup);
  const unassigned = customers.filter((c) => c.loginId === null);
  const filteredUnassigned = unassigned.filter((c) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return c.fullName.toLowerCase().includes(q) || c.idNumberMasked.toLowerCase().includes(q);
  });

  const customersByLogin = new Map<string, typeof customers>();
  for (const c of customers) {
    if (!c.loginId) continue;
    const arr = customersByLogin.get(c.loginId) ?? [];
    arr.push(c);
    customersByLogin.set(c.loginId, arr);
  }

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < MAX_CUSTOMERS_PER_LOGIN) next.add(id);
      else setBanner({ level: 'info', message: `Select up to ${MAX_CUSTOMERS_PER_LOGIN} customers per login.` });
      return next;
    });
  };

  const assignSelectedToLogin = async (loginId: string) => {
    const target = activeLogins.find((l) => l.id === loginId);
    if (!target) return;
    const freeSlots = MAX_CUSTOMERS_PER_LOGIN - target.customerCount;
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    if (ids.length > freeSlots) {
      setBanner({ level: 'error', message: `${target.label} only has ${freeSlots} open slot(s).` });
      return;
    }
    try {
      for (const cid of ids) await assignCustomer(cid, loginId);
      setSelectedIds(new Set());
      setBanner({ level: 'success', message: `Assigned ${ids.length} to ${target.label}` });
    } catch (err) {
      setBanner({ level: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleDropOnLogin = async (loginId: string) => {
    setDropTargetLoginId(null);
    if (!dragCustomerId) return;
    const cid = dragCustomerId;
    setDragCustomerId(null);
    try {
      await assignCustomer(cid, loginId);
    } catch (err) {
      setBanner({ level: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  };

  const totalCapacity = activeLogins.length * MAX_CUSTOMERS_PER_LOGIN;
  const totalAssigned = customers.length - unassigned.length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 48px Command Header */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b px-5">
        <div className="flex items-center gap-4">
          <h1 className="text-sm font-semibold tracking-tight">Login Batches</h1>
          <span className="text-xs text-muted-foreground tabular-nums">
            {totalAssigned}/{customers.length} assigned · {activeLogins.length} logins ({totalCapacity} slots)
          </span>
        </div>

        <Button
          size="sm"
          disabled={unassigned.length === 0 || activeLogins.length === 0}
          onClick={async () => {
            const res = await autoFillAssignments();
            setBanner({
              level: 'success',
              message: `Auto-assigned ${res.assignedCount} (${res.remainingUnassigned} remaining)`,
            });
          }}
        >
          <Wand2 data-icon="inline-start" />
          Auto-Fill ({unassigned.length})
        </Button>
      </header>

      {/* Full-bleed Split Pane */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left: Unassigned Pool */}
        <aside className="flex w-72 shrink-0 flex-col border-r bg-muted/15">
          <div className="flex h-11 shrink-0 items-center justify-between border-b px-4">
            <span className="text-xs font-medium text-foreground">
              Unassigned <span className="font-mono text-muted-foreground">({unassigned.length})</span>
            </span>
            {selectedIds.size > 0 && (
              <span className="font-mono text-[11px] font-medium text-foreground">
                {selectedIds.size} selected
              </span>
            )}
          </div>

          <div className="border-b px-3 py-2">
            <div className="relative flex items-center">
              <Search className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter unassigned..."
                className="h-7 w-full rounded-md bg-transparent pl-7 pr-2 text-xs placeholder:text-muted-foreground/70 focus:bg-muted/50 focus:outline-none"
              />
            </div>
          </div>

          <div className="flex min-h-0 flex-1 flex-col divide-y overflow-y-auto">
            {filteredUnassigned.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-4 text-center">
                <Check className="size-5 text-success" />
                <span className="text-xs font-medium">
                  {unassigned.length === 0 ? 'All customers assigned' : 'No matches'}
                </span>
              </div>
            ) : (
              filteredUnassigned.map((c) => {
                const checked = selectedIds.has(c.id);
                return (
                  <div
                    key={c.id}
                    draggable
                    onDragStart={() => setDragCustomerId(c.id)}
                    onDragEnd={() => {
                      setDragCustomerId(null);
                      setDropTargetLoginId(null);
                    }}
                    onClick={() => toggleSelect(c.id)}
                    className={cn(
                      'flex cursor-grab items-center gap-2.5 px-3.5 py-2.5 text-xs transition-colors active:cursor-grabbing',
                      checked ? 'bg-accent' : 'hover:bg-muted/40'
                    )}
                  >
                    <GripVertical className="size-3.5 shrink-0 text-muted-foreground/50" />
                    <Checkbox checked={checked} tabIndex={-1} />
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-medium text-foreground">{c.fullName}</span>
                      <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                        {c.age}·{c.gender} · {c.idNumberMasked}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        {/* Right: Explicit 4-Slot Login Grid */}
        <section className="min-w-0 flex-1 overflow-y-auto p-5">
          {activeLogins.length === 0 ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              Add active logins in the Roster tab first.
            </div>
          ) : (
            <div className="flex flex-col gap-6">
              <div className="grid grid-cols-1 gap-4 xl:grid-cols-2 2xl:grid-cols-3">
                {activeLogins.map((login) => {
                  const assigned = customersByLogin.get(login.id) ?? [];
                  const isFull = assigned.length >= MAX_CUSTOMERS_PER_LOGIN;
                  const isDropping = dropTargetLoginId === login.id;
                  const canAcceptSelected =
                    selectedIds.size > 0 && assigned.length + selectedIds.size <= MAX_CUSTOMERS_PER_LOGIN;

                  return (
                    <div
                      key={login.id}
                      onDragOver={(e) => {
                        if (!isFull) {
                          e.preventDefault();
                          setDropTargetLoginId(login.id);
                        }
                      }}
                      onDragLeave={() => {
                        if (dropTargetLoginId === login.id) setDropTargetLoginId(null);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (!isFull) void handleDropOnLogin(login.id);
                      }}
                      className={cn(
                        'flex flex-col overflow-hidden rounded-lg border bg-card transition-colors duration-150 hover:border-foreground/25',
                        isDropping && 'border-foreground ring-1 ring-foreground/30'
                      )}
                    >
                      {/* Batch header */}
                      <div className="flex items-center justify-between gap-2 border-b bg-muted/30 px-3.5 py-2.5">
                        <div className="flex min-w-0 flex-col">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-semibold text-foreground">{login.label}</span>
                            <span className="truncate font-mono text-[11px] text-muted-foreground">
                              {login.username}
                            </span>
                          </div>
                          <span
                            className={cn(
                              'truncate font-mono text-[11px]',
                              isValidUpiVpa(login.upiId) ? 'text-muted-foreground' : 'text-destructive'
                            )}
                          >
                            {login.upiId}
                          </span>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <span
                            className={cn(
                              'font-mono text-xs font-medium tabular-nums',
                              isFull ? 'text-success' : 'text-muted-foreground'
                            )}
                          >
                            {assigned.length}/{MAX_CUSTOMERS_PER_LOGIN}
                          </span>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label="Raise priority"
                            onClick={() => void updateLogin(login.id, { priority: Math.max(1, login.priority - 1) })}
                          >
                            <ArrowUp />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label="Lower priority"
                            onClick={() => void updateLogin(login.id, { priority: login.priority + 1 })}
                          >
                            <ArrowDown />
                          </Button>
                        </div>
                      </div>

                      {/* Explicit 4 slot rows */}
                      <div className="divide-y">
                        {[0, 1, 2, 3].map((slotIdx) => {
                          const c = assigned[slotIdx];
                          if (c) {
                            return (
                              <div
                                key={c.id}
                                draggable
                                onDragStart={() => setDragCustomerId(c.id)}
                                className="group flex h-9 cursor-grab items-center justify-between gap-2 px-3.5 text-xs transition-colors duration-150 hover:bg-accent/65 active:cursor-grabbing"
                              >
                                <div className="flex min-w-0 items-center gap-2.5">
                                  <span className="w-3 font-mono text-[11px] text-muted-foreground/70">
                                    {slotIdx + 1}
                                  </span>
                                  <span className="truncate font-medium text-foreground">{c.fullName}</span>
                                  <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                                    {c.age}·{c.gender}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  aria-label={`Remove ${c.fullName}`}
                                  onClick={() => void assignCustomer(c.id, null)}
                                  className="text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100 focus:opacity-100"
                                >
                                  <UserMinus className="size-3.5" />
                                </button>
                              </div>
                            );
                          }

                          return (
                            <div
                              key={slotIdx}
                              className="flex h-9 items-center justify-between px-3.5 text-xs text-muted-foreground/50"
                            >
                              <div className="flex items-center gap-2.5">
                                <span className="w-3 font-mono text-[11px]">{slotIdx + 1}</span>
                                <span>Open slot</span>
                              </div>
                              {slotIdx === assigned.length && canAcceptSelected && (
                                <Button size="xs" variant="secondary" onClick={() => void assignSelectedToLogin(login.id)}>
                                  Assign {selectedIds.size}
                                </Button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>

              {backupLogins.length > 0 && (
                <div className="flex flex-col gap-2 border-t pt-4">
                  <span className="text-xs font-medium text-muted-foreground">
                    Backup failover pool ({backupLogins.length})
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {backupLogins.map((b) => (
                      <span
                        key={b.id}
                        className="rounded-md border bg-muted/30 px-2.5 py-1 font-mono text-xs text-muted-foreground"
                      >
                        {b.label} · {b.username} · {b.upiId}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
