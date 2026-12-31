import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import {
  BarChart3,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  Download,
  FileSpreadsheet,
  List,
  Lock,
  LogOut,
  Moon,
  Pencil,
  Plus,
  PlusCircle,
  Printer,
  RotateCcw,
  Search,
  ShieldAlert,
  Sun,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  auth,
  AUTHORIZED_OWNER_EMAIL,
  db,
  googleProvider,
  handleFirestoreError,
  OperationType,
} from './firebase';

interface DemandEntry {
  id: string;
  name: string;
  qty: number;
  date: string; // YYYY-MM-DD
  note?: string;
  createdAtMs: number;
}

interface ShopProfile {
  name: string;
  location: string;
}

interface BackupPayload {
  entries: DemandEntry[];
  shop: ShopProfile;
}

type MobileTab = 'entry' | 'report' | 'logs';
type SortMode = 'newest' | 'qty-desc' | 'name-asc';
type ReportMode = 'monthly' | 'yearly';

const LEGACY_STORAGE_KEY = 'kazi_store_demand_tracker_v1';
const THEME_KEY = 'kazi_store_theme_v1';
const ENTRIES_COLLECTION = 'demandEntries';
const SETTINGS_COLLECTION = 'settings';
const SHOP_DOC_ID = 'shop';
const MAX_ENTRIES_FETCH = 500;

const DEFAULT_SHOP: ShopProfile = {
  name: 'কাজী স্টোর',
  location: 'আশুগঞ্জ, ব্রাহ্মণবাড়িয়া',
};

const BENGALI_MONTHS = [
  'জানুয়ারি',
  'ফেব্রুয়ারি',
  'মার্চ',
  'এপ্রিল',
  'মে',
  'জুন',
  'জুলাই',
  'আগস্ট',
  'সেপ্টেম্বর',
  'অক্টোবর',
  'নভেম্বর',
  'ডিসেম্বর',
];

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function getLocalToday(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getLocalMonth(): string {
  return getLocalToday().slice(0, 7);
}

function formatMonthBn(yyyyMm: string): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  if (!y || !m || m < 1 || m > 12) return yyyyMm;
  return `${BENGALI_MONTHS[m - 1]} ${y}`;
}

function formatDateShort(yyyyMmDd: string): string {
  const [y, m, d] = yyyyMmDd.split('-').map(Number);
  if (!y || !m || !d || m < 1 || m > 12) return yyyyMmDd;
  return `${d} ${BENGALI_MONTHS[m - 1]}`;
}

function shiftMonth(yyyyMm: string, delta: number): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  const dt = new Date(y, m - 1 + delta, 1);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
}

function shiftYear(yyyy: string, delta: number): string {
  const y = Number(yyyy) || new Date().getFullYear();
  return String(y + delta);
}

function daysInMonth(yyyyMm: string): number {
  const [y, m] = yyyyMm.split('-').map(Number);
  if (!y || !m) return 30;
  return new Date(y, m, 0).getDate();
}

function createValidId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/[^a-zA-Z0-9_-]/g, '');
  }
  return `e-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeId(raw: unknown): string {
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
    if (cleaned.length >= 1) return cleaned;
  }
  return createValidId();
}

function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').slice(0, 160);
}

function sanitizeNote(note: string | undefined): string | undefined {
  if (!note) return undefined;
  const trimmed = note.trim().slice(0, 300);
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeQty(qty: unknown): number {
  const n = Math.floor(Number(qty));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(9999, n);
}

function csvEscape(value: string | number): string {
  const s = String(value ?? '');
  if (s.includes('"') || s.includes(',') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function loadLegacyLocalEntries(): DemandEntry[] {
  try {
    const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { entries?: unknown[] };
    if (!Array.isArray(parsed.entries)) return [];
    return parsed.entries
      .filter((item): item is Record<string, unknown> => {
        if (!item || typeof item !== 'object') return false;
        const rec = item as Record<string, unknown>;
        return (
          typeof rec.name === 'string' &&
          rec.name.trim().length > 0 &&
          typeof rec.qty === 'number' &&
          rec.qty >= 1 &&
          typeof rec.date === 'string' &&
          DATE_REGEX.test(rec.date)
        );
      })
      .map((rec) => ({
        id: sanitizeId(rec.id),
        name: normalizeName(String(rec.name)),
        qty: sanitizeQty(rec.qty),
        date: String(rec.date),
        note: typeof rec.note === 'string' ? sanitizeNote(rec.note) : undefined,
        createdAtMs: typeof rec.createdAt === 'number' ? rec.createdAt : Date.now(),
      }));
  } catch {
    return [];
  }
}

function generateSampleEntries(month: string): DemandEntry[] {
  const todayStr = getLocalToday();
  const isCurrent = month === todayStr.slice(0, 7);
  const maxDay = isCurrent
    ? Math.min(Math.max(Number(todayStr.slice(8, 10)), 5), daysInMonth(month))
    : 20;

  const items: Array<{ name: string; qty: number; offset: number; note?: string }> = [
    { name: 'বিকাশ ক্যাশ আউট', qty: 9, offset: 0, note: 'সকালের ব্যস্ত সময়' },
    { name: 'মোবাইল রিচার্জ', qty: 12, offset: 0 },
    { name: 'নগদ লেনদেন', qty: 6, offset: 0 },
    { name: 'বিদ্যুৎ বিল', qty: 4, offset: 1, note: 'পল্লী বিদ্যুৎ' },
    { name: 'ফটোকপি ও প্রিন্ট', qty: 7, offset: 1 },
    { name: 'বিকাশ ক্যাশ ইন', qty: 8, offset: 1 },
    { name: 'ডাটা প্যাক', qty: 5, offset: 2 },
    { name: 'অনলাইন আবেদন', qty: 3, offset: 3 },
  ];

  const now = Date.now();
  return items.map((item, idx) => {
    const dayNum = Math.max(1, maxDay - (item.offset % maxDay));
    const date = `${month}-${String(dayNum).padStart(2, '0')}`;
    return {
      id: createValidId(),
      name: item.name,
      qty: item.qty,
      date,
      note: item.note,
      createdAtMs: now - idx * 60000,
    };
  });
}

function isUserAuthorizedOwner(u: User | null): boolean {
  if (!u || !u.email) return false;
  return (
    u.emailVerified === true &&
    u.email.toLowerCase() === AUTHORIZED_OWNER_EMAIL.toLowerCase()
  );
}

export default function App() {
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem(THEME_KEY) === 'dark';
    } catch {
      return false;
    }
  });

  // Auth gate state
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);

  const authorized = isUserAuthorizedOwner(user);
  const uid = authorized && user ? user.uid : null;

  // Firestore data state
  const [entries, setEntries] = useState<DemandEntry[]>([]);
  const [dataLoading, setDataLoading] = useState(false);
  const [shop, setShop] = useState<ShopProfile>(DEFAULT_SHOP);
  const [legacyEntries, setLegacyEntries] = useState<DemandEntry[]>(() =>
    loadLegacyLocalEntries()
  );
  const [migratingLegacy, setMigratingLegacy] = useState(false);

  // Navigation & period filter
  const [mobileTab, setMobileTab] = useState<MobileTab>('entry');
  const [reportMode, setReportMode] = useState<ReportMode>('monthly');
  const [selectedMonth, setSelectedMonth] = useState<string>(getLocalMonth);
  const [selectedYear, setSelectedYear] = useState<string>(() => getLocalToday().slice(0, 4));
  const [selectedDayFilter, setSelectedDayFilter] = useState<string | null>(null);

  // Entry form state
  const [productName, setProductName] = useState('');
  const [entryDate, setEntryDate] = useState<string>(getLocalToday);
  const [entryNote, setEntryNote] = useState('');
  const [savingEntry, setSavingEntry] = useState(false);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [activeSuggestionIdx, setActiveSuggestionIdx] = useState(-1);
  const [formError, setFormError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const suggestionBoxRef = useRef<HTMLDivElement>(null);

  // Leaderboard & logs controls
  const [showAllLeaderboard, setShowAllLeaderboard] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('newest');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Modals
  const [editingEntry, setEditingEntry] = useState<DemandEntry | null>(null);
  const [editName, setEditName] = useState('');
  const [editQty, setEditQty] = useState(1);
  const [editDate, setEditDate] = useState('');
  const [editNote, setEditNote] = useState('');

  const [copyModalText, setCopyModalText] = useState<string | null>(null);
  const [dataModalOpen, setDataModalOpen] = useState(false);
  const [pendingImport, setPendingImport] = useState<BackupPayload | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [shopNameDraft, setShopNameDraft] = useState(shop.name);
  const [shopLocationDraft, setShopLocationDraft] = useState(shop.location);
  const [busyAction, setBusyAction] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Toast feedback
  const [toast, setToast] = useState<{
    message: string;
    undoAction?: () => void;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = (message: string, undoAction?: () => void) => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    setToast({ message, undoAction });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 4000);
  };

  // Apply dark mode class on <html>
  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      localStorage.setItem(THEME_KEY, darkMode ? 'dark' : 'light');
    } catch {
      // ignore storage errors
    }
  }, [darkMode]);

  // Listen to Firebase Auth state
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
      setAuthError(null);
      if (!isUserAuthorizedOwner(nextUser)) {
        setEntries([]);
        setShop(DEFAULT_SHOP);
      }
    });
    return unsubscribe;
  }, []);

  // Load Firestore shop profile once when authorized owner signs in
  useEffect(() => {
    if (!authReady || !uid) return;
    let active = true;
    const loadShop = async () => {
      const path = `${SETTINGS_COLLECTION}/${SHOP_DOC_ID}`;
      try {
        const snap = await getDoc(doc(db, SETTINGS_COLLECTION, SHOP_DOC_ID));
        if (!active) return;
        if (snap.exists()) {
          const data = snap.data();
          if (typeof data.name === 'string' && data.name.trim()) {
            setShop({
              name: data.name.trim(),
              location: typeof data.location === 'string' ? data.location.trim() : '',
            });
          }
        }
      } catch (error) {
        if (error instanceof Error && error.message.toLowerCase().includes('permission')) {
          handleFirestoreError(error, OperationType.GET, path);
        } else {
          console.error('Failed to load shop settings:', error);
        }
      }
    };
    void loadShop();
    return () => {
      active = false;
    };
  }, [authReady, uid]);

  // Subscribe to authorized owner's demandEntries in real time (bounded)
  useEffect(() => {
    if (!authReady || !uid) return;
    setDataLoading(true);
    const liveQuery = query(
      collection(db, ENTRIES_COLLECTION),
      where('ownerId', '==', uid),
      limit(MAX_ENTRIES_FETCH)
    );
    const unsubscribe = onSnapshot(
      liveQuery,
      (snapshot) => {
        const loaded: DemandEntry[] = snapshot.docs.map((d) => {
          const data = d.data();
          const ts = data.createdAt as Timestamp | null | undefined;
          const createdAtMs =
            ts && typeof ts.toMillis === 'function' ? ts.toMillis() : Date.now();
          return {
            id: d.id,
            name: typeof data.name === 'string' ? data.name : '',
            qty: sanitizeQty(data.qty),
            date: typeof data.date === 'string' ? data.date : getLocalToday(),
            note: typeof data.note === 'string' && data.note.trim() ? data.note : undefined,
            createdAtMs,
          };
        });
        loaded.sort((a, b) => {
          if (b.date !== a.date) return b.date.localeCompare(a.date);
          return b.createdAtMs - a.createdAtMs;
        });
        setEntries(loaded);
        setDataLoading(false);
      },
      (error) => {
        setDataLoading(false);
        handleFirestoreError(error, OperationType.LIST, ENTRIES_COLLECTION);
      }
    );
    return unsubscribe;
  }, [authReady, uid]);

  // Close autocomplete on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        suggestionBoxRef.current &&
        !suggestionBoxRef.current.contains(target) &&
        nameInputRef.current &&
        !nameInputRef.current.contains(target)
      ) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // Reset day filter when switching period or report mode
  useEffect(() => {
    setSelectedDayFilter(null);
    setShowAllLeaderboard(false);
  }, [reportMode, selectedMonth, selectedYear]);

  // Cleanup toast timer
  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Auth Handlers
  const handleGoogleSignIn = async () => {
    setAuthError(null);
    setSigningIn(true);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code)
          : '';
      if (code === 'auth/popup-closed-by-user') {
        setAuthError('লগইন পপআপ বন্ধ করা হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।');
      } else if (code === 'auth/popup-blocked') {
        setAuthError('ব্রাউজার পপআপ ব্লক করেছে। পপআপ অনুমতি দিয়ে আবার চেষ্টা করুন।');
      } else if (code === 'auth/unauthorized-domain') {
        setAuthError(
          `এই ডোমেইনটি (${window.location.hostname}) Firebase-এ অনুমোদিত নয়। Firebase Console → Authentication → Settings → Authorized domains-এ এই ডোমেইনটি যোগ করুন।`
        );
      } else {
        setAuthError('লগইন করা যায়নি। অনুগ্রহ করে আবার চেষ্টা করুন।');
      }
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    try {
      await signOut(auth);
      setDataModalOpen(false);
      setEditingEntry(null);
      setConfirmDeleteId(null);
      setToast(null);
    } catch (error) {
      console.error('Sign out failed:', error);
    }
  };

  // Autocomplete suggestion pool (only previously logged item names ranked by frequency)
  const suggestionPool = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of entries) {
      const k = normalizeName(e.name);
      counts.set(k, (counts.get(k) ?? 0) + e.qty);
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([name]) => name);
  }, [entries]);

  const filteredSuggestions = useMemo(() => {
    const q = productName.trim().toLowerCase();
    if (!q) return [];
    return suggestionPool
      .filter((s) => s.toLowerCase().includes(q) && s.toLowerCase() !== q)
      .slice(0, 6);
  }, [productName, suggestionPool]);

  // Active report period (Monthly or Yearly)
  const periodPrefix = reportMode === 'monthly' ? selectedMonth : selectedYear;
  const periodLabel =
    reportMode === 'monthly' ? formatMonthBn(selectedMonth) : `${selectedYear} সাল`;

  const periodEntries = useMemo(
    () => entries.filter((e) => e.date.startsWith(periodPrefix)),
    [entries, periodPrefix]
  );

  // KPIs, Leaderboard & Yearly Month Breakdown
  const analytics = useMemo(() => {
    const totalVisits = periodEntries.reduce((sum, e) => sum + e.qty, 0);
    const productMap = new Map<string, { name: string; count: number; entriesCount: number }>();
    const activeDaysSet = new Set<string>();
    const monthTotals = Array.from({ length: 12 }, () => 0);

    for (const e of periodEntries) {
      const clean = normalizeName(e.name);
      const key = clean.toLowerCase();
      const prev = productMap.get(key);
      if (prev) {
        prev.count += e.qty;
        prev.entriesCount += 1;
      } else {
        productMap.set(key, { name: clean, count: e.qty, entriesCount: 1 });
      }
      activeDaysSet.add(e.date);
      const mIdx = Number(e.date.slice(5, 7)) - 1;
      if (mIdx >= 0 && mIdx < 12) {
        monthTotals[mIdx] += e.qty;
      }
    }

    const leaderboard = Array.from(productMap.values())
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'bn'))
      .map((item, idx) => ({
        ...item,
        rank: idx + 1,
        share: totalVisits > 0 ? (item.count / totalVisits) * 100 : 0,
      }));

    const uniqueProducts = leaderboard.length;
    const activeDays = activeDaysSet.size;
    const avgDaily = activeDays > 0 ? totalVisits / activeDays : 0;
    const topProduct = leaderboard[0] ?? null;

    const monthlyBreakdown = BENGALI_MONTHS.map((monthName, idx) => {
      const monthKey = `${selectedYear}-${String(idx + 1).padStart(2, '0')}`;
      const count = monthTotals[idx];
      return {
        monthKey,
        monthName,
        count,
        share: totalVisits > 0 ? (count / totalVisits) * 100 : 0,
      };
    });
    const maxMonthCount = monthlyBreakdown.reduce((m, d) => Math.max(m, d.count), 0);

    return {
      totalVisits,
      uniqueProducts,
      activeDays,
      avgDaily,
      topProduct,
      leaderboard,
      monthlyBreakdown,
      maxMonthCount,
    };
  }, [periodEntries, selectedYear]);

  // Visible Recent Logs list
  const visibleLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = periodEntries.filter((e) => {
      if (selectedDayFilter && e.date !== selectedDayFilter) return false;
      if (!q) return true;
      return (
        e.name.toLowerCase().includes(q) ||
        (e.note && e.note.toLowerCase().includes(q)) ||
        e.date.includes(q)
      );
    });

    const sorted = [...list];
    if (sortMode === 'newest') {
      sorted.sort((a, b) => {
        if (b.date !== a.date) return b.date.localeCompare(a.date);
        return b.createdAtMs - a.createdAtMs;
      });
    } else if (sortMode === 'qty-desc') {
      sorted.sort((a, b) => b.qty - a.qty || b.createdAtMs - a.createdAtMs);
    } else {
      sorted.sort((a, b) => a.name.localeCompare(b.name, 'bn') || b.createdAtMs - a.createdAtMs);
    }
    return sorted;
  }, [periodEntries, searchQuery, selectedDayFilter, sortMode]);

  const visibleLeaderboard = showAllLeaderboard
    ? analytics.leaderboard
    : analytics.leaderboard.slice(0, 8);

  // Firestore CRUD Actions
  const createEntryInDb = async (
    nameRaw: string,
    qtyRaw: number,
    dateStr: string,
    noteRaw?: string,
    forcedId?: string
  ): Promise<string | null> => {
    if (!uid) return null;
    const cleanName = normalizeName(nameRaw);
    const cleanQty = sanitizeQty(qtyRaw);
    const cleanDate = DATE_REGEX.test(dateStr) ? dateStr : getLocalToday();
    const cleanNote = sanitizeNote(noteRaw);
    if (!cleanName) return null;

    const id = forcedId ? sanitizeId(forcedId) : createValidId();
    const path = `${ENTRIES_COLLECTION}/${id}`;
    const payload: Record<string, unknown> = {
      ownerId: uid,
      name: cleanName,
      qty: cleanQty,
      date: cleanDate,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (cleanNote !== undefined) {
      payload.note = cleanNote;
    }

    try {
      await setDoc(doc(db, ENTRIES_COLLECTION, id), payload);
      const entryMonth = cleanDate.slice(0, 7);
      if (reportMode === 'monthly' && entryMonth !== selectedMonth) {
        setSelectedMonth(entryMonth);
      } else if (reportMode === 'yearly' && cleanDate.slice(0, 4) !== selectedYear) {
        setSelectedYear(cleanDate.slice(0, 4));
      }
      return id;
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, path);
    }
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingEntry) return;
    const clean = normalizeName(productName);
    if (!clean) {
      setFormError('অনুগ্রহ করে প্রোডাক্ট বা সার্ভিসের নাম লিখুন।');
      nameInputRef.current?.focus();
      return;
    }
    setFormError(null);
    setSavingEntry(true);
    try {
      const id = await createEntryInDb(clean, 1, entryDate, entryNote);
      setProductName('');
      setEntryNote('');
      setShowSuggestions(false);
      setActiveSuggestionIdx(-1);
      if (id) {
        showToast(`যোগ হয়েছে: ${clean} (+1)`, () => {
          void deleteEntryById(id, true);
        });
      }
    } finally {
      setSavingEntry(false);
    }
  };

  const handleIncrementRow = async (entry: DemandEntry) => {
    if (!uid) return;
    const nextQty = sanitizeQty(entry.qty + 1);
    const path = `${ENTRIES_COLLECTION}/${entry.id}`;
    try {
      await updateDoc(doc(db, ENTRIES_COLLECTION, entry.id), {
        qty: nextQty,
        updatedAt: serverTimestamp(),
      });
      showToast(`${entry.name}: +1 বাড়ানো হয়েছে`, () => {
        void (async () => {
          try {
            await updateDoc(doc(db, ENTRIES_COLLECTION, entry.id), {
              qty: sanitizeQty(entry.qty),
              updatedAt: serverTimestamp(),
            });
          } catch (err) {
            handleFirestoreError(err, OperationType.UPDATE, path);
          }
        })();
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  };

  const handleQuickAddByName = async (name: string) => {
    const today = getLocalToday();
    const targetDate = today.startsWith(periodPrefix)
      ? today
      : reportMode === 'monthly'
      ? `${selectedMonth}-${String(Math.min(daysInMonth(selectedMonth), 15)).padStart(2, '0')}`
      : `${selectedYear}-01-15`;
    const id = await createEntryInDb(name, 1, targetDate);
    if (id) {
      showToast(`যোগ হয়েছে: ${name} (+1)`, () => {
        void deleteEntryById(id, true);
      });
    }
  };

  const deleteEntryById = async (id: string, silent = false) => {
    if (!uid) return;
    const path = `${ENTRIES_COLLECTION}/${id}`;
    try {
      await deleteDoc(doc(db, ENTRIES_COLLECTION, id));
      if (!silent) {
        showToast('এন্ট্রি মুছে ফেলা হয়েছে।');
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, path);
    }
  };

  const handleDeleteEntry = async (entry: DemandEntry) => {
    setConfirmDeleteId(null);
    await deleteEntryById(entry.id, true);
    showToast(`মুছে ফেলা হয়েছে: ${entry.name}`, () => {
      void createEntryInDb(entry.name, entry.qty, entry.date, entry.note, entry.id);
    });
  };

  const openEditModal = (entry: DemandEntry) => {
    setEditingEntry(entry);
    setEditName(entry.name);
    setEditQty(entry.qty);
    setEditDate(entry.date);
    setEditNote(entry.note ?? '');
  };

  const saveEditModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingEntry || !uid) return;
    const clean = normalizeName(editName);
    if (!clean) return;
    const cleanDate = DATE_REGEX.test(editDate) ? editDate : editingEntry.date;
    const cleanQty = sanitizeQty(editQty);
    const cleanNote = sanitizeNote(editNote);
    const path = `${ENTRIES_COLLECTION}/${editingEntry.id}`;
    try {
      await updateDoc(doc(db, ENTRIES_COLLECTION, editingEntry.id), {
        name: clean,
        qty: cleanQty,
        date: cleanDate,
        note: cleanNote !== undefined ? cleanNote : deleteField(),
        updatedAt: serverTimestamp(),
      });
      setEditingEntry(null);
      showToast(`আপডেট করা হয়েছে: ${clean}`);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  };

  const handleLoadSampleData = async () => {
    if (!uid || busyAction) return;
    setBusyAction(true);
    const samples = generateSampleEntries(selectedMonth);
    try {
      const batch = writeBatch(db);
      for (const s of samples) {
        const ref = doc(db, ENTRIES_COLLECTION, s.id);
        const payload: Record<string, unknown> = {
          ownerId: uid,
          name: s.name,
          qty: s.qty,
          date: s.date,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        if (s.note) payload.note = s.note;
        batch.set(ref, payload);
      }
      await batch.commit();
      showToast(`${formatMonthBn(selectedMonth)}-এর নমুনা ডেটা যোগ করা হয়েছে।`);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, ENTRIES_COLLECTION);
    } finally {
      setBusyAction(false);
    }
  };

  const handleMigrateLegacyEntries = async () => {
    if (!uid || legacyEntries.length === 0 || migratingLegacy) return;
    setMigratingLegacy(true);
    try {
      const existingIds = new Set(entries.map((e) => e.id));
      const toUpload = legacyEntries.filter((e) => !existingIds.has(e.id));
      const chunkSize = 400;
      for (let i = 0; i < toUpload.length; i += chunkSize) {
        const chunk = toUpload.slice(i, i + chunkSize);
        const batch = writeBatch(db);
        for (const item of chunk) {
          const ref = doc(db, ENTRIES_COLLECTION, item.id);
          const payload: Record<string, unknown> = {
            ownerId: uid,
            name: normalizeName(item.name),
            qty: sanitizeQty(item.qty),
            date: item.date,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          };
          const cleanNote = sanitizeNote(item.note);
          if (cleanNote !== undefined) payload.note = cleanNote;
          batch.set(ref, payload);
        }
        await batch.commit();
      }
      try {
        localStorage.removeItem(LEGACY_STORAGE_KEY);
      } catch {
        // ignore storage errors
      }
      setLegacyEntries([]);
      showToast(`${toUpload.length}টি লোকাল এন্ট্রি ক্লাউডে সংরক্ষিত হয়েছে।`);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, ENTRIES_COLLECTION);
    } finally {
      setMigratingLegacy(false);
    }
  };

  const dismissLegacyBanner = () => {
    try {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
    setLegacyEntries([]);
  };

  // Formatted WhatsApp / Telegram report
  const buildTextReport = (): string => {
    const titlePrefix = reportMode === 'monthly' ? 'মাসিক' : 'বার্ষিক';
    const lines: string[] = [
      `${shop.name} — ${titlePrefix} ডিমান্ড রিপোর্ট`,
      `ঠিকানা: ${shop.location}`,
      `${reportMode === 'monthly' ? 'মাস' : 'বছর'}: ${periodLabel}`,
      '------------------------',
      `• মোট কাস্টমার / রিকোয়েস্ট: ${analytics.totalVisits}`,
      `• মোট প্রোডাক্ট / সার্ভিস: ${analytics.uniqueProducts}`,
      `• দৈনিক গড় চাহিদা: ${analytics.avgDaily.toFixed(1)} (${analytics.activeDays} দিন)`,
    ];

    if (analytics.topProduct) {
      lines.push(
        `• শীর্ষ পণ্য: ${analytics.topProduct.name} (${analytics.topProduct.count} বার, ${analytics.topProduct.share.toFixed(1)}%)`
      );
    }

    lines.push('', 'চাহিদা তালিকা:');
    if (analytics.leaderboard.length === 0) {
      lines.push(
        reportMode === 'monthly' ? '(এই মাসে কোনো এন্ট্রি নেই)' : '(এই বছরে কোনো এন্ট্রি নেই)'
      );
    } else {
      analytics.leaderboard.forEach((item) => {
        lines.push(`${item.rank}. ${item.name} — ${item.count} (${item.share.toFixed(1)}%)`);
      });
    }

    if (reportMode === 'yearly' && analytics.totalVisits > 0) {
      lines.push('', 'মাসভিত্তিক সারাংশ:');
      analytics.monthlyBreakdown.forEach((m) => {
        if (m.count > 0) {
          lines.push(`• ${m.monthName}: ${m.count} (${m.share.toFixed(1)}%)`);
        }
      });
    }
    return lines.join('\n');
  };

  const handleCopyReport = async () => {
    const report = buildTextReport();
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(report);
        showToast('রিপোর্ট কপি হয়েছে — WhatsApp বা Telegram-এ পেস্ট করুন।');
      } else {
        setCopyModalText(report);
      }
    } catch {
      setCopyModalText(report);
    }
  };

  const handleExportCSV = () => {
    const header = ['তারিখ', 'প্রোডাক্ট / সার্ভিস', 'সংখ্যা', 'কোম্পানি'];
    const rows = [...periodEntries]
      .sort((a, b) => a.date.localeCompare(b.date) || a.createdAtMs - b.createdAtMs)
      .map((e) => [e.date, e.name, e.qty, e.note ?? '']);

    const summaryHeader = ['', '', '', ''];
    const summaryTitle = [
      reportMode === 'monthly' ? '--- মাসিক সারাংশ ---' : '--- বার্ষিক সারাংশ ---',
      periodLabel,
      '',
      '',
    ];
    const summaryCols = ['র‍্যাংক', 'প্রোডাক্ট / সার্ভিস', 'মোট সংখ্যা', 'শতকরা হার (%)'];
    const summaryRows = analytics.leaderboard.map((item) => [
      item.rank,
      item.name,
      item.count,
      item.share.toFixed(1),
    ]);

    const allLines = [header, ...rows, summaryHeader, summaryTitle, summaryCols, ...summaryRows]
      .map((row) => row.map(csvEscape).join(','))
      .join('\r\n');

    const blob = new Blob(['\uFEFF' + allLines], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `demand-report-${periodPrefix}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast(`CSV ডাউনলোড হয়েছে: demand-report-${periodPrefix}.csv`);
  };

  const handleExportJSON = () => {
    const payload: BackupPayload = { entries, shop };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `kazi-store-backup-${getLocalToday()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('ব্যাকআপ JSON ফাইল ডাউনলোড হয়েছে।');
  };

  const handleImportFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportError(null);
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result)) as Partial<{
          entries: unknown[];
          shop: ShopProfile;
        }>;
        const importedEntries = Array.isArray(parsed.entries)
          ? parsed.entries
              .filter((item): item is Record<string, unknown> => {
                if (!item || typeof item !== 'object') return false;
                const rec = item as Record<string, unknown>;
                return (
                  typeof rec.name === 'string' &&
                  rec.name.trim().length > 0 &&
                  typeof rec.qty === 'number' &&
                  rec.qty >= 1 &&
                  typeof rec.date === 'string' &&
                  DATE_REGEX.test(rec.date)
                );
              })
              .map((rec) => ({
                id: sanitizeId(rec.id),
                name: normalizeName(String(rec.name)),
                qty: sanitizeQty(rec.qty),
                date: String(rec.date),
                note: typeof rec.note === 'string' ? sanitizeNote(rec.note) : undefined,
                createdAtMs:
                  typeof rec.createdAtMs === 'number'
                    ? rec.createdAtMs
                    : typeof rec.createdAt === 'number'
                    ? rec.createdAt
                    : Date.now(),
              }))
          : [];
        if (importedEntries.length === 0) {
          setImportError('সঠিক ব্যাকআপ JSON ফাইল নির্বাচন করুন।');
          return;
        }
        const importedShop: ShopProfile =
          parsed.shop && typeof parsed.shop.name === 'string' && parsed.shop.name.trim()
            ? {
                name: parsed.shop.name.trim().slice(0, 120),
                location:
                  typeof parsed.shop.location === 'string'
                    ? parsed.shop.location.trim().slice(0, 200)
                    : '',
              }
            : shop;
        setPendingImport({ entries: importedEntries, shop: importedShop });
      } catch {
        setImportError('ফাইলটি পড়া যায়নি। সঠিক JSON ফাইল দিন।');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const applyImport = async (mode: 'merge' | 'replace') => {
    if (!pendingImport || !uid || busyAction) return;
    setBusyAction(true);
    try {
      const existingIds = new Set(entries.map((e) => e.id));
      const chunkSize = 400;

      if (mode === 'replace') {
        for (let i = 0; i < entries.length; i += chunkSize) {
          const batch = writeBatch(db);
          for (const item of entries.slice(i, i + chunkSize)) {
            batch.delete(doc(db, ENTRIES_COLLECTION, item.id));
          }
          await batch.commit();
        }
      }

      const toAdd =
        mode === 'replace'
          ? pendingImport.entries
          : pendingImport.entries.filter((e) => !existingIds.has(e.id));

      for (let i = 0; i < toAdd.length; i += chunkSize) {
        const batch = writeBatch(db);
        for (const item of toAdd.slice(i, i + chunkSize)) {
          const payload: Record<string, unknown> = {
            ownerId: uid,
            name: normalizeName(item.name),
            qty: sanitizeQty(item.qty),
            date: item.date,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          };
          const cleanNote = sanitizeNote(item.note);
          if (cleanNote !== undefined) payload.note = cleanNote;
          batch.set(doc(db, ENTRIES_COLLECTION, item.id), payload);
        }
        await batch.commit();
      }

      if (mode === 'replace') {
        await setDoc(doc(db, SETTINGS_COLLECTION, SHOP_DOC_ID), {
          ownerId: uid,
          name: pendingImport.shop.name.slice(0, 120),
          location: pendingImport.shop.location.slice(0, 200),
          updatedAt: serverTimestamp(),
        });
        setShop(pendingImport.shop);
      }

      showToast(
        mode === 'replace'
          ? `প্রতিস্থাপন সফল: ${toAdd.length}টি এন্ট্রি লোড হয়েছে।`
          : `মার্জ সফল: ${toAdd.length}টি নতুন এন্ট্রি যোগ হয়েছে।`
      );
      setPendingImport(null);
      setDataModalOpen(false);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, ENTRIES_COLLECTION);
    } finally {
      setBusyAction(false);
    }
  };

  const handleClearAllEntries = async () => {
    if (!uid || entries.length === 0 || busyAction) return;
    setBusyAction(true);
    try {
      const chunkSize = 400;
      for (let i = 0; i < entries.length; i += chunkSize) {
        const batch = writeBatch(db);
        for (const item of entries.slice(i, i + chunkSize)) {
          batch.delete(doc(db, ENTRIES_COLLECTION, item.id));
        }
        await batch.commit();
      }
      setConfirmClearAll(false);
      setDataModalOpen(false);
      showToast('সব এন্ট্রি মুছে ফেলা হয়েছে।');
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, ENTRIES_COLLECTION);
    } finally {
      setBusyAction(false);
    }
  };

  const handleSaveShopProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!uid) return;
    const cleanName = shopNameDraft.trim().slice(0, 120);
    const cleanLocation = shopLocationDraft.trim().slice(0, 200);
    if (!cleanName) return;
    const path = `${SETTINGS_COLLECTION}/${SHOP_DOC_ID}`;
    try {
      await setDoc(doc(db, SETTINGS_COLLECTION, SHOP_DOC_ID), {
        ownerId: uid,
        name: cleanName,
        location: cleanLocation,
        updatedAt: serverTimestamp(),
      });
      setShop({ name: cleanName, location: cleanLocation });
      showToast('দোকানের তথ্য সংরক্ষিত হয়েছে।');
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  };

  const openDataModal = () => {
    setShopNameDraft(shop.name);
    setShopLocationDraft(shop.location);
    setImportError(null);
    setPendingImport(null);
    setConfirmClearAll(false);
    setDataModalOpen(true);
  };

  const scrollToSection = (id: string, tab: MobileTab) => {
    setMobileTab(tab);
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  // --- Shared Top Bar for unauthenticated/denied states ---
  const renderPublicHeader = () => (
    <header className="h-14 border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-950">
      <div className="mx-auto flex h-full max-w-7xl items-center justify-between gap-8 px-4 sm:px-6 lg:px-8">
        <span className="text-lg font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap shrink-0">
          {DEFAULT_SHOP.name}
        </span>
        <button
          type="button"
          onClick={() => setDarkMode((prev) => !prev)}
          aria-label={darkMode ? 'লাইট মোড চালু করুন' : 'ডার্ক মোড চালু করুন'}
          className="inline-flex min-h-[36px] items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          {darkMode ? (
            <Sun className="h-4 w-4 text-amber-400" />
          ) : (
            <Moon className="h-4 w-4 text-slate-600" />
          )}
          <span>{darkMode ? 'লাইট মোড' : 'ডার্ক মোড'}</span>
        </button>
      </div>
    </header>
  );

  // --- Auth Loading Gate ---
  if (!authReady) {
    return (
      <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
        {renderPublicHeader()}
        <main className="flex min-h-[calc(100vh-3.5rem)] items-center justify-center p-4">
          <div className="text-center">
            <div className="mx-auto h-7 w-7 animate-spin rounded-full border-2 border-slate-300 border-t-teal-700 dark:border-slate-700 dark:border-t-teal-400" />
            <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">
              অ্যাকাউন্ট যাচাই হচ্ছে...
            </p>
          </div>
        </main>
      </div>
    );
  }

  // --- Unauthenticated Lock Screen ---
  if (!user) {
    return (
      <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 transition-colors duration-200">
        {renderPublicHeader()}
        <main className="flex min-h-[calc(100vh-3.5rem)] items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-7 text-center dark:border-slate-800 dark:bg-slate-900">
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-teal-50 text-teal-700 dark:bg-teal-900/30 dark:text-teal-400">
              <Lock className="h-6 w-6" />
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white text-balance">
              প্রোডাক্ট ও কাস্টমার ডিমান্ড রিপোর্ট
            </h1>
            <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400">
              {DEFAULT_SHOP.name} · {DEFAULT_SHOP.location}
            </p>
            <p className="mt-5 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              এই রিপোর্ট এবং সকল তথ্য সংরক্ষিত। শুধুমাত্র অনুমোদিত অ্যাকাউন্টধারী লগইন করে দেখতে ও পরিচালনা করতে পারবেন।
            </p>

            {authError && (
              <p className="mt-4 rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700 dark:bg-rose-950/60 dark:text-rose-300">
                {authError}
              </p>
            )}

            <button
              type="button"
              disabled={signingIn}
              onClick={handleGoogleSignIn}
              className="mt-6 flex min-h-[46px] w-full items-center justify-center gap-2.5 rounded-lg bg-teal-700 px-4 py-2.5 text-base font-semibold text-white hover:bg-teal-800 disabled:opacity-60 dark:bg-teal-600 dark:hover:bg-teal-500 transition-colors cursor-pointer"
            >
              <span>{signingIn ? 'লগইন হচ্ছে...' : 'Google দিয়ে লগইন করুন'}</span>
            </button>
          </div>
        </main>
      </div>
    );
  }

  // --- Unauthorized Account Screen ---
  if (!authorized) {
    return (
      <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 transition-colors duration-200">
        {renderPublicHeader()}
        <main className="flex min-h-[calc(100vh-3.5rem)] items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-7 text-center dark:border-slate-800 dark:bg-slate-900">
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-rose-50 text-rose-600 dark:bg-rose-950/60 dark:text-rose-400">
              <ShieldAlert className="h-6 w-6" />
            </div>
            <h1 className="text-xl font-bold text-slate-900 dark:text-white">
              প্রবেশাধিকার নেই
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              আপনি <strong className="font-num text-slate-900 dark:text-white">{user.email}</strong> অ্যাকাউন্ট দিয়ে লগইন করেছেন। এই রিপোর্ট শুধুমাত্র অনুমোদিত মালিক অ্যাকাউন্টের জন্য সংরক্ষিত।
            </p>
            <button
              type="button"
              onClick={handleSignOut}
              className="mt-6 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer"
            >
              <LogOut className="h-4 w-4" />
              <span>লগআউট করে অন্য অ্যাকাউন্ট দিন</span>
            </button>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 transition-colors duration-200 pb-20 md:pb-12">
      {/* Top Bar — Strict 3-zone contract */}
      <header className="no-print sticky top-0 z-30 h-12 md:h-14 border-b border-slate-200 bg-white/95 backdrop-blur-md dark:border-slate-800 dark:bg-slate-950/95">
        <div className="mx-auto flex h-full max-w-7xl items-center justify-between gap-8 px-4 sm:px-6 lg:px-8">
          {/* Zone 1: Single text element wordmark */}
          <a
            href="#top"
            className="text-lg font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap shrink-0"
          >
            {shop.name}
          </a>

          {/* Zone 2: Concise single-line nav links */}
          <nav
            aria-label="প্রধান নেভিগেশন"
            className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600 dark:text-slate-400"
          >
            <button
              type="button"
              onClick={() => scrollToSection('entry-section', 'entry')}
              className="hover:text-teal-700 dark:hover:text-teal-400 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              নতুন এন্ট্রি
            </button>
            <button
              type="button"
              onClick={() => scrollToSection('report-section', 'report')}
              className="hover:text-teal-700 dark:hover:text-teal-400 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              রিপোর্ট
            </button>
            <button
              type="button"
              onClick={() => scrollToSection('logs-section', 'logs')}
              className="hover:text-teal-700 dark:hover:text-teal-400 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              সাম্প্রতিক তালিকা
            </button>
          </nav>

          {/* Zone 3: Theme toggle + Sign out */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setDarkMode((prev) => !prev)}
              aria-label={darkMode ? 'লাইট মোড চালু করুন' : 'ডার্ক মোড চালু করুন'}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {darkMode ? (
                <Sun className="h-4 w-4 text-amber-400" />
              ) : (
                <Moon className="h-4 w-4 text-slate-600" />
              )}
              <span className="hidden sm:inline">{darkMode ? 'লাইট মোড' : 'ডার্ক মোড'}</span>
            </button>

            <button
              type="button"
              onClick={handleSignOut}
              aria-label="লগআউট করুন"
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogOut className="h-4 w-4" />
              <span className="hidden sm:inline">লগআউট</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main id="top" className="mx-auto max-w-7xl px-4 pt-6 sm:px-6 lg:px-8">
        {/* Print-only formal report header */}
        <div className="print-only hidden mb-6 border-b border-slate-300 pb-4">
          <div className="flex items-end justify-between gap-4">
            <div>
              <h1 className="text-2xl font-bold text-slate-900">{shop.name}</h1>
              {shop.location && <p className="text-sm text-slate-600">{shop.location}</p>}
              <p className="mt-1 text-base font-semibold text-slate-800">
                প্রোডাক্ট ও কাস্টমার ডিমান্ড রিপোর্ট
              </p>
            </div>
            <div className="text-right text-sm text-slate-600">
              <p className="font-semibold text-slate-900">
                {reportMode === 'monthly' ? 'মাসিক রিপোর্ট' : 'বার্ষিক রিপোর্ট'} · {periodLabel}
              </p>
              <p className="font-num text-xs">Print Date: {getLocalToday()}</p>
            </div>
          </div>
        </div>

        {/* Optional one-time local data migration prompt */}
        {legacyEntries.length > 0 && (
          <div className="no-print mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-teal-200 bg-teal-50/80 px-4 py-3 text-sm text-teal-900 dark:border-teal-900/60 dark:bg-teal-950/40 dark:text-teal-100">
            <span>
              আগের ব্রাউজার স্টোরেজে{' '}
              <strong className="font-num">{legacyEntries.length}</strong>টি এন্ট্রি আছে। আপনি কি এগুলো ক্লাউড অ্যাকাউন্টে স্থানান্তর করতে চান?
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={migratingLegacy}
                onClick={handleMigrateLegacyEntries}
                className="min-h-[36px] rounded-lg bg-teal-700 px-3.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60 cursor-pointer"
              >
                {migratingLegacy ? 'স্থানান্তর হচ্ছে...' : 'ক্লাউডে নিন'}
              </button>
              <button
                type="button"
                onClick={dismissLegacyBanner}
                className="min-h-[36px] rounded-lg px-2.5 text-xs font-medium text-teal-800 hover:bg-teal-100 dark:text-teal-300 dark:hover:bg-teal-900/40 cursor-pointer"
              >
                বাদ দিন
              </button>
            </div>
          </div>
        )}

        {/* Main Workspace Grid */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
          {/* LEFT COLUMN: Quick Entry Form */}
          <aside
            id="entry-section"
            className={`no-print lg:col-span-4 lg:sticky lg:top-20 ${
              mobileTab === 'entry' ? 'block' : 'hidden md:block'
            }`}
          >
            <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <div className="mb-4 flex items-center justify-between">
                <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                  নতুন এন্ট্রি যোগ করুন
                </h2>
                <span className="font-num text-xs text-slate-500 dark:text-slate-400">
                  {formatDateShort(entryDate)}
                </span>
              </div>

              <form onSubmit={handleFormSubmit} className="space-y-4">
                {/* Product / Service Name (clean free typing) */}
                <div className="relative">
                  <label
                    htmlFor="product-name-input"
                    className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-300"
                  >
                    প্রোডাক্ট বা সার্ভিসের নাম
                  </label>
                  <div className="relative">
                    <input
                      ref={nameInputRef}
                      id="product-name-input"
                      type="text"
                      inputMode="text"
                      enterKeyHint="done"
                      autoComplete="off"
                      maxLength={160}
                      value={productName}
                      onChange={(e) => {
                        const val = e.target.value;
                        setProductName(val);
                        setFormError(null);
                        setShowSuggestions(val.trim().length > 0);
                        setActiveSuggestionIdx(-1);
                      }}
                      onKeyDown={(e) => {
                        if (!showSuggestions || filteredSuggestions.length === 0) return;
                        if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          setActiveSuggestionIdx((i) =>
                            i < filteredSuggestions.length - 1 ? i + 1 : 0
                          );
                        } else if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          setActiveSuggestionIdx((i) =>
                            i > 0 ? i - 1 : filteredSuggestions.length - 1
                          );
                        } else if (e.key === 'Enter' && activeSuggestionIdx >= 0) {
                          e.preventDefault();
                          setProductName(filteredSuggestions[activeSuggestionIdx]);
                          setShowSuggestions(false);
                          setActiveSuggestionIdx(-1);
                        } else if (e.key === 'Escape') {
                          setShowSuggestions(false);
                        }
                      }}
                      placeholder="এখানে নাম টাইপ করুন..."
                      className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3.5 pr-9 py-2 text-base text-slate-900 placeholder:text-slate-400 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-teal-500"
                    />
                    {productName && (
                      <button
                        type="button"
                        onClick={() => {
                          setProductName('');
                          setShowSuggestions(false);
                          setActiveSuggestionIdx(-1);
                          nameInputRef.current?.focus();
                        }}
                        aria-label="লেখা মুছুন"
                        className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                  {showSuggestions && filteredSuggestions.length > 0 && (
                    <div
                      ref={suggestionBoxRef}
                      role="listbox"
                      className="absolute left-0 right-0 top-full z-20 mt-1 max-h-56 overflow-y-auto rounded-lg border border-slate-200 bg-white py-1 shadow-lg dark:border-slate-700 dark:bg-slate-900"
                    >
                      {filteredSuggestions.map((item, idx) => (
                        <button
                          key={item}
                          type="button"
                          role="option"
                          aria-selected={idx === activeSuggestionIdx}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            setProductName(item);
                            setShowSuggestions(false);
                            setActiveSuggestionIdx(-1);
                          }}
                          className={`flex min-h-[40px] w-full items-center px-3.5 py-2 text-left text-sm transition-colors cursor-pointer ${
                            idx === activeSuggestionIdx
                              ? 'bg-teal-50 text-teal-800 dark:bg-teal-900/40 dark:text-teal-200'
                              : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'
                          }`}
                        >
                          {item}
                        </button>
                      ))}
                    </div>
                  )}
                  {formError && (
                    <p className="mt-1.5 text-xs font-medium text-rose-600 dark:text-rose-400">
                      {formError}
                    </p>
                  )}
                </div>

                {/* Optional Company */}
                <div>
                  <label
                    htmlFor="note-input"
                    className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-300"
                  >
                    কোম্পানি <span className="text-xs font-normal text-slate-500">(ঐচ্ছিক)</span>
                  </label>
                  <input
                    id="note-input"
                    type="text"
                    maxLength={300}
                    value={entryNote}
                    onChange={(e) => setEntryNote(e.target.value)}
                    placeholder="কোম্পানির নাম লিখুন..."
                    className="min-h-[42px] w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-teal-500"
                  />
                </div>

                {/* Date */}
                <div>
                  <label
                    htmlFor="date-input"
                    className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-300"
                  >
                    তারিখ
                  </label>
                  <input
                    id="date-input"
                    type="date"
                    value={entryDate}
                    onChange={(e) => {
                      if (e.target.value) setEntryDate(e.target.value);
                    }}
                    className="font-num min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-900 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-teal-500"
                  />
                </div>

                {/* Primary Save CTA */}
                <button
                  type="submit"
                  disabled={savingEntry}
                  className="flex min-h-[46px] w-full items-center justify-center gap-2 rounded-lg bg-teal-700 px-4 py-2.5 text-base font-semibold text-white hover:bg-teal-800 active:scale-[0.99] disabled:opacity-60 dark:bg-teal-600 dark:hover:bg-teal-500 transition-all cursor-pointer"
                >
                  <Plus className="h-5 w-5" />
                  <span>{savingEntry ? 'সেভ হচ্ছে...' : 'সেভ করুন'}</span>
                </button>
              </form>
            </div>
          </aside>

          {/* RIGHT COLUMN: Analytics Report & Logs Table */}
          <div className="space-y-6 lg:col-span-8">
            {/* REPORT SECTION */}
            <section
              id="report-section"
              className={`space-y-6 ${
                mobileTab === 'report' ? 'block' : 'hidden md:block'
              } print:!block`}
            >
              {/* Report Mode Switch & Minimal Toolbar */}
              <div className="no-print flex flex-col gap-2.5 pb-1 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-2.5">
                  {/* Monthly / Yearly Segmented Control */}
                  <div
                    role="tablist"
                    aria-label="রিপোর্টের ধরন"
                    className="grid w-full grid-cols-2 rounded-lg bg-slate-200/75 p-1 dark:bg-slate-800/90 sm:inline-flex sm:w-auto sm:min-h-[38px] sm:items-center sm:p-0.5"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={reportMode === 'monthly'}
                      onClick={() => setReportMode('monthly')}
                      className={`flex min-h-[38px] items-center justify-center rounded-md px-3 text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer sm:min-h-[34px] sm:text-xs ${
                        reportMode === 'monthly'
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                      }`}
                    >
                      মাসিক
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={reportMode === 'yearly'}
                      onClick={() => {
                        setSelectedYear(selectedMonth.slice(0, 4));
                        setReportMode('yearly');
                      }}
                      className={`flex min-h-[38px] items-center justify-center rounded-md px-3 text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer sm:min-h-[34px] sm:text-xs ${
                        reportMode === 'yearly'
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                      }`}
                    >
                      বার্ষিক
                    </button>
                  </div>

                  {/* Period Picker (Month or Year) */}
                  {reportMode === 'monthly' ? (
                    <div className="flex min-h-[42px] w-full items-center justify-between rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 sm:inline-flex sm:min-h-[38px] sm:w-auto">
                      <button
                        type="button"
                        onClick={() => setSelectedMonth((m) => shiftMonth(m, -1))}
                        aria-label="আগের মাস"
                        className="flex h-10 w-11 shrink-0 items-center justify-center rounded-l-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white transition-colors cursor-pointer sm:h-9 sm:w-9"
                      >
                        <ChevronLeft className="h-4 w-4" />
                      </button>
                      <input
                        type="month"
                        value={selectedMonth}
                        onChange={(e) => {
                          if (e.target.value) setSelectedMonth(e.target.value);
                        }}
                        aria-label="মাস নির্বাচন করুন"
                        className="font-num h-10 min-w-0 flex-1 bg-transparent px-2 text-center text-sm font-medium text-slate-900 focus:outline-none dark:text-slate-100 cursor-pointer sm:h-9 sm:flex-none sm:px-1"
                      />
                      <button
                        type="button"
                        onClick={() => setSelectedMonth((m) => shiftMonth(m, 1))}
                        aria-label="পরের মাস"
                        className="flex h-10 w-11 shrink-0 items-center justify-center rounded-r-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white transition-colors cursor-pointer sm:h-9 sm:w-9"
                      >
                        <ChevronRight className="h-4 w-4" />
                      </button>
                    </div>
                  ) : (
                    <div className="flex min-h-[42px] w-full items-center justify-between rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 sm:inline-flex sm:min-h-[38px] sm:w-auto">
                      <button
                        type="button"
                        onClick={() => setSelectedYear((y) => shiftYear(y, -1))}
                        aria-label="আগের বছর"
                        className="flex h-10 w-11 shrink-0 items-center justify-center rounded-l-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white transition-colors cursor-pointer sm:h-9 sm:w-9"
                      >
                        <ChevronLeft className="h-4 w-4" />
                      </button>
                      <span className="font-num flex-1 px-3 text-center text-sm font-semibold text-slate-900 dark:text-slate-100 sm:flex-none">
                        {selectedYear}
                      </span>
                      <button
                        type="button"
                        onClick={() => setSelectedYear((y) => shiftYear(y, 1))}
                        aria-label="পরের বছর"
                        className="flex h-10 w-11 shrink-0 items-center justify-center rounded-r-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white transition-colors cursor-pointer sm:h-9 sm:w-9"
                      >
                        <ChevronRight className="h-4 w-4" />
                      </button>
                    </div>
                  )}
                </div>

                {/* Quiet Action Buttons */}
                <div className="grid w-full grid-cols-4 gap-1.5 sm:flex sm:w-auto sm:items-center sm:gap-1">
                  <button
                    type="button"
                    onClick={handleCopyReport}
                    className="inline-flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-lg bg-teal-700 px-2 py-1.5 text-[11px] font-medium text-white hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-500 transition-colors whitespace-nowrap shrink-0 cursor-pointer sm:min-h-[38px] sm:flex-row sm:gap-1.5 sm:px-3 sm:text-sm"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    <span>কপি</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleExportCSV}
                    className="inline-flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-900 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer sm:min-h-[38px] sm:flex-row sm:gap-1.5 sm:border-0 sm:bg-transparent sm:px-2.5 sm:text-sm sm:text-slate-600 sm:hover:bg-slate-200/70 sm:dark:bg-transparent"
                  >
                    <FileSpreadsheet className="h-3.5 w-3.5" />
                    <span>CSV</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="inline-flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-900 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer sm:min-h-[38px] sm:flex-row sm:gap-1.5 sm:border-0 sm:bg-transparent sm:px-2.5 sm:text-sm sm:text-slate-600 sm:hover:bg-slate-200/70 sm:dark:bg-transparent"
                  >
                    <Printer className="h-3.5 w-3.5" />
                    <span>প্রিন্ট</span>
                  </button>

                  <button
                    type="button"
                    onClick={openDataModal}
                    aria-label="ব্যাকআপ ও দোকানের তথ্য"
                    className="inline-flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-900 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer sm:min-h-[38px] sm:flex-row sm:gap-1.5 sm:border-0 sm:bg-transparent sm:px-2.5 sm:text-sm sm:text-slate-600 sm:hover:bg-slate-200/70 sm:dark:bg-transparent"
                  >
                    <Database className="h-3.5 w-3.5" />
                    <span>ব্যাকআপ</span>
                  </button>
                </div>
              </div>

              {/* Single Hairline KPI Strip */}
              <div className="print-flat grid grid-cols-2 divide-x divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900 lg:grid-cols-4 lg:divide-y-0">
                <div className="p-4 sm:p-5">
                  <p className="text-xs text-slate-500 dark:text-slate-400">মোট কাস্টমার</p>
                  <p className="font-num mt-1 text-2xl font-bold text-slate-900 dark:text-white">
                    {analytics.totalVisits}
                  </p>
                </div>

                <div className="p-4 sm:p-5">
                  <p className="text-xs text-slate-500 dark:text-slate-400">পণ্য / সার্ভিস</p>
                  <p className="font-num mt-1 text-2xl font-bold text-slate-900 dark:text-white">
                    {analytics.uniqueProducts}
                  </p>
                </div>

                <div className="p-4 sm:p-5">
                  <p className="text-xs text-slate-500 dark:text-slate-400">শীর্ষ পণ্য</p>
                  <p
                    title={analytics.topProduct?.name ?? ''}
                    className="mt-1 truncate text-lg font-bold text-teal-700 dark:text-teal-400"
                  >
                    {analytics.topProduct ? analytics.topProduct.name : '—'}
                  </p>
                </div>

                <div className="p-4 sm:p-5">
                  <p className="text-xs text-slate-500 dark:text-slate-400">দৈনিক গড়</p>
                  <p className="font-num mt-1 text-2xl font-bold text-slate-900 dark:text-white">
                    {analytics.avgDaily.toFixed(1)}
                  </p>
                </div>
              </div>

              {/* Minimal Ranked Leaderboard */}
              <div className="print-flat rounded-xl border border-slate-200 bg-white px-5 py-4 dark:border-slate-800 dark:bg-slate-900">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                    চাহিদার তালিকা
                  </h2>
                  {analytics.leaderboard.length > 8 && (
                    <button
                      type="button"
                      onClick={() => setShowAllLeaderboard((v) => !v)}
                      className="no-print text-xs font-medium text-teal-700 hover:underline dark:text-teal-400 cursor-pointer"
                    >
                      {showAllLeaderboard
                        ? 'শীর্ষ 8টি'
                        : `সব ${analytics.leaderboard.length}টি`}
                    </button>
                  )}
                </div>

                {dataLoading ? (
                  <div className="space-y-3 py-3">
                    {[1, 2, 3].map((n) => (
                      <div key={n} className="h-8 animate-pulse rounded-md bg-slate-100 dark:bg-slate-800" />
                    ))}
                  </div>
                ) : analytics.leaderboard.length === 0 ? (
                  <div className="py-10 text-center">
                    <p className="text-sm text-slate-500 dark:text-slate-400">
                      {reportMode === 'monthly'
                        ? `${formatMonthBn(selectedMonth)} মাসে কোনো এন্ট্রি নেই`
                        : `${selectedYear} সালে কোনো এন্ট্রি নেই`}
                    </p>
                    <div className="no-print mt-4 flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setMobileTab('entry');
                          nameInputRef.current?.focus();
                        }}
                        className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-teal-700 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-500 cursor-pointer"
                      >
                        <Plus className="h-4 w-4" />
                        <span>এন্ট্রি যোগ করুন</span>
                      </button>
                      <button
                        type="button"
                        disabled={busyAction}
                        onClick={handleLoadSampleData}
                        className="inline-flex min-h-[38px] items-center rounded-lg px-3.5 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-60 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        নমুনা ডেটা
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {visibleLeaderboard.map((item) => {
                      const barPct = Math.max(2, Math.min(100, item.share));
                      return (
                        <div
                          key={item.name}
                          className="print-break-inside-avoid flex items-center gap-3 py-3 first:pt-1 last:pb-1"
                        >
                          <span className="font-num w-5 shrink-0 text-right text-xs font-medium text-slate-400 dark:text-slate-500">
                            {item.rank}
                          </span>

                          <div className="min-w-0 flex-1">
                            <div className="mb-1.5 flex items-baseline justify-between gap-3">
                              <span className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
                                {item.name}
                              </span>
                              <span className="font-num shrink-0 text-sm text-slate-900 dark:text-white">
                                <span className="font-semibold">{item.count}</span>
                                <span className="ml-2 text-xs text-slate-400 dark:text-slate-500">
                                  {item.share.toFixed(0)}%
                                </span>
                              </span>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                              <div
                                className={`h-full rounded-full transition-all duration-300 ${
                                  item.rank === 1
                                    ? 'bg-teal-600 dark:bg-teal-500'
                                    : 'bg-slate-300 dark:bg-slate-600'
                                }`}
                                style={{ width: `${barPct}%` }}
                              />
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={() => handleQuickAddByName(item.name)}
                            aria-label={`${item.name} +1 যোগ করুন`}
                            className="no-print font-num inline-flex h-8 min-w-[34px] shrink-0 items-center justify-center rounded-md text-xs font-semibold text-teal-700 hover:bg-teal-50 dark:text-teal-400 dark:hover:bg-teal-900/30 transition-colors cursor-pointer"
                          >
                            +1
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Minimal Yearly Month-by-Month Summary */}
              {reportMode === 'yearly' && analytics.maxMonthCount > 0 && (
                <div className="print-flat rounded-xl border border-slate-200 bg-white px-5 py-4 dark:border-slate-800 dark:bg-slate-900">
                  <h2 className="mb-3 text-base font-semibold text-slate-900 dark:text-white">
                    মাসভিত্তিক সারাংশ
                  </h2>
                  <div className="grid grid-cols-1 gap-x-8 divide-y divide-slate-100 dark:divide-slate-800/80 sm:grid-cols-2 sm:divide-y-0">
                    {analytics.monthlyBreakdown.map((m) => {
                      const pct =
                        analytics.maxMonthCount > 0 && m.count > 0
                          ? Math.max(4, Math.round((m.count / analytics.maxMonthCount) * 100))
                          : 0;
                      return (
                        <button
                          key={m.monthKey}
                          type="button"
                          onClick={() => {
                            setSelectedMonth(m.monthKey);
                            setReportMode('monthly');
                          }}
                          className="flex items-center gap-3 py-2 text-left hover:opacity-85 transition-opacity cursor-pointer"
                        >
                          <span className="w-20 shrink-0 text-sm text-slate-700 dark:text-slate-300">
                            {m.monthName}
                          </span>
                          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                            <div
                              className={`h-full rounded-full ${
                                m.count === analytics.maxMonthCount && m.count > 0
                                  ? 'bg-teal-600 dark:bg-teal-500'
                                  : 'bg-slate-300 dark:bg-slate-600'
                              }`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <span className="font-num w-10 shrink-0 text-right text-sm font-medium text-slate-900 dark:text-white">
                            {m.count}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>

            {/* LOGS TABLE SECTION */}
            <section
              id="logs-section"
              className={`${mobileTab === 'logs' ? 'block' : 'hidden md:block'} no-print`}
            >
              <div className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
                <div className="flex flex-col gap-3 border-b border-slate-200 p-5 dark:border-slate-800 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                      সাম্প্রতিক তালিকা
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      <span className="font-num">{visibleLogs.length}</span>টি এন্ট্রি দেখানো হচ্ছে
                      {selectedDayFilter && ` · ${formatDateShort(selectedDayFilter)}`}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative flex-1 sm:w-56 sm:flex-initial">
                      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="পণ্য বা কোম্পানি খুঁজুন..."
                        className="min-h-[40px] w-full rounded-lg border border-slate-200 bg-slate-50 pl-9 pr-8 text-sm text-slate-900 placeholder:text-slate-400 focus:border-teal-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500"
                      />
                      {searchQuery && (
                        <button
                          type="button"
                          onClick={() => setSearchQuery('')}
                          aria-label="সার্চ মুছুন"
                          className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>

                    <select
                      value={sortMode}
                      onChange={(e) => setSortMode(e.target.value as SortMode)}
                      aria-label="সাজানোর ক্রম"
                      className="min-h-[40px] rounded-lg border border-slate-200 bg-slate-50 px-3 text-sm font-medium text-slate-700 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200 cursor-pointer"
                    >
                      <option value="newest">সর্বশেষ আগে</option>
                      <option value="qty-desc">সংখ্যা বেশি আগে</option>
                      <option value="name-asc">নাম অনুযায়ী</option>
                    </select>
                  </div>
                </div>

                {visibleLogs.length === 0 ? (
                  <div className="px-5 py-10 text-center">
                    <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                      {periodEntries.length === 0
                        ? reportMode === 'monthly'
                          ? 'এই মাসে এখনো কোনো রেকর্ড সংরক্ষিত হয়নি।'
                          : 'এই বছরে এখনো কোনো রেকর্ড সংরক্ষিত হয়নি।'
                        : 'আপনার খোঁজের সাথে মিলছে এমন কোনো এন্ট্রি পাওয়া যায়নি।'}
                    </p>
                    {(searchQuery || selectedDayFilter) && (
                      <button
                        type="button"
                        onClick={() => {
                          setSearchQuery('');
                          setSelectedDayFilter(null);
                        }}
                        className="mt-3 text-sm font-medium text-teal-700 hover:underline dark:text-teal-400 cursor-pointer"
                      >
                        সব ফিল্টার সরান
                      </button>
                    )}
                  </div>
                ) : (
                  <>
                    {/* Desktop / Tablet Table */}
                    <div className="hidden overflow-x-auto sm:block">
                      <table className="w-full border-collapse text-left text-sm">
                        <thead>
                          <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-600 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-400">
                            <th className="py-3 pl-5 pr-3 whitespace-nowrap">তারিখ</th>
                            <th className="px-3 py-3">প্রোডাক্ট / সার্ভিস</th>
                            <th className="px-3 py-3 text-right whitespace-nowrap">সংখ্যা</th>
                            <th className="py-3 pl-3 pr-5 text-right whitespace-nowrap">অ্যাকশন</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                          {visibleLogs.map((entry) => (
                            <tr
                              key={entry.id}
                              className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                            >
                              <td className="font-num py-3 pl-5 pr-3 text-xs font-medium text-slate-600 dark:text-slate-400 whitespace-nowrap">
                                {entry.date}
                              </td>
                              <td className="px-3 py-3">
                                <span className="font-medium text-slate-900 dark:text-slate-100">
                                  {entry.name}
                                </span>
                                {entry.note && (
                                  <span className="ml-2 text-xs text-slate-500 dark:text-slate-400">
                                    · {entry.note}
                                  </span>
                                )}
                              </td>
                              <td className="font-num px-3 py-3 text-right text-base font-semibold text-slate-900 dark:text-white whitespace-nowrap">
                                {entry.qty}
                              </td>
                              <td className="py-2.5 pl-3 pr-5 text-right whitespace-nowrap">
                                <div className="inline-flex items-center justify-end gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => handleIncrementRow(entry)}
                                    aria-label={`${entry.name} +1`}
                                    className="font-num inline-flex h-8 min-w-[38px] items-center justify-center rounded-md border border-slate-200 px-2 text-xs font-semibold text-teal-700 hover:border-teal-500 hover:bg-teal-50 dark:border-slate-700 dark:text-teal-400 dark:hover:bg-teal-900/30 transition-colors cursor-pointer"
                                  >
                                    +1
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => openEditModal(entry)}
                                    aria-label={`${entry.name} সম্পাদনা`}
                                    className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white transition-colors cursor-pointer"
                                  >
                                    <Pencil className="h-4 w-4" />
                                  </button>
                                  {confirmDeleteId === entry.id ? (
                                    <div className="inline-flex items-center gap-1">
                                      <button
                                        type="button"
                                        onClick={() => handleDeleteEntry(entry)}
                                        className="h-8 rounded-md bg-rose-600 px-2.5 text-xs font-medium text-white hover:bg-rose-700 cursor-pointer"
                                      >
                                        মুছুন
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeleteId(null)}
                                        className="h-8 rounded-md px-2 text-xs font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
                                      >
                                        না
                                      </button>
                                    </div>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteId(entry.id)}
                                      aria-label={`${entry.name} মুছুন`}
                                      className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-rose-50 hover:text-rose-600 dark:text-slate-400 dark:hover:bg-rose-950/50 dark:hover:text-rose-400 transition-colors cursor-pointer"
                                    >
                                      <Trash2 className="h-4 w-4" />
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    {/* Mobile Thumb-Friendly List */}
                    <div className="divide-y divide-slate-100 dark:divide-slate-800 sm:hidden">
                      {visibleLogs.map((entry) => (
                        <div key={entry.id} className="px-4 py-3.5">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <p className="font-medium text-slate-900 dark:text-slate-100">
                                {entry.name}
                              </p>
                              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                                <span className="font-num">{formatDateShort(entry.date)}</span>
                                {entry.note && ` · ${entry.note}`}
                              </p>
                            </div>
                            <span className="font-num shrink-0 text-lg font-bold text-slate-900 dark:text-white">
                              {entry.qty}
                            </span>
                          </div>
                          <div className="mt-2.5 flex items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => handleIncrementRow(entry)}
                              className="font-num inline-flex min-h-[38px] items-center justify-center rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-semibold text-teal-700 hover:bg-teal-50 dark:border-slate-700 dark:bg-slate-800 dark:text-teal-400 cursor-pointer"
                            >
                              +1 বাড়ান
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditModal(entry)}
                              aria-label={`${entry.name} সম্পাদনা`}
                              className="inline-flex min-h-[38px] min-w-[38px] items-center justify-center rounded-lg border border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-300 cursor-pointer"
                            >
                              <Pencil className="h-4 w-4" />
                            </button>
                            {confirmDeleteId === entry.id ? (
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => handleDeleteEntry(entry)}
                                  className="min-h-[38px] rounded-lg bg-rose-600 px-3 text-xs font-medium text-white cursor-pointer"
                                >
                                  মুছুন
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="min-h-[38px] rounded-lg border border-slate-200 px-2.5 text-xs font-medium text-slate-600 dark:border-slate-700 dark:text-slate-300 cursor-pointer"
                                >
                                  বাতিল
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(entry.id)}
                                aria-label={`${entry.name} মুছুন`}
                                className="inline-flex min-h-[38px] min-w-[38px] items-center justify-center rounded-lg border border-slate-200 text-rose-600 dark:border-slate-700 dark:text-rose-400 cursor-pointer"
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </section>
          </div>
        </div>
      </main>

      {/* Subtle Footer */}
      <footer className="no-print mx-auto mt-10 max-w-7xl px-4 pb-6 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-4 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
          <span>
            {shop.name}
            {shop.location ? ` · ${shop.location}` : ''}
          </span>
          <span className="font-num">{user.email}</span>
        </div>
      </footer>

      {/* Mobile Bottom Navigation Bar */}
      <nav
        aria-label="মোবাইল নেভিগেশন"
        className="no-print fixed bottom-0 left-0 right-0 z-40 grid h-14 grid-cols-3 border-t border-slate-200 bg-white/95 backdrop-blur-md dark:border-slate-800 dark:bg-slate-950/95 md:hidden"
      >
        <button
          type="button"
          onClick={() => setMobileTab('entry')}
          className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
            mobileTab === 'entry'
              ? 'text-teal-700 dark:text-teal-400'
              : 'text-slate-500 dark:text-slate-400'
          }`}
        >
          <PlusCircle className="h-5 w-5" />
          <span>নতুন এন্ট্রি</span>
        </button>

        <button
          type="button"
          onClick={() => setMobileTab('report')}
          className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
            mobileTab === 'report'
              ? 'text-teal-700 dark:text-teal-400'
              : 'text-slate-500 dark:text-slate-400'
          }`}
        >
          <BarChart3 className="h-5 w-5" />
          <span>রিপোর্ট</span>
        </button>

        <button
          type="button"
          onClick={() => setMobileTab('logs')}
          className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
            mobileTab === 'logs'
              ? 'text-teal-700 dark:text-teal-400'
              : 'text-slate-500 dark:text-slate-400'
          }`}
        >
          <List className="h-5 w-5" />
          <span>তালিকা ({periodEntries.length})</span>
        </button>
      </nav>

      {/* Edit Entry Modal */}
      {editingEntry && (
        <div
          className="no-print fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-modal-title"
          onClick={() => setEditingEntry(null)}
        >
          <div
            className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 shadow-xl dark:border-slate-800 dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-center justify-between">
              <h3 id="edit-modal-title" className="text-lg font-semibold text-slate-900 dark:text-white">
                এন্ট্রি সম্পাদনা করুন
              </h3>
              <button
                type="button"
                onClick={() => setEditingEntry(null)}
                aria-label="বন্ধ করুন"
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <form onSubmit={saveEditModal} className="space-y-4">
              <div>
                <label className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">
                  প্রোডাক্ট / সার্ভিসের নাম
                </label>
                <input
                  type="text"
                  required
                  maxLength={160}
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  className="min-h-[42px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">
                    সংখ্যা
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={9999}
                    required
                    value={editQty}
                    onChange={(e) => setEditQty(sanitizeQty(e.target.value))}
                    className="font-num min-h-[42px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">
                    তারিখ
                  </label>
                  <input
                    type="date"
                    required
                    value={editDate}
                    onChange={(e) => setEditDate(e.target.value)}
                    className="font-num min-h-[42px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">
                  কোম্পানি (ঐচ্ছিক)
                </label>
                <input
                  type="text"
                  maxLength={300}
                  value={editNote}
                  onChange={(e) => setEditNote(e.target.value)}
                  className="min-h-[42px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                />
              </div>
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingEntry(null)}
                  className="min-h-[42px] rounded-lg border border-slate-200 px-4 text-sm font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
                >
                  বাতিল
                </button>
                <button
                  type="submit"
                  className="min-h-[42px] rounded-lg bg-teal-700 px-4 text-sm font-semibold text-white hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-500 cursor-pointer"
                >
                  সংরক্ষণ করুন
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Fallback Copy Report Modal */}
      {copyModalText !== null && (
        <div
          className="no-print fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          onClick={() => setCopyModalText(null)}
        >
          <div
            className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-5 shadow-xl dark:border-slate-800 dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-lg font-semibold text-slate-900 dark:text-white">
                WhatsApp / Telegram রিপোর্ট
              </h3>
              <button
                type="button"
                onClick={() => setCopyModalText(null)}
                aria-label="বন্ধ করুন"
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <p className="mb-2 text-xs text-slate-500 dark:text-slate-400">
              নিচের টেক্সট সিলেক্ট করে কপি করুন:
            </p>
            <textarea
              readOnly
              value={copyModalText}
              onFocus={(e) => e.currentTarget.select()}
              rows={12}
              className="w-full rounded-lg border border-slate-300 bg-slate-50 p-3 text-sm text-slate-900 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
            <div className="mt-3 flex justify-end">
              <button
                type="button"
                onClick={() => setCopyModalText(null)}
                className="min-h-[40px] rounded-lg bg-slate-900 px-4 text-sm font-medium text-white hover:bg-slate-800 dark:bg-teal-600 dark:hover:bg-teal-500 cursor-pointer"
              >
                বন্ধ করুন
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Backup / Restore / Shop Info Modal */}
      {dataModalOpen && (
        <div
          className="no-print fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="data-modal-title"
          onClick={() => setDataModalOpen(false)}
        >
          <div
            className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-slate-200 bg-white p-5 shadow-xl dark:border-slate-800 dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-center justify-between">
              <h3 id="data-modal-title" className="text-lg font-semibold text-slate-900 dark:text-white">
                ব্যাকআপ ও দোকানের তথ্য
              </h3>
              <button
                type="button"
                onClick={() => setDataModalOpen(false)}
                aria-label="বন্ধ করুন"
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* JSON Backup & Restore */}
            <div className="space-y-3 border-b border-slate-200 pb-5 dark:border-slate-800">
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                ডেটা ব্যাকআপ ও রিস্টোর (JSON)
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                মোট সংরক্ষিত এন্ট্রি: <span className="font-num font-semibold">{entries.length}</span>টি
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={handleExportJSON}
                  className="inline-flex min-h-[42px] items-center gap-2 rounded-lg bg-teal-700 px-4 text-sm font-medium text-white hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-500 cursor-pointer"
                >
                  <Download className="h-4 w-4" />
                  <span>JSON ব্যাকআপ ডাউনলোড</span>
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex min-h-[42px] items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 cursor-pointer"
                >
                  <Upload className="h-4 w-4" />
                  <span>ব্যাকআপ ইম্পোর্ট</span>
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/json,.json"
                  onChange={handleImportFileChange}
                  className="hidden"
                />
              </div>

              {importError && (
                <p className="text-xs font-medium text-rose-600 dark:text-rose-400">{importError}</p>
              )}

              {pendingImport && (
                <div className="rounded-lg bg-slate-50 p-3 text-sm dark:bg-slate-800/80">
                  <p className="font-medium text-slate-900 dark:text-white">
                    ফাইলে <span className="font-num">{pendingImport.entries.length}</span>টি এন্ট্রি পাওয়া গেছে।
                  </p>
                  <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                    আপনি কি আগের ডেটার সাথে যোগ করবেন, নাকি সব প্রতিস্থাপন করবেন?
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={() => applyImport('merge')}
                      className="min-h-[38px] rounded-lg bg-teal-700 px-3.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60 cursor-pointer"
                    >
                      নতুনগুলো যোগ করুন
                    </button>
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={() => applyImport('replace')}
                      className="min-h-[38px] rounded-lg border border-rose-300 bg-white px-3.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-60 dark:border-rose-800 dark:bg-slate-900 dark:text-rose-300 cursor-pointer"
                    >
                      সব প্রতিস্থাপন করুন
                    </button>
                    <button
                      type="button"
                      onClick={() => setPendingImport(null)}
                      className="min-h-[38px] px-2.5 text-xs text-slate-600 hover:underline dark:text-slate-400 cursor-pointer"
                    >
                      বাতিল
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Shop Profile Form */}
            <form
              onSubmit={handleSaveShopProfile}
              className="space-y-3 border-b border-slate-200 py-5 dark:border-slate-800"
            >
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                দোকানের তথ্য (রিপোর্ট ও প্রিন্টের জন্য)
              </p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs text-slate-600 dark:text-slate-400">
                    দোকানের নাম
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={120}
                    value={shopNameDraft}
                    onChange={(e) => setShopNameDraft(e.target.value)}
                    className="min-h-[40px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-600 dark:text-slate-400">
                    ঠিকানা
                  </label>
                  <input
                    type="text"
                    maxLength={200}
                    value={shopLocationDraft}
                    onChange={(e) => setShopLocationDraft(e.target.value)}
                    className="min-h-[40px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                  />
                </div>
              </div>
              <button
                type="submit"
                className="min-h-[38px] rounded-lg border border-slate-300 bg-slate-50 px-3.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 cursor-pointer"
              >
                দোকানের তথ্য সেভ করুন
              </button>
            </form>

            {/* Clear Option */}
            <div className="flex flex-wrap items-center justify-end gap-3 pt-4">
              {confirmClearAll ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={handleClearAllEntries}
                    className="min-h-[36px] rounded-lg bg-rose-600 px-3 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-60 cursor-pointer"
                  >
                    হ্যাঁ, সব মুছুন
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearAll(false)}
                    className="min-h-[36px] px-2 text-xs text-slate-600 dark:text-slate-400 cursor-pointer"
                  >
                    বাতিল
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={entries.length === 0}
                  onClick={() => setConfirmClearAll(true)}
                  className="text-xs font-medium text-rose-600 hover:underline disabled:opacity-40 dark:text-rose-400 cursor-pointer"
                >
                  সব ডেটা মুছে ফেলুন
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Toast Notification */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="no-print fixed bottom-16 left-1/2 z-50 flex w-[calc(100%-2rem)] max-w-md -translate-x-1/2 items-center justify-between gap-3 rounded-lg bg-slate-900 px-4 py-3 text-sm text-white shadow-lg dark:bg-slate-800 dark:ring-1 dark:ring-slate-700 md:bottom-6"
        >
          <span className="inline-flex items-center gap-2 min-w-0">
            <Check className="h-4 w-4 shrink-0 text-teal-400" />
            <span className="truncate">{toast.message}</span>
          </span>
          {toast.undoAction && (
            <button
              type="button"
              onClick={() => {
                toast.undoAction?.();
                setToast(null);
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-white/15 px-2.5 py-1 text-xs font-semibold text-teal-300 hover:bg-white/25 cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
              <span>ফিরান</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
