import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  CornerDownLeft,
  Download,
  Eye,
  EyeOff,
  FileJson,
  KeyRound,
  Loader2,
  Pencil,
  Play,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import {
  formatAadhaar,
  GENDER_OPTIONS,
  isValidUpiVpa,
  MAX_CUSTOMERS_PER_LOGIN,
  sanitizeAadhaar,
  validateAadhaar,
  validateCustomerFields,
  type Gender,
} from '@autobook/shared';
import { cn } from '@/lib/utils';
import { api, ApiError } from '@/api/client';
import { localStore } from '@/api/localStore';
import { useAppStore } from '@/store/useAppStore';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@/components/ui/resizable';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';

function downloadText(filename: string, content: string, mime = 'text/csv;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function IntakeView() {
  const {
    run,
    storageMode,
    logins,
    customers,
    rawLocalCustomers,
    rawLocalLogins,
    validation,
    createCustomer,
    updateCustomer,
    deleteCustomer,
    createLogin,
    updateLogin,
    deleteLogin,
    testLogin,
    importFile,
    seedDemoData,
    runPreFlightCheck,
    setBanner,
  } = useAppStore();

  const nameInputRef = useRef<HTMLInputElement>(null);
  const loginLabelRef = useRef<HTMLInputElement>(null);

  const [subView, setSubView] = useState<'customers' | 'logins'>('customers');
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [search, setSearch] = useState('');
  const [assignmentFilter, setAssignmentFilter] = useState<'all' | 'unassigned' | 'assigned'>('all');
  const [revealedIds, setRevealedIds] = useState<Set<string>>(new Set());
  const [showValidationPanel, setShowValidationPanel] = useState(false);

  // Customer form state
  const [editingCustomerId, setEditingCustomerId] = useState<string | null>(null);
  const [fullName, setFullName] = useState('');
  const [ageStr, setAgeStr] = useState('');
  const [gender, setGender] = useState<Gender>('M');
  const [aadhaarInput, setAadhaarInput] = useState('');
  const [phone, setPhone] = useState('');
  const [selectedLoginId, setSelectedLoginId] = useState<string | null>(null);
  const [touched, setTouched] = useState<{ name?: boolean; age?: boolean; aadhaar?: boolean }>({});
  const [submitting, setSubmitting] = useState(false);
  const [testingLoginId, setTestingLoginId] = useState<string | null>(null);

  // Login form state
  const [editingLoginId, setEditingLoginId] = useState<string | null>(null);
  const [lLabel, setLLabel] = useState('');
  const [lUsername, setLUsername] = useState('');
  const [lPassword, setLPassword] = useState('');
  const [lUpi, setLUpi] = useState('');
  const [lPriority, setLPriority] = useState('1');
  const [lBackup, setLBackup] = useState(false);
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loginMap = useMemo(() => new Map(logins.map((l) => [l.id, l])), [logins]);

  const openLoginItems = useMemo(() => {
    const items: Array<{ label: string; value: string | null }> = [
      { label: 'Unassigned', value: null },
    ];
    for (const l of logins) {
      if (l.isBackup) continue;
      const isEditOwner =
        editingCustomerId !== null &&
        customers.find((c) => c.id === editingCustomerId)?.loginId === l.id;
      if (l.customerCount < MAX_CUSTOMERS_PER_LOGIN || isEditOwner) {
        items.push({
          label: `${l.label} (${l.customerCount}/${MAX_CUSTOMERS_PER_LOGIN}) · ${l.upiId}`,
          value: l.id,
        });
      }
    }
    return items;
  }, [logins, customers, editingCustomerId]);

  useEffect(() => {
    if (!inspectorOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setInspectorOpen(false);
        setEditingCustomerId(null);
        setEditingLoginId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [inspectorOpen]);

  if (!run) return null;

  const parsedAge = ageStr.trim() === '' ? Number.NaN : Number(ageStr);
  const aadhaarDigits = sanitizeAadhaar(aadhaarInput);
  const aadhaarCheck = validateAadhaar(aadhaarInput);
  const fieldCheck = validateCustomerFields({
    fullName,
    age: parsedAge,
    gender,
    idType: 'AADHAAR',
    idNumber: aadhaarInput,
    phone: phone || null,
  });

  // Only surface inline errors for fields the user actually entered and blurred (or 12-digit bad Aadhaar checksum)
  const showNameError = Boolean(touched.name && fullName.trim().length > 0 && fieldCheck.errors.fullName);
  const showAgeError = Boolean(touched.age && ageStr.trim().length > 0 && fieldCheck.errors.age);
  const showAadhaarError = Boolean(
    (aadhaarDigits.length === 12 || (touched.aadhaar && aadhaarDigits.length > 0)) &&
      fieldCheck.errors.idNumber
  );
  const showPhoneError = phone.trim().length > 0 && Boolean(fieldCheck.errors.phone);

  const resetCustomerForm = () => {
    setEditingCustomerId(null);
    setFullName('');
    setAgeStr('');
    setGender('M');
    setAadhaarInput('');
    setPhone('');
    setSelectedLoginId(null);
    setTouched({});
  };

  const resetLoginForm = () => {
    setEditingLoginId(null);
    setLLabel('');
    setLUsername('');
    setLPassword('');
    setLUpi('');
    setLPriority(String(logins.length + 1));
    setLBackup(false);
    setShowLoginPassword(false);
  };

  const closeInspector = () => {
    setInspectorOpen(false);
    resetCustomerForm();
    resetLoginForm();
  };

  const openNewRecord = () => {
    setInspectorOpen(true);
    if (subView === 'customers') {
      resetCustomerForm();
      setTimeout(() => nameInputRef.current?.focus(), 0);
    } else {
      resetLoginForm();
      setTimeout(() => loginLabelRef.current?.focus(), 0);
    }
  };

  const startEditCustomer = (customerId: string) => {
    const dto = customers.find((c) => c.id === customerId);
    if (!dto) return;
    const raw = rawLocalCustomers[customerId];
    setSubView('customers');
    setInspectorOpen(true);
    setEditingCustomerId(customerId);
    setFullName(dto.fullName);
    setAgeStr(String(dto.age));
    setGender(dto.gender);
    setAadhaarInput(raw?.idNumber ? formatAadhaar(raw.idNumber) : '');
    setPhone(dto.phone ?? '');
    setSelectedLoginId(dto.loginId);
    setTouched({});
    setTimeout(() => nameInputRef.current?.focus(), 0);
  };

  const startEditLogin = (loginId: string) => {
    const dto = logins.find((l) => l.id === loginId);
    if (!dto) return;
    const raw = rawLocalLogins[loginId];
    setSubView('logins');
    setInspectorOpen(true);
    setEditingLoginId(loginId);
    setLLabel(dto.label);
    setLUsername(dto.username);
    setLPassword(raw?.password ?? '');
    setLUpi(dto.upiId);
    setLPriority(String(dto.priority));
    setLBackup(dto.isBackup);
    setShowLoginPassword(false);
    setTimeout(() => loginLabelRef.current?.focus(), 0);
  };

  const loginFormValid =
    lUsername.trim().length > 0 &&
    isValidUpiVpa(lUpi) &&
    (editingLoginId !== null || lPassword.length > 0);

  const handleSaveCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fieldCheck.valid) return;

    setSubmitting(true);
    try {
      if (editingCustomerId) {
        await updateCustomer(editingCustomerId, {
          fullName: fullName.trim(),
          age: parsedAge,
          gender,
          idNumber: aadhaarDigits,
          phone: phone.trim() || null,
          loginId: selectedLoginId,
        });
        setBanner({ level: 'success', message: `Updated ${fullName.trim()}` });
      } else {
        await createCustomer({
          fullName: fullName.trim(),
          age: parsedAge,
          gender,
          idNumber: aadhaarDigits,
          phone: phone.trim() || null,
          loginId: selectedLoginId,
        });
        setBanner({ level: 'success', message: `Saved ${fullName.trim()}` });
      }
      resetCustomerForm();
      setTimeout(() => nameInputRef.current?.focus(), 0);
    } catch (err) {
      setBanner({ level: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loginFormValid) return;
    try {
      if (editingLoginId) {
        await updateLogin(editingLoginId, {
          label: lLabel.trim() || `Batch-${String(logins.length).padStart(2, '0')}`,
          username: lUsername.trim(),
          ...(lPassword ? { password: lPassword } : {}),
          upiId: lUpi.trim(),
          priority: Number(lPriority) || 1,
          isBackup: lBackup,
        });
        setBanner({ level: 'success', message: `Updated ${lLabel.trim() || lUsername.trim()}` });
      } else {
        await createLogin({
          label: lLabel.trim() || `Batch-${String(logins.length + 1).padStart(2, '0')}`,
          username: lUsername.trim(),
          password: lPassword,
          upiId: lUpi.trim(),
          priority: Number(lPriority) || logins.length + 1,
          isBackup: lBackup,
        });
        setBanner({ level: 'success', message: 'Login account saved locally' });
      }
      resetLoginForm();
    } catch (err) {
      setBanner({ level: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      const summary = await importFile(subView, file);
      if (summary.errors.length > 0) {
        setBanner({
          level: 'error',
          message: `Imported ${summary.importedCount}, skipped ${summary.skippedCount} (row ${summary.errors[0].rowNumber}: ${summary.errors[0].message})`,
        });
      } else {
        setBanner({ level: 'success', message: `Imported ${summary.importedCount} ${subView}` });
      }
    } catch (err) {
      setBanner({ level: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  };

  const copyTextToClipboard = async (text: string): Promise<void> => {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  };

  const resolveStoredPassword = async (loginId: string): Promise<string> => {
    if (storageMode === 'local') {
      return rawLocalLogins[loginId]?.password ?? '';
    }
    const res = await api.getLoginPassword(run.id, loginId);
    return res.password;
  };

  const handleToggleRevealLoginPassword = async () => {
    if (showLoginPassword) {
      setShowLoginPassword(false);
      return;
    }
    if (!lPassword && editingLoginId && storageMode === 'coordinator') {
      try {
        const pwd = await resolveStoredPassword(editingLoginId);
        setLPassword(pwd);
      } catch (err) {
        setBanner({
          level: 'error',
          title: 'Could Not Load Password',
          source: 'IntakeView.handleToggleRevealLoginPassword',
          message: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }
    setShowLoginPassword(true);
  };

  const handleCopyLoginPassword = async (key: string, loginId?: string, directValue?: string) => {
    try {
      let pwd = directValue ?? '';
      if (!pwd && loginId) {
        pwd = await resolveStoredPassword(loginId);
      }
      if (!pwd) {
        setBanner({
          level: 'error',
          title: 'No Password Saved',
          message: 'Enter a password for this login first before copying.',
        });
        return;
      }
      await copyTextToClipboard(pwd);
      setCopiedKey(key);
      setBanner({ level: 'success', message: 'Password copied to clipboard' });
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch (err) {
      setBanner({
        level: 'error',
        title: 'Copy Failed',
        source: 'IntakeView.handleCopyLoginPassword',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handlePreFlight = async () => {
    await runPreFlightCheck();
    setShowValidationPanel(true);
  };

  const handleTestLogin = async (loginId: string) => {
    setTestingLoginId(loginId);
    try {
      const res = await testLogin(loginId);
      setBanner({
        level: 'info',
        title: `Test Login · ${res.label}`,
        url: res.targetUrl,
        message: `Opened Chromium via ${res.workerId}. Enter CAPTCHA in the browser window and click Login.`,
      });
    } catch (err) {
      if (err instanceof ApiError) {
        setBanner({
          level: 'error',
          title: err.code ?? 'Test Login Failed',
          source: err.source,
          selector: err.selector,
          url: err.url,
          message: err.message,
        });
      } else {
        setBanner({
          level: 'error',
          title: 'Test Login Failed',
          source: 'IntakeView.handleTestLogin',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      setTestingLoginId(null);
    }
  };

  const toggleReveal = (id: string) => {
    setRevealedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const filteredCustomers = customers.filter((c) => {
    if (assignmentFilter === 'unassigned' && c.loginId !== null) return false;
    if (assignmentFilter === 'assigned' && c.loginId === null) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    const batchLabel = c.loginId ? loginMap.get(c.loginId)?.label ?? '' : 'unassigned';
    return (
      c.fullName.toLowerCase().includes(q) ||
      c.idNumberMasked.toLowerCase().includes(q) ||
      c.gender.toLowerCase() === q ||
      batchLabel.toLowerCase().includes(q)
    );
  });

  const filteredLogins = logins.filter((l) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      l.label.toLowerCase().includes(q) ||
      l.username.toLowerCase().includes(q) ||
      l.upiId.toLowerCase().includes(q)
    );
  });

  const unassignedCount = customers.filter((c) => c.loginId === null).length;
  const activeLoginCount = logins.filter((l) => !l.isBackup).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Single crisp 48px command header */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b px-5">
        <div className="flex items-center gap-5">
          <div className="flex items-center gap-1 rounded-lg bg-muted/70 p-1">
            <button
              type="button"
              onClick={() => setSubView('customers')}
              className={cn(
                'flex h-7 items-center gap-1.5 rounded-md px-3 text-xs transition-colors',
                subView === 'customers'
                  ? 'bg-primary font-semibold text-primary-foreground shadow-2xs'
                  : 'font-medium text-muted-foreground hover:text-foreground'
              )}
            >
              <span>Customers</span>
              <span
                className={cn(
                  'font-mono text-[11px] tabular-nums',
                  subView === 'customers' ? 'text-primary-foreground/80' : 'text-muted-foreground'
                )}
              >
                {customers.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setSubView('logins')}
              className={cn(
                'flex h-7 items-center gap-1.5 rounded-md px-3 text-xs transition-colors',
                subView === 'logins'
                  ? 'bg-primary font-semibold text-primary-foreground shadow-2xs'
                  : 'font-medium text-muted-foreground hover:text-foreground'
              )}
            >
              <span>Logins &amp; UPI</span>
              <span
                className={cn(
                  'font-mono text-[11px] tabular-nums',
                  subView === 'logins' ? 'text-primary-foreground/80' : 'text-muted-foreground'
                )}
              >
                {logins.length}
              </span>
            </button>
          </div>

          <span className="hidden text-xs text-muted-foreground tabular-nums md:inline">
            {unassignedCount} unassigned · {activeLoginCount * MAX_CUSTOMERS_PER_LOGIN} slot capacity
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <label className="inline-flex cursor-pointer">
            <input
              type="file"
              accept={storageMode === 'local' ? '.csv' : '.csv,.xlsx'}
              className="sr-only"
              onChange={(e) => {
                void handleUpload(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <Button variant="ghost" size="sm" render={<span />} nativeButton={false}>
              <Upload data-icon="inline-start" />
              Import
            </Button>
          </label>

          {storageMode === 'local' && (
            <>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  downloadText(
                    `autobook-customers-${new Date().toISOString().slice(0, 10)}.csv`,
                    localStore.exportCustomersCsv(run.id)
                  )
                }
              >
                <Download data-icon="inline-start" />
                CSV
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  downloadText(
                    `autobook-backup-${new Date().toISOString().slice(0, 10)}.json`,
                    localStore.exportRunJson(run.id),
                    'application/json'
                  )
                }
              >
                <FileJson data-icon="inline-start" />
                Backup
              </Button>
            </>
          )}

          <Button variant="outline" size="sm" onClick={() => void handlePreFlight()}>
            <ShieldCheck data-icon="inline-start" />
            Validate
          </Button>

          <Button size="sm" onClick={openNewRecord}>
            <Plus data-icon="inline-start" />
            {subView === 'customers' ? 'New Customer' : 'New Login'}
          </Button>
        </div>
      </header>

      {/* On-demand collapsible validation strip */}
      {showValidationPanel && validation && (
        <div
          className={cn(
            'flex items-start justify-between gap-4 border-b px-5 py-3 text-xs',
            validation.valid ? 'bg-success-subtle/60' : 'bg-destructive-subtle/60'
          )}
        >
          <div className="flex items-start gap-2.5">
            {validation.valid ? (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
            ) : (
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
            )}
            <div className="flex flex-col gap-1">
              <span className="font-medium text-foreground">
                {validation.valid
                  ? `Pre-flight passed — ${validation.stats.totalCustomers} customers across ${validation.stats.activeLogins} logins.`
                  : `${validation.errors.length} error(s), ${validation.warnings.length} warning(s)`}
              </span>
              {validation.errors.length > 0 && (
                <ul className="flex list-disc flex-col gap-0.5 pl-4 text-muted-foreground">
                  {validation.errors.slice(0, 5).map((err, i) => (
                    <li key={i}>{err.message}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Close validation"
            onClick={() => setShowValidationPanel(false)}
          >
            <X />
          </Button>
        </div>
      )}

      {/* Full-bleed Resizable Master-Detail Split Pane */}
      <ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1 overflow-hidden">
        {/* Main Roster Canvas */}
        <ResizablePanel
          id="roster-main"
          defaultSize={inspectorOpen ? '68%' : '100%'}
          minSize="38%"
          className="flex min-h-0 min-w-0 flex-col"
        >
          <section className="flex min-h-0 flex-1 flex-col">
          {/* Quiet filter sub-bar */}
          <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b px-5">
            <div className="relative flex w-72 items-center">
              <Search className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={subView === 'customers' ? 'Search name, Aadhaar, or batch...' : 'Search batch, username, or UPI...'}
                className="h-8 w-full rounded-md bg-transparent pl-8 pr-2 text-xs text-foreground placeholder:text-muted-foreground/70 focus:bg-muted/50 focus:outline-none"
              />
            </div>

            {subView === 'customers' && (
              <ToggleGroup
                variant="outline"
                size="sm"
                spacing={0}
                value={[assignmentFilter]}
                onValueChange={(v) => {
                  const next = v[0] as 'all' | 'unassigned' | 'assigned' | undefined;
                  if (next) setAssignmentFilter(next);
                }}
              >
                <ToggleGroupItem value="all" className="text-xs">All</ToggleGroupItem>
                <ToggleGroupItem value="unassigned" className="text-xs">Unassigned</ToggleGroupItem>
                <ToggleGroupItem value="assigned" className="text-xs">Assigned</ToggleGroupItem>
              </ToggleGroup>
            )}
          </div>

          {/* Full-bleed edge-to-edge table */}
          <div className="min-h-0 flex-1 overflow-auto">
            {subView === 'customers' ? (
              filteredCustomers.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
                  <Users className="size-8 text-muted-foreground/40" />
                  <div className="flex flex-col gap-1">
                    <p className="text-sm font-medium text-foreground">
                      {customers.length === 0 ? 'No customers collected yet' : 'No matching customers'}
                    </p>
                    <p className="max-w-xs text-xs text-muted-foreground">
                      {customers.length === 0
                        ? 'Enter passenger details in the right panel or import a CSV.'
                        : 'Try clearing the search query or filter.'}
                    </p>
                  </div>
                  {customers.length === 0 && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={async () => {
                        await seedDemoData();
                        setBanner({ level: 'success', message: 'Loaded 20 sample customers and 7 logins locally' });
                      }}
                    >
                      <Sparkles data-icon="inline-start" />
                      Load 20 sample records
                    </Button>
                  )}
                </div>
              ) : (
                <Table>
                  <TableHeader className="sticky top-0 bg-muted/40 backdrop-blur-xs">
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="pl-5">Name</TableHead>
                      <TableHead className="w-16">Age</TableHead>
                      <TableHead className="w-20">Gender</TableHead>
                      <TableHead className="w-48">Aadhaar</TableHead>
                      <TableHead className="w-40">Batch</TableHead>
                      <TableHead className="w-20 pr-5 text-right" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredCustomers.map((c) => {
                      const assigned = c.loginId ? loginMap.get(c.loginId) : null;
                      const raw = rawLocalCustomers[c.id];
                      const isRevealed = revealedIds.has(c.id);
                      const isSelected = editingCustomerId === c.id;

                      return (
                        <TableRow
                          key={c.id}
                          onClick={() => startEditCustomer(c.id)}
                          className={cn(
                            'group h-11 cursor-pointer transition-colors duration-150 hover:bg-accent/70',
                            isSelected && inspectorOpen && 'bg-accent hover:bg-accent'
                          )}
                        >
                          <TableCell
                            className={cn(
                              'pl-5 font-medium transition-colors',
                              isSelected && inspectorOpen && 'text-foreground font-semibold'
                            )}
                          >
                            {c.fullName}
                          </TableCell>
                          <TableCell className="text-muted-foreground tabular-nums">{c.age}</TableCell>
                          <TableCell>
                            <span className="inline-flex size-6 items-center justify-center rounded border bg-muted/40 font-mono text-[11px] font-medium text-foreground">
                              {c.gender}
                            </span>
                          </TableCell>
                          <TableCell onClick={(e) => e.stopPropagation()}>
                            <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
                              <span className={cn(!c.hasIdNumber && 'text-destructive')}>
                                {!c.hasIdNumber
                                  ? 'PURGED'
                                  : isRevealed && raw?.idNumber
                                    ? formatAadhaar(raw.idNumber)
                                    : c.idNumberMasked}
                              </span>
                              {c.hasIdNumber && c.idNumberValid !== false && (
                                <Check className="size-3.5 text-success" aria-label="Verified" />
                              )}
                              {storageMode === 'local' && raw?.idNumber && (
                                <button
                                  type="button"
                                  aria-label={isRevealed ? 'Hide Aadhaar' : 'Reveal Aadhaar'}
                                  onClick={() => toggleReveal(c.id)}
                                  className="text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 focus:opacity-100"
                                >
                                  {isRevealed ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                                </button>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            {assigned ? (
                              <span className="inline-flex items-center gap-1.5 text-xs text-foreground">
                                <span className="size-1.5 rounded-full bg-success" />
                                <span className="font-medium">{assigned.label}</span>
                                <span className="font-mono text-muted-foreground">#{c.slotOrder}</span>
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                                <span className="size-1.5 rounded-full bg-warning" />
                                <span>Unassigned</span>
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="pr-5 text-right" onClick={(e) => e.stopPropagation()}>
                            <div className="flex justify-end gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={`Edit ${c.fullName}`}
                                onClick={() => startEditCustomer(c.id)}
                              >
                                <Pencil />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={`Delete ${c.fullName}`}
                                onClick={() => {
                                  if (editingCustomerId === c.id) resetCustomerForm();
                                  void deleteCustomer(c.id);
                                }}
                              >
                                <Trash2 className="text-destructive" />
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )
            ) : filteredLogins.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
                <KeyRound className="size-8 text-muted-foreground/40" />
                <p className="text-sm font-medium">No login accounts added</p>
                <p className="max-w-xs text-xs text-muted-foreground">
                  Add portal logins and shared UPI IDs on the right (max 4 customers per login).
                </p>
              </div>
            ) : (
              <Table>
                <TableHeader className="sticky top-0 bg-muted/40 backdrop-blur-xs">
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="pl-5">Batch</TableHead>
                    <TableHead>Username</TableHead>
                    <TableHead>UPI ID</TableHead>
                    <TableHead className="w-24">Slots</TableHead>
                    <TableHead className="w-20">Priority</TableHead>
                    <TableHead className="w-44 pr-5 text-right" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredLogins.map((l) => {
                    const isSelected = editingLoginId === l.id;
                    const isTesting = testingLoginId === l.id;
                    const isCopied = copiedKey === `row:${l.id}`;
                    return (
                    <TableRow
                      key={l.id}
                      onClick={() => startEditLogin(l.id)}
                      className={cn(
                        'group h-11 cursor-pointer transition-colors duration-150 hover:bg-accent/70',
                        isSelected && inspectorOpen && 'bg-accent hover:bg-accent'
                      )}
                    >
                      <TableCell className="pl-5 font-medium">
                        <div className="flex items-center gap-2">
                          <span className={cn(isSelected && inspectorOpen && 'font-semibold')}>{l.label}</span>
                          {l.isBackup && (
                            <span className="rounded border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                              Backup
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">{l.username}</TableCell>
                      <TableCell className="font-mono text-xs">
                        <span className={cn(!isValidUpiVpa(l.upiId) && 'text-destructive')}>{l.upiId}</span>
                      </TableCell>
                      <TableCell className="font-mono text-xs tabular-nums">
                        <span className={cn(l.customerCount === MAX_CUSTOMERS_PER_LOGIN && 'text-success font-medium')}>
                          {l.customerCount}/{MAX_CUSTOMERS_PER_LOGIN}
                        </span>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground tabular-nums">
                        P{l.priority}
                      </TableCell>
                      <TableCell className="pr-5 text-right" onClick={(e) => e.stopPropagation()}>
                        <div
                          className={cn(
                            'flex items-center justify-end gap-1 transition-opacity',
                            isTesting || isCopied
                              ? 'opacity-100'
                              : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                          )}
                        >
                          <Button
                            variant="outline"
                            size="xs"
                            disabled={testingLoginId !== null}
                            onClick={() => void handleTestLogin(l.id)}
                            title={`Open Chromium and test login for ${l.username}`}
                          >
                            {isTesting ? (
                              <Loader2 data-icon="inline-start" className="animate-spin" />
                            ) : (
                              <Play data-icon="inline-start" />
                            )}
                            Test
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Copy password for ${l.label}`}
                            title="Copy password"
                            onClick={() => void handleCopyLoginPassword(`row:${l.id}`, l.id)}
                          >
                            {isCopied ? <Check className="text-success" /> : <Copy />}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Edit ${l.label}`}
                            onClick={() => startEditLogin(l.id)}
                          >
                            <Pencil />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Delete ${l.label}`}
                            onClick={() => {
                              if (editingLoginId === l.id) resetLoginForm();
                              void deleteLogin(l.id);
                            }}
                          >
                            <Trash2 className="text-destructive" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </div>
          </section>
        </ResizablePanel>

        {inspectorOpen && (
          <ResizableHandle
            withHandle
            className="cursor-col-resize transition-colors hover:bg-foreground/25"
          />
        )}

        {/* Right Full-Height Sticky Inspector / Fast Entry Pane */}
        {inspectorOpen && (
          <ResizablePanel
            id="roster-inspector"
            defaultSize="32%"
            minSize={320}
            maxSize="55%"
            className="flex min-h-0 min-w-0 flex-col"
          >
              <aside className="flex min-h-0 flex-1 flex-col bg-muted/15">
                {subView === 'customers' ? (
                  <form onSubmit={handleSaveCustomer} noValidate className="flex min-h-0 flex-1 flex-col">
                    <div className="flex h-11 shrink-0 items-center justify-between border-b px-5">
                      <h2 className="text-xs font-semibold tracking-tight text-foreground">
                        {editingCustomerId ? 'Edit Customer' : 'New Customer'}
                      </h2>
                      <div className="flex items-center gap-1">
                        {editingCustomerId && (
                          <Button variant="ghost" size="xs" type="button" onClick={resetCustomerForm}>
                            Reset
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          type="button"
                          aria-label="Close panel"
                          onClick={closeInspector}
                        >
                          <X />
                        </Button>
                      </div>
                    </div>

              <div className="flex-1 overflow-y-auto p-5">
                <FieldGroup className="gap-4">
                  <Field data-invalid={showNameError || undefined}>
                    <FieldLabel htmlFor="cust-name">Full name</FieldLabel>
                    <Input
                      ref={nameInputRef}
                      id="cust-name"
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      onBlur={() => setTouched((t) => ({ ...t, name: true }))}
                      placeholder="Aarav Sharma"
                      autoComplete="off"
                      aria-invalid={showNameError || undefined}
                    />
                    {showNameError && <FieldError>{fieldCheck.errors.fullName}</FieldError>}
                  </Field>

                  <div className="grid grid-cols-12 gap-3">
                    <Field className="col-span-4" data-invalid={showAgeError || undefined}>
                      <FieldLabel htmlFor="cust-age">Age</FieldLabel>
                      <Input
                        id="cust-age"
                        inputMode="numeric"
                        value={ageStr}
                        onChange={(e) => setAgeStr(e.target.value.replace(/\D/g, '').slice(0, 3))}
                        onBlur={() => setTouched((t) => ({ ...t, age: true }))}
                        placeholder="28"
                        className="tabular-nums"
                        aria-invalid={showAgeError || undefined}
                      />
                      {showAgeError && <FieldError>{fieldCheck.errors.age}</FieldError>}
                    </Field>

                    <Field className="col-span-8" data-invalid={showPhoneError || undefined}>
                      <FieldLabel htmlFor="cust-phone">Mobile (optional)</FieldLabel>
                      <Input
                        id="cust-phone"
                        inputMode="numeric"
                        value={phone}
                        onChange={(e) => setPhone(e.target.value.replace(/\D/g, '').slice(0, 10))}
                        placeholder="9876543210"
                        className="tabular-nums"
                        aria-invalid={showPhoneError || undefined}
                      />
                      {showPhoneError && <FieldError>{fieldCheck.errors.phone}</FieldError>}
                    </Field>
                  </div>

                  <Field>
                    <FieldLabel id="cust-gender-label">Gender</FieldLabel>
                    <ToggleGroup
                      aria-labelledby="cust-gender-label"
                      variant="outline"
                      spacing={0}
                      value={[gender]}
                      onValueChange={(vals) => {
                        const next = vals[0] as Gender | undefined;
                        if (next) setGender(next);
                      }}
                      className="w-full"
                    >
                      {GENDER_OPTIONS.map((opt) => (
                        <ToggleGroupItem key={opt.value} value={opt.value} className="h-9 flex-1 text-xs">
                          {opt.shortLabel} · {opt.label}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                  </Field>

                  <Field data-invalid={showAadhaarError || undefined}>
                    <FieldLabel htmlFor="cust-aadhaar">Aadhaar number</FieldLabel>
                    <InputGroup>
                      <InputGroupInput
                        id="cust-aadhaar"
                        inputMode="numeric"
                        value={aadhaarInput}
                        onChange={(e) => setAadhaarInput(formatAadhaar(e.target.value))}
                        onBlur={() => setTouched((t) => ({ ...t, aadhaar: true }))}
                        placeholder="2345 6789 0123"
                        className="font-mono tracking-wider tabular-nums"
                        aria-invalid={showAadhaarError || undefined}
                        autoComplete="off"
                      />
                      {aadhaarDigits.length > 0 && (
                        <InputGroupAddon align="inline-end">
                          {aadhaarCheck.valid ? (
                            <span
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-success"
                              title="Verhoeff checksum verified"
                            >
                              <Check className="size-3.5" />
                              Valid
                            </span>
                          ) : (
                            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                              {aadhaarDigits.length}/12
                            </span>
                          )}
                        </InputGroupAddon>
                      )}
                    </InputGroup>
                    {showAadhaarError && <FieldError>{fieldCheck.errors.idNumber}</FieldError>}
                  </Field>

                  <Field>
                    <FieldLabel>Login batch (max 4)</FieldLabel>
                    <Select
                      items={openLoginItems}
                      value={selectedLoginId}
                      onValueChange={(val) => setSelectedLoginId(val)}
                    >
                      <SelectTrigger className="h-9 w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent alignItemWithTrigger={false}>
                        <SelectGroup>
                          {openLoginItems.map((item) => (
                            <SelectItem key={item.value ?? '__unassigned'} value={item.value}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                </FieldGroup>
              </div>

              <div className="shrink-0 border-t bg-background p-4">
                <Button
                  type="submit"
                  disabled={submitting || !fieldCheck.valid}
                  className="h-9 w-full justify-between px-4"
                >
                  <span>{editingCustomerId ? 'Save Changes' : 'Add Customer'}</span>
                  <CornerDownLeft className="size-3.5 opacity-60" />
                </Button>
              </div>
            </form>
          ) : (
            <form onSubmit={handleSaveLogin} noValidate className="flex min-h-0 flex-1 flex-col">
              <div className="flex h-11 shrink-0 items-center justify-between border-b px-5">
                <h2 className="text-xs font-semibold tracking-tight text-foreground">
                  {editingLoginId ? 'Edit Login & UPI' : 'New Login & UPI'}
                </h2>
                <div className="flex items-center gap-1">
                  {editingLoginId && (
                    <Button variant="ghost" size="xs" type="button" onClick={resetLoginForm}>
                      Reset
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    type="button"
                    aria-label="Close panel"
                    onClick={closeInspector}
                  >
                    <X />
                  </Button>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-5">
                <FieldGroup className="gap-4">
                  <div className="grid grid-cols-12 gap-3">
                    <Field className="col-span-8">
                      <FieldLabel htmlFor="login-label">Batch label</FieldLabel>
                      <Input
                        ref={loginLabelRef}
                        id="login-label"
                        value={lLabel}
                        onChange={(e) => setLLabel(e.target.value)}
                        placeholder={`Batch-${String(logins.length + 1).padStart(2, '0')}`}
                      />
                    </Field>
                    <Field className="col-span-4">
                      <FieldLabel htmlFor="login-priority">Priority</FieldLabel>
                      <Input
                        id="login-priority"
                        inputMode="numeric"
                        value={lPriority}
                        onChange={(e) => setLPriority(e.target.value.replace(/\D/g, ''))}
                        className="tabular-nums"
                      />
                    </Field>
                  </div>

                  <Field>
                    <FieldLabel htmlFor="login-user">Username</FieldLabel>
                    <Input
                      id="login-user"
                      value={lUsername}
                      onChange={(e) => setLUsername(e.target.value)}
                      required
                    />
                  </Field>

                  <Field>
                    <FieldLabel htmlFor="login-pass">
                      Password{editingLoginId ? ' (optional to keep current)' : ''}
                    </FieldLabel>
                    <InputGroup>
                      <InputGroupInput
                        id="login-pass"
                        type={showLoginPassword ? 'text' : 'password'}
                        value={lPassword}
                        onChange={(e) => setLPassword(e.target.value)}
                        placeholder={editingLoginId ? 'Leave blank to keep existing' : ''}
                        required={!editingLoginId}
                      />
                      <InputGroupAddon align="inline-end">
                        <button
                          type="button"
                          aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                          title={showLoginPassword ? 'Hide password' : 'Show password'}
                          onClick={() => void handleToggleRevealLoginPassword()}
                          className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        >
                          {showLoginPassword ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                        </button>
                        <button
                          type="button"
                          aria-label="Copy password"
                          title="Copy password"
                          disabled={!lPassword && !editingLoginId}
                          onClick={() =>
                            void handleCopyLoginPassword('inspector', editingLoginId ?? undefined, lPassword)
                          }
                          className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                        >
                          {copiedKey === 'inspector' ? (
                            <Check className="size-3.5 text-success" />
                          ) : (
                            <Copy className="size-3.5" />
                          )}
                        </button>
                      </InputGroupAddon>
                    </InputGroup>
                  </Field>

                  <Field data-invalid={lUpi.length > 0 && !isValidUpiVpa(lUpi) ? true : undefined}>
                    <FieldLabel htmlFor="login-upi">Shared UPI ID</FieldLabel>
                    <Input
                      id="login-upi"
                      value={lUpi}
                      onChange={(e) => setLUpi(e.target.value)}
                      placeholder="customer01@okhdfcbank"
                      aria-invalid={lUpi.length > 0 && !isValidUpiVpa(lUpi) ? true : undefined}
                      required
                    />
                    {lUpi.length > 0 && !isValidUpiVpa(lUpi) && (
                      <FieldError>Enter a valid UPI VPA (e.g. name@okhdfcbank).</FieldError>
                    )}
                  </Field>

                  <Field orientation="horizontal">
                    <Checkbox
                      id="login-backup"
                      checked={lBackup}
                      onCheckedChange={(checked) => setLBackup(Boolean(checked))}
                    />
                    <FieldLabel htmlFor="login-backup" className="text-xs font-normal text-muted-foreground">
                      Reserve in backup failover pool
                    </FieldLabel>
                  </Field>
                </FieldGroup>
              </div>

              <div className="flex shrink-0 flex-col gap-2 border-t bg-background p-4">
                {editingLoginId && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={testingLoginId !== null}
                    onClick={() => void handleTestLogin(editingLoginId)}
                    className="h-9 w-full"
                  >
                    {testingLoginId === editingLoginId ? (
                      <Loader2 data-icon="inline-start" className="animate-spin" />
                    ) : (
                      <Play data-icon="inline-start" />
                    )}
                    Test Login in Browser
                  </Button>
                )}
                <Button type="submit" disabled={!loginFormValid} className="h-9 w-full justify-between px-4">
                  <span>{editingLoginId ? 'Save Changes' : 'Save Login Account'}</span>
                  <CornerDownLeft className="size-3.5 opacity-60" />
                </Button>
              </div>
            </form>
          )}
          </aside>
        </ResizablePanel>
        )}
      </ResizablePanelGroup>
    </div>
  );
}
