import React, { useContext, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useSortState, applySort } from '../utils/tableSort';
import { ref, get, update, push, set, remove, onValue } from 'firebase/database';
import { database } from '../Auth/firebase';
import { BrowserMultiFormatReader } from '@zxing/library';
import '../CSS/admin.css';
import {
  IconRefresh, IconSearch, IconPackage, IconAlertTriangle, IconCheck, IconX,
  IconXCircle, IconPause, IconCamera, IconArchive, IconCalendar, IconFolderOpen,
  IconClipboard, IconArrowUp, IconArrowDown, IconCheckCircle, IconCornerUpLeft,
  IconEdit, IconSave, IconTrash,
} from '../utils/icons';
import { useExpiryNotifications } from '../utils/useExpiryNotifications';
import { getBatchCode, getBatchGroupKey, linkProductGroups } from '../utils/productBatches';
import BatchTag from './batchTag';
import { useConfirmDialog } from '../Components/ConfirmDialog';
import PageHeader from '../Components/PageHeader';
import { UserContext } from '../Auth/userContext';
import { logActivity } from '../utils/activityLog';

// ─── Firebase nodes used ──────────────────────────────────────────────────────
// products/{id}                          — live product data
// SoldItems/{saleId}                     — live sold items
// stockChecks/{id}                       — current pending/accurate checks
// stockCheckHistory/{YYYY-MM}/{pushKey}  — monthly audit history
// stockArchives/{archiveId}              — archived snapshots before reset
// ─────────────────────────────────────────────────────────────────────────────

// One entry per product: every price batch sharing a group key (the
// original plus its new-price copies), oldest first. The Stock Checker and
// Pending Review tabs show each group as a single row.
const groupBatches = (list) => {
  const map = new Map();
  list.forEach((p) => {
    const key = getBatchGroupKey(p);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(p);
  });
  return [...map.entries()].map(([key, batches]) => {
    const sorted = [...batches].sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());
    return { key, root: sorted.find((b) => b.id === key) || sorted[0], batches: sorted };
  });
};

const RemainingProducts = () => {
  const { user } = useContext(UserContext);
  const [confirm, confirmDialog] = useConfirmDialog();
  const [products, setProducts]                 = useState([]);
  const [filteredProducts, setFilteredProducts] = useState([]);
  const [pendingChecks, setPendingChecks]       = useState([]);
  const [allCheckedProductIds, setAllCheckedProductIds] = useState(new Set());
  // Products with an "Add Missing Item → Stock" transaction still sitting
  // unconfirmed in Transactions — a third, separate kind of "pending" from
  // stock-check status, surfaced in the Pending Review tab so it's not
  // silently invisible until someone happens to check Transactions.
  const [pendingStockInProductIds, setPendingStockInProductIds] = useState(new Set());
  const [searchTerm, setSearchTerm]             = useState('');
  const [activeTab, setActiveTab]               = useState('check');
  const [isLoading, setIsLoading]               = useState(false);
  const [isRestoring, setIsRestoring]           = useState(false);

  // countedQty / checkDate are keyed by product group key (see groupBatches).
  const [countedQty, setCountedQty] = useState({});
  const [expandedGroups, setExpandedGroups] = useState(new Set());
  const [editingQtyId, setEditingQtyId] = useState(null);
  const [editQtyValue, setEditQtyValue] = useState('');
  const [checkDate, setCheckDate]   = useState({});
  const [soldTotals, setSoldTotals] = useState({});
  const [usedTotals, setUsedTotals] = useState({});
  const [legacyAdjustedUsedTotals, setLegacyAdjustedUsedTotals] = useState({});

  // Scanner
  const [scannerOpen, setScannerOpen]     = useState(false);
  const [scannerPaused, setScannerPaused] = useState(false);
  const [scanStatus, setScanStatus]       = useState('Align barcode within the frame.');
  const [scannedProduct, setScannedProduct] = useState(null);
  const [scanQty, setScanQty]             = useState('');
  const [scanDate, setScanDate]           = useState('');
  const scannerRef    = useRef(null);
  const codeReaderRef = useRef(null);
  const scanCoolRef   = useRef(null);

  // History
  const [historySearch, setHistorySearch]               = useState('');
  const [historySelectedProduct, setHistorySelectedProduct] = useState(null);
  const [productHistoryEntries, setProductHistoryEntries]   = useState([]);
  const [monthlySummary, setMonthlySummary]                 = useState([]);
  const [productHistoryLoading, setProductHistoryLoading]   = useState(false);
  const [historyDateFrom, setHistoryDateFrom]               = useState('');
  const [historyDateTo, setHistoryDateTo]                   = useState('');
  const [archivesData, setArchivesData]     = useState([]);
  const [archivesLoading, setArchivesLoading] = useState(false);
  const [selectedArchiveId, setSelectedArchiveId] = useState('');
  const [selectedArchive, setSelectedArchive] = useState(null);
  const [archiveDetailLoading, setArchiveDetailLoading] = useState(false);
  const [archiveDetailView, setArchiveDetailView] = useState('products');
  const [archiveSearchTerm, setArchiveSearchTerm] = useState('');

  const [showZeroStock, setShowZeroStock] = useState(false);
  const [scopeFilter, setScopeFilter] = useState('all'); // all | oil | filter | maghsal | other
  const [stockGroup, setStockGroup] = useState('oil-filter'); // 'oil-filter' | 'maghsal'
  // Mirrors the Maghsal page's All/Used tab: within the Maghsal stock group,
  // narrow the Check tab down to only products with Used movement since check.
  const [usedFilter, setUsedFilter] = useState('all'); // 'all' | 'used'

  const [successMessage, setSuccessMessage] = useState(null);
  const [errorMessage, setErrorMessage]     = useState(null);

  useExpiryNotifications({ successMessage, errorMessage });

  // ── Helpers ────────────────────────────────────────────────────────────────

  const showSuccess = useCallback((msg) => {
    setSuccessMessage(msg);
    setTimeout(() => setSuccessMessage(null), 3000);
  }, []);

  const showError = useCallback((msg) => {
    setErrorMessage(msg);
    setTimeout(() => setErrorMessage(null), 3000);
  }, []);

  const todayStr = () => new Date().toISOString().slice(0, 10);

  const dateStrToISO = (dateStr) => {
    // Parse as local date at noon to avoid timezone shifting the day
    const d = new Date(`${dateStr}T12:00:00`);
    return isNaN(d) ? new Date().toISOString() : d.toISOString();
  };

  const formatDate = (iso) => {
    try {
      const d = new Date(iso);
      if (isNaN(d)) return 'N/A';
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      return `${dd}-${mm}-${d.getFullYear()}`;
    } catch { return 'N/A'; }
  };

  const toNumber = (value) => {
    const parsed = parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };

  const isStockLikeStatus = useCallback(
    (status) => String(status || '').toLowerCase().startsWith('stock'),
    []
  );

  // Global products are tagged with `scope`. Legacy oil-filter rows are inferred
  // from productType where possible.
  const productScope = useCallback(
    (product) => {
      const value = String(product?.scope || '').toLowerCase();
      const type = String(product?.productType || '').toLowerCase();
      if (value === 'other') return 'other';
      if (value.includes('maghsal') || type.includes('maghsal')) return 'maghsal';
      if (value === 'filter' || type.includes('filter')) return 'filter';
      if (value === 'oil' || type.includes('oil')) return 'oil';
      return type ? 'other' : 'oil';
    },
    []
  );

  // Prefer productId — it identifies the exact price batch a sale drew from.
  // barcode is only the physical scan code, which is shared across every
  // price-duplicate of the same product, so it can't tell batches apart.
  const getProductKey = useCallback(
    (item = {}) => String(item.productId || item.barcode || '').trim(),
    []
  );

  const decodePushKeyTimestampMs = useCallback((pushKey) => {
    if (!pushKey || typeof pushKey !== 'string' || pushKey.length < 8) return null;
    const chars = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
    let timestamp = 0;

    for (let i = 0; i < 8; i += 1) {
      const idx = chars.indexOf(pushKey[i]);
      if (idx < 0) return null;
      timestamp = (timestamp * 64) + idx;
    }

    return Number.isFinite(timestamp) ? timestamp : null;
  }, []);

  const getCurrentStockForDisplay = useCallback((product, quantityOverride = null) => {
    const productId = typeof product === 'string' ? product : product?.id;
    const systemQty = quantityOverride == null
      ? toNumber(typeof product === 'string' ? 0 : product?.quantity)
      : toNumber(quantityOverride);
    if (typeof product !== 'string' && productScope(product) === 'maghsal') {
      return systemQty + toNumber(legacyAdjustedUsedTotals[productId]);
    }
    return systemQty;
  }, [legacyAdjustedUsedTotals, productScope]);

  const getExpectedRemaining = useCallback((product, quantityOverride = null) => {
    const productId = typeof product === 'string' ? product : product?.id;
    const currentStock = getCurrentStockForDisplay(product, quantityOverride);
    if (typeof product !== 'string' && productScope(product) === 'maghsal') {
      return currentStock - toNumber(usedTotals[productId]);
    }
    const systemQty = quantityOverride == null
      ? toNumber(typeof product === 'string' ? 0 : product?.quantity)
      : toNumber(quantityOverride);
    return systemQty - toNumber(soldTotals[productId]);
  }, [soldTotals, usedTotals, productScope, getCurrentStockForDisplay]);

  const getMovementTotal = useCallback((product) => {
    const productId = typeof product === 'string' ? product : product?.id;
    if (typeof product !== 'string' && productScope(product) === 'maghsal') {
      return toNumber(usedTotals[productId]);
    }
    return toNumber(soldTotals[productId]);
  }, [soldTotals, usedTotals, productScope]);

  const getMovementLabel = useCallback((product = null) => {
    const scope = product ? productScope(product) : stockGroup;
    return scope === 'maghsal' ? 'Used Since Check' : 'Sold Since Check';
  }, [productScope, stockGroup]);

  // Whether a product belongs to the currently-active top-level stock group
  // (Oil & Filter vs. Maghsal). Shared by the header summary cards and the
  // Check/Pending tabs so their counts always agree with each other.
  const inStockGroup = useCallback((product) => {
    const scope = productScope(product);
    return stockGroup === 'maghsal' ? scope === 'maghsal' : scope !== 'maghsal';
  }, [productScope, stockGroup]);

  const scopedProductsForGroup = useMemo(
    () => products.filter(inStockGroup),
    [products, inStockGroup]
  );

  const objCount = (obj) => (obj && typeof obj === 'object' ? Object.keys(obj).length : 0);

  const historyEntriesCount = (historyObj) => {
    if (!historyObj || typeof historyObj !== 'object') return 0;
    return Object.values(historyObj).reduce((sum, monthData) => sum + objCount(monthData), 0);
  };

  const matchesSearch = (values, searchText) => {
    if (!searchText) return true;
    return values.some((value) => String(value ?? '').toLowerCase().includes(searchText));
  };

  // ── History writer ─────────────────────────────────────────────────────────

  const pushHistory = async (productId, productName, systemQty, counted, status, checkedAt) => {
    try {
      const iso = checkedAt || new Date().toISOString();
      const d   = new Date(iso);
      const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      await push(ref(database, `stockCheckHistory/${monthKey}`), {
        productId, productName,
        systemQuantity: systemQty, countedQuantity: counted,
        status, checkedAt: iso,
      });
    } catch (err) { console.error('History write failed:', err); }
  };

  // ── Fetch ──────────────────────────────────────────────────────────────────

  const fetchData = useCallback(async () => {
    setIsLoading(true);
    try {
      const [prodSnap, checkSnap, soldSnap, maghsalSnap, txSnap] = await Promise.all([
        get(ref(database, 'products')),
        get(ref(database, 'stockChecks')),
        get(ref(database, 'SoldItems')),
        get(ref(database, 'maghsalEntries')),
        get(ref(database, 'transactions')),
      ]);

      let productScopeById = {};
      if (prodSnap.exists()) {
        const list = linkProductGroups(Object.entries(prodSnap.val()).map(([id, v]) => ({ id, ...v })));
        list.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        productScopeById = list.reduce((acc, product) => {
          acc[product.id] = productScope(product);
          return acc;
        }, {});
        setProducts(list);
        setFilteredProducts(list);
      } else {
        setProducts([]); setFilteredProducts([]);
      }

      // Cutoff per product = date of last accurate stock check only. Pending
      // ("Inaccurate") checks must NOT reset this cutoff — the product's
      // quantity isn't actually updated until a check is confirmed accurate,
      // so treating a pending check's date as the baseline made any sale
      // recorded afterward (e.g. logging the item you just found) silently
      // stop counting toward "sold since last check", leaving Expected
      // Remaining stuck at the old (wrong) number.
      // No productCreatedAt or lastStockInAt — those caused silent exclusions of real sales.
      const lastCheckedAt = {};
      if (checkSnap.exists()) {
        const allChecks = Object.entries(checkSnap.val()).map(([id, v]) => ({ id, ...v }));
        allChecks.forEach(c => {
          if (c.status !== 'accurate') return;
          const ts = c.reconfirmedAt || c.checkedAt;
          if (ts) lastCheckedAt[c.id] = new Date(ts);
        });
        setPendingChecks(allChecks.filter(c => c.status === 'pending'));
        setAllCheckedProductIds(new Set(allChecks.map(c => c.id)));
      } else {
        setPendingChecks([]);
        setAllCheckedProductIds(new Set());
      }

      if (txSnap.exists()) {
        const pendingIds = new Set();
        Object.values(txSnap.val()).forEach((tx) => {
          if (tx?.paymentStatus !== 'Pending') return;
          const productKey = String(tx.productId || tx.barcode || '').trim();
          if (productKey) pendingIds.add(productKey);
        });
        setPendingStockInProductIds(pendingIds);
      } else {
        setPendingStockInProductIds(new Set());
      }

      // Build { [productKey]: qtySoldSinceLastCheck }.
      // "Since last check" uses the sale's actual dateScanned (not push-key write time).
      // If no stock check exists for a product, count ALL its sales.
      // If dateScanned is missing/invalid, count the item rather than silently skip it.
      const shouldCountSinceLastCheck = (productKey, dateValue, recordKey) => {
        const cutoff = lastCheckedAt[productKey] || null;
        if (!cutoff) return true;

        const eventDateMs = new Date(dateValue || '').getTime();
        if (!isNaN(eventDateMs)) return eventDateMs > cutoff.getTime();

        const pushKeyMs = decodePushKeyTimestampMs(recordKey);
        if (pushKeyMs != null) return pushKeyMs > cutoff.getTime();

        return true;
      };

      if (soldSnap.exists()) {
        const totals = {};
        Object.entries(soldSnap.val()).forEach(([recordKey, item]) => {
          const productKey = getProductKey(item);
          if (!productKey || isStockLikeStatus(item.paymentStatus)) return;
          if (productScopeById[productKey] === 'maghsal') return;

          const qty = toNumber(item.quantity);
          if (qty <= 0) return;

          if (shouldCountSinceLastCheck(productKey, item.dateScanned, recordKey)) {
            totals[productKey] = (totals[productKey] || 0) + qty;
          }
        });
        setSoldTotals(totals);
      } else {
        setSoldTotals({});
      }

      if (maghsalSnap.exists()) {
        const totals = {};
        const legacyAdjustedTotals = {};
        Object.entries(maghsalSnap.val()).forEach(([recordKey, entry]) => {
          // Both consumed (Used) and sold (Sold) lines reduce maghsal stock —
          // keep this in sync with the History tab, which counts both.
          const lines = [
            ...(Array.isArray(entry?.consumablesUsed) ? entry.consumablesUsed : []),
            ...(Array.isArray(entry?.goodsSold) ? entry.goodsSold : []),
          ];
          lines.forEach((line) => {
            const productKey = String(line.productId || '').trim();
            if (!productKey || productScopeById[productKey] !== 'maghsal') return;

            const qty = toNumber(line.quantity);
            if (qty <= 0) return;

            if (shouldCountSinceLastCheck(productKey, entry.date || entry.createdAt, recordKey)) {
              totals[productKey] = (totals[productKey] || 0) + qty;
              if (entry.stockAdjusted !== false) {
                legacyAdjustedTotals[productKey] = (legacyAdjustedTotals[productKey] || 0) + qty;
              }
            }
          });
        });
        setUsedTotals(totals);
        setLegacyAdjustedUsedTotals(legacyAdjustedTotals);
      } else {
        setUsedTotals({});
        setLegacyAdjustedUsedTotals({});
      }

    } catch (err) { console.error(err); showError('Error loading data.'); }
    finally { setIsLoading(false); }
  }, [showError, getProductKey, isStockLikeStatus, decodePushKeyTimestampMs, productScope]);

  useEffect(() => { fetchData(); }, [fetchData]);

  // Keep products live so confirmed stock checks and product edits appear here
  // without a manual refresh.
  useEffect(() => {
    const productsRef = ref(database, 'products');
    const unsub = onValue(productsRef, (snap) => {
      if (!snap.exists()) { setProducts([]); return; }
      const list = linkProductGroups(Object.entries(snap.val()).map(([id, v]) => ({ id, ...v })));
      list.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
      setProducts(list);
    });
    return () => unsub();
  }, []);

  // Whenever the top-level stock group flips, drop any drill-down filter so the
  // user immediately sees everything in the chosen stock.
  useEffect(() => { setScopeFilter('all'); setUsedFilter('all'); }, [stockGroup]);

  useEffect(() => {
    // Top-level: only items from the active stock group are visible at all.
    const inGroup = (p) => {
      const s = productScope(p);
      if (stockGroup === 'maghsal') return s === 'maghsal';
      return s !== 'maghsal';
    };

    // Within oil-filter, the sub-tab can drill down to Oil / Filter / Other.
    const inScope = (p) => {
      if (scopeFilter === 'all') return true;
      if (scopeFilter === 'maghsal') return productScope(p).startsWith('maghsal');
      return productScope(p) === scopeFilter;
    };

    // Filters apply to the whole product (all its price batches together):
    // - Maghsal: products with Used movement since the last check live only
    //   in the Used tab — All Items excludes them, mirroring the Maghsal
    //   page's All/Used split.
    // - "Zero Stock" narrows to products whose total expected stock is 0 or
    //   less (for restock review); all products show by default.
    // - Search matches any batch's name, barcode, id or type.
    // Held batches are excluded here (they live in the Hold tab), but stay
    // flagged rather than deleted — only the Delete button removes a product.
    const t = searchTerm.trim().toLowerCase();
    const kept = groupBatches(products.filter(p => !p.held && inGroup(p) && inScope(p))).filter(({ batches }) => {
      if (stockGroup === 'maghsal') {
        const isUsed = batches.some(b => toNumber(usedTotals[b.id]) > 0);
        if (usedFilter === 'used' ? !isUsed : isUsed) return false;
      }
      if (showZeroStock && batches.reduce((sum, b) => sum + getExpectedRemaining(b), 0) > 0) return false;
      return !t || batches.some(p =>
        p.name?.toLowerCase().includes(t) || p.id?.toLowerCase().includes(t) ||
        String(getBatchCode(p)).toLowerCase().includes(t) || p.productType?.toLowerCase().includes(t)
      );
    });
    setFilteredProducts(kept.flatMap(g => g.batches));
  }, [searchTerm, products, showZeroStock, getExpectedRemaining, scopeFilter, stockGroup, productScope, usedFilter, usedTotals]);

  // ── History fetch ──────────────────────────────────────────────────────────

  // Every price batch of `product` (the original plus its new-price copies),
  // oldest first — Stock History shows them as one product.
  const getHistoryGroup = useCallback((product) => {
    if (!product) return [];
    const key = getBatchGroupKey(product);
    const group = products
      .filter(p => getBatchGroupKey(p) === key)
      .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());
    return group.length ? group : [product];
  }, [products]);

  const fetchProductHistory = useCallback(async (product) => {
    const batches = getHistoryGroup(product);
    const ids = new Set(batches.map(b => b.id));
    setProductHistoryLoading(true);
    setProductHistoryEntries([]);
    setMonthlySummary([]);
    try {
      const [soldSnap, txSnap, historySnap, maghsalSnap] = await Promise.all([
        get(ref(database, 'SoldItems')),
        get(ref(database, 'transactions')),
        get(ref(database, 'stockCheckHistory')),
        get(ref(database, 'maghsalEntries')),
      ]);

      const events = [];

      // All sales for this product
      if (soldSnap.exists()) {
        Object.values(soldSnap.val()).forEach(item => {
          if (isStockLikeStatus(item.paymentStatus)) return;
          // By productId when present — a shared barcode would otherwise pull
          // another price batch's sales into this one's history.
          if (!ids.has(getProductKey(item))) return;
          events.push({
            batchId: getProductKey(item),
            date: item.dateScanned || item.createdAt || null,
            type: 'Sale',
            qty: -(toNumber(item.quantity)),
            paymentStatus: item.paymentStatus,
            isCheckEvent: false,
          });
        });
      }

      // Maghsal entries store consumed items separately from legacy SoldItems.
      if (maghsalSnap.exists()) {
        Object.values(maghsalSnap.val()).forEach(entry => {
          const date = entry.date || entry.createdAt || null;
          const conList = Array.isArray(entry.consumablesUsed) ? entry.consumablesUsed : [];
          const goodList = Array.isArray(entry.goodsSold) ? entry.goodsSold : [];

          conList.forEach(line => {
            if (!ids.has(line.productId)) return;
            events.push({
              batchId: line.productId,
              date,
              type: 'Used',
              qty: -(toNumber(line.quantity)),
              paymentStatus: entry.paymentStatus,
              note: entry.customerName ? `Used for ${entry.customerName}` : 'Used in Maghsal',
              isCheckEvent: false,
            });
          });

          goodList.forEach(line => {
            if (!ids.has(line.productId)) return;
            events.push({
              batchId: line.productId,
              date,
              type: 'Sale',
              qty: -(toNumber(line.quantity)),
              paymentStatus: entry.paymentStatus,
              note: entry.customerName ? `Sold to ${entry.customerName}` : 'Sold in Maghsal',
              isCheckEvent: false,
            });
          });
        });
      }

      // All restocks (transactions) for this product — all statuses
      if (txSnap.exists()) {
        Object.values(txSnap.val()).forEach(tx => {
          // A restock confirmed at a new price lands in the batch recorded as
          // resolvedProductId, not the product it was entered against.
          const txBatchId = String(tx.resolvedProductId || getProductKey(tx));
          if (!ids.has(txBatchId)) return;
          events.push({
            batchId: txBatchId,
            date: tx.dateScanned || null,
            type: 'Restock',
            qty: toNumber(tx.quantity),
            paymentStatus: tx.paymentStatus,
            isCheckEvent: false,
          });
        });
      }

      // History events: stock checks, inaccurate checks, held, restored, deleted
      if (historySnap.exists()) {
        Object.entries(historySnap.val()).forEach(([monthKey, monthData]) => {
          if (!monthData || typeof monthData !== 'object') return;
          Object.entries(monthData).forEach(([entryKey, entry]) => {
            if (!ids.has(entry.productId)) return;
            const historyKey = { monthKey, key: entryKey };
            if (entry.status === 'accurate') {
              events.push({
                batchId: entry.productId,
                date: entry.checkedAt,
                type: 'Stock Check',
                qty: null,
                setTo: toNumber(entry.countedQuantity),
                paymentStatus: null,
                isCheckEvent: true,
                isInfoEvent: false,
                historyKey,
              });
            } else if (entry.status === 'inaccurate') {
              events.push({
                batchId: entry.productId,
                date: entry.checkedAt,
                type: 'Inaccurate Check',
                qty: 0,
                note: `System: ${entry.systemQuantity ?? '?'}, Counted: ${entry.countedQuantity ?? '?'}`,
                paymentStatus: null,
                isCheckEvent: false,
                isInfoEvent: true,
                historyKey,
              });
            } else if (entry.status === 'held') {
              events.push({
                batchId: entry.productId,
                date: entry.checkedAt,
                type: 'Held',
                qty: 0,
                paymentStatus: null,
                isCheckEvent: false,
                isInfoEvent: true,
              });
            } else if (entry.status === 'restored') {
              events.push({
                batchId: entry.productId,
                date: entry.checkedAt,
                type: 'Restored',
                qty: 0,
                paymentStatus: null,
                isCheckEvent: false,
                isInfoEvent: true,
              });
            } else if (entry.status === 'deleted') {
              events.push({
                batchId: entry.productId,
                date: entry.checkedAt,
                type: 'Deleted',
                qty: 0,
                paymentStatus: null,
                isCheckEvent: false,
                isInfoEvent: true,
              });
            }
          });
        });
      }

      // Sort all events ascending by date
      events.sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0));

      // Each price batch keeps its own running balance — a stock check sets
      // only its own batch — and the timeline shows their total.
      // A batch with stock checks starts unknown until its first check. One
      // without checks walks backwards from today's remaining stock (the Stock
      // Checker's number); products.quantity alone isn't today's stock since
      // sales are never subtracted from it.
      const balances = {};
      const known = {};
      batches.forEach(b => {
        const own = events.filter(e => e.batchId === b.id);
        if (own.some(e => e.isCheckEvent)) {
          balances[b.id] = 0;
          known[b.id] = false;
          return;
        }
        const out = own.filter(e => e.type === 'Sale' || e.type === 'Used').reduce((s, e) => s + Math.abs(e.qty), 0);
        const restocked = own.filter(e => e.type === 'Restock').reduce((s, e) => s + e.qty, 0);
        balances[b.id] = getExpectedRemaining(b) + out - restocked;
        known[b.id] = true;
      });
      const total = () => batches.reduce((s, b) => s + balances[b.id], 0);
      const allKnown = () => batches.every(b => known[b.id]);
      const priceLabel = (id) => {
        if (batches.length < 2) return null;
        const b = batches.find(x => x.id === id);
        return b ? `$${toNumber(b.itemCost).toFixed(2)}` : null;
      };

      // Forward walk — compute stockAfter and balanceBefore for every event
      const walked = events.map(event => {
        const balanceBefore = total();
        if (event.isCheckEvent) {
          balances[event.batchId] = event.setTo;
          known[event.batchId] = true;
        } else if (!event.isInfoEvent) {
          balances[event.batchId] += (event.qty || 0);
        }
        return { ...event, priceLabel: priceLabel(event.batchId), balanceBefore, stockAfter: total(), balanceKnown: allKnown() };
      });

      // Build monthly summary
      const monthMap = {};
      walked.forEach(event => {
        if (!event.date) return;
        const d = new Date(event.date);
        if (isNaN(d.getTime())) return;
        const key   = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        const label = d.toLocaleString('default', { month: 'long', year: 'numeric' });
        if (!monthMap[key]) {
          monthMap[key] = { key, label, openingStock: event.balanceBefore, openingKnown: !event.isCheckEvent && event.balanceKnown, sold: 0, used: 0, restocked: 0, closingStock: event.stockAfter, closingKnown: event.balanceKnown };
        } else {
          monthMap[key].closingStock = event.stockAfter;
          monthMap[key].closingKnown = event.balanceKnown;
        }
        if (event.type === 'Sale')    monthMap[key].sold      += Math.abs(event.qty || 0);
        if (event.type === 'Used')    monthMap[key].used      += Math.abs(event.qty || 0);
        if (event.type === 'Restock') monthMap[key].restocked += (event.qty || 0);
      });

      setMonthlySummary(Object.values(monthMap).sort((a, b) => b.key.localeCompare(a.key)));

      // Reverse for newest-first display
      walked.reverse();
      setProductHistoryEntries(walked);
    } catch (err) { console.error(err); showError('Failed to load product history.'); }
    finally { setProductHistoryLoading(false); }
  }, [showError, isStockLikeStatus, getProductKey, getExpectedRemaining, getHistoryGroup]);

  // Removes a mistaken Stock Check / Inaccurate Check entry from the audit
  // log. This only cleans up the history timeline — it does not touch the
  // live products/{id}.quantity, which should already have been corrected
  // separately (e.g. via another accurate check or the direct quantity edit).
  const handleDeleteHistoryEntry = async (entry) => {
    if (!entry.historyKey) return;
    const confirmed = await confirm({
      title: 'Delete this history entry?',
      message: `Remove the "${entry.type}" entry from ${formatDate(entry.date)} (${entry.isCheckEvent ? `set to ${entry.setTo}` : entry.note})? This only removes it from the history log.`,
    });
    if (!confirmed) return;
    try {
      await remove(ref(database, `stockCheckHistory/${entry.historyKey.monthKey}/${entry.historyKey.key}`));
      logActivity(user, { section: 'Stock', action: 'Deleted', summary: `Deleted a stock history entry (${entry.type}, ${formatDate(entry.date)})` });
      showSuccess('History entry deleted.');
      if (historySelectedProduct) fetchProductHistory(historySelectedProduct);
    } catch (err) { console.error(err); showError('Failed to delete history entry.'); }
  };

  const fetchArchives = useCallback(async () => {
    setArchivesLoading(true);
    try {
      const snap = await get(ref(database, 'stockArchives'));
      if (!snap.exists()) {
        setArchivesData([]);
        setSelectedArchive(null);
        setSelectedArchiveId('');
        return;
      }

      const list = Object.entries(snap.val())
        .map(([key, value]) => ({
          key,
          archivedAt: value.archivedAt || key,
          summary: value.summary || {},
        }))
        .sort((a, b) => new Date(b.archivedAt) - new Date(a.archivedAt));

      setArchivesData(list);
      if (list.length > 0) {
        setSelectedArchiveId((prev) => (
          prev && list.some((archive) => archive.key === prev) ? prev : list[0].key
        ));
      }
    } catch (err) {
      console.error(err);
      showError('Failed to load archives.');
    } finally {
      setArchivesLoading(false);
    }
  }, [showError]);

  const fetchArchiveDetails = useCallback(async (archiveId) => {
    if (!archiveId) { setSelectedArchive(null); return; }
    setArchiveDetailLoading(true);
    try {
      const snap = await get(ref(database, `stockArchives/${archiveId}`));
      if (snap.exists()) {
        setSelectedArchive({ key: archiveId, ...snap.val() });
      } else {
        setSelectedArchive(null);
      }
    } catch (err) {
      console.error(err);
      showError('Failed to load archive details.');
    } finally {
      setArchiveDetailLoading(false);
    }
  }, [showError]);

  useEffect(() => {
    if (activeTab === 'archives') fetchArchives();
  }, [activeTab, fetchArchives]);

  useEffect(() => {
    if (activeTab === 'archives') fetchArchiveDetails(selectedArchiveId);
  }, [activeTab, selectedArchiveId, fetchArchiveDetails]);

  useEffect(() => {
    if (activeTab !== 'archives') return;
    setArchiveDetailView('products');
    setArchiveSearchTerm('');
  }, [activeTab, selectedArchiveId]);
  
  
  useEffect(() => {
    if (!scannerOpen || scannerPaused) return;

    const codeReader = new BrowserMultiFormatReader();
    codeReaderRef.current = codeReader;

    codeReader.decodeFromVideoDevice(null, scannerRef.current, (result) => {
      if (!result) return;
      if (scanCoolRef.current) return;
      scanCoolRef.current = setTimeout(() => { scanCoolRef.current = null; }, 2500);

      const barcode = result.getText();
      // Match on the physical `barcode` field (falling back to `id` only for
      // legacy records that never had one) — matching on `id` alone missed
      // every price-duplicate batch, since a new batch gets a fresh
      // Firebase-generated id that isn't the barcode anymore.
      const anchor = products.find(p => p.id === barcode || getBatchCode(p) === barcode);
      let found = anchor;
      if (anchor) {
        const groupKey = getBatchGroupKey(anchor);
        const siblings = products
          .filter(p => getBatchGroupKey(p) === groupKey)
          .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());
        // FIFO: the oldest sibling that still has stock, or the newest one
        // if every batch is exhausted (still lets a count be recorded).
        found = siblings.find((p) => getExpectedRemaining(p) > 0) || siblings[siblings.length - 1] || anchor;
      }
      if (found) {
        setScannerPaused(true);
        setScannedProduct(found);
        setScanQty('');
        setScanStatus(`Found: ${found.name}`);
      } else {
        setScanStatus(`Barcode "${barcode}" not found in products.`);
        setTimeout(() => setScanStatus('Align barcode within the frame.'), 2500);
      }
    }, { tryHarder: false, constraints: { video: { facingMode: 'environment', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15 } } } })
    .catch(err => { console.error('Camera init failed:', err); setScanStatus('Camera failed. Check permissions.'); });

    return () => {
      if (scanCoolRef.current) { clearTimeout(scanCoolRef.current); scanCoolRef.current = null; }
      if (codeReaderRef.current) { codeReaderRef.current.reset(); codeReaderRef.current = null; }
    };
  }, [scannerOpen, scannerPaused, products, getExpectedRemaining]);

  useEffect(() => {
    if (!scannerOpen) {
      if (scanCoolRef.current) { clearTimeout(scanCoolRef.current); scanCoolRef.current = null; }
      if (codeReaderRef.current) { codeReaderRef.current.reset(); codeReaderRef.current = null; }
      setScannerPaused(false); setScannedProduct(null); setScanQty(''); setScanDate('');
      setScanStatus('Align barcode within the frame.');
    }
  }, [scannerOpen]);

  // ── Actions: scan modal ────────────────────────────────────────────────────

  const resetScan = () => {
    setScannedProduct(null); setScanQty(''); setScanDate(''); setScannerPaused(false);
    setScanStatus('Align barcode within the frame.');
  };

  const handleScanAccurate = async () => {
    const counted = parseFloat(scanQty);
    if (isNaN(counted) || scanQty === '') { showError('Enter a counted quantity first.'); return; }
    try {
      const group = groupOf(scannedProduct);
      await checkGroup(group, counted, 'accurate', dateStrToISO(scanDate || todayStr()));
      showSuccess(`✓ "${group.root.name}" updated to ${counted}.`);
      resetScan();
    } catch (err) { console.error(err); showError('Failed to update.'); }
  };

  const handleScanInaccurate = async () => {
    const counted = parseFloat(scanQty);
    if (isNaN(counted) || scanQty === '') { showError('Enter a counted quantity first.'); return; }
    try {
      const group = groupOf(scannedProduct);
      await checkGroup(group, counted, 'pending', dateStrToISO(scanDate || todayStr()));
      showSuccess(`"${group.root.name}" flagged for reconfirmation.`);
      resetScan();
    } catch (err) { console.error(err); showError('Failed to save.'); }
  };

  // ── Actions: hold ─────────────────────────────────────────────────────────

  // Holds every price batch of the product.
  const handleHoldProduct = async (group) => {
    const { root, batches } = group;
    const confirmed = await confirm({
      title: 'Hold Product?',
      message: `Hold "${root.name}"${batches.length > 1 ? ` (all ${batches.length} prices)` : ''}? It will move to the Held section in Product Management.`,
      confirmLabel: 'Yes, Hold',
      danger: false,
    });
    if (!confirmed) return;
    try {
      const heldAt = new Date().toISOString();
      for (const product of batches) {
        await pushHistory(product.id, product.name, toNumber(product.quantity), toNumber(product.quantity), 'held', heldAt);
        // Flag it as held rather than deleting it — the product record stays
        // in `products/` untouched; only the Delete button removes a product.
        await update(ref(database, `products/${product.id}`), { held: true, heldDate: heldAt });
      }
      const ids = new Set(batches.map(b => b.id));
      logActivity(user, { section: 'Products', action: 'Held', summary: `Put product "${root.name}" on hold`, details: { id: root.id, ids: [...ids] } });
      setProducts(prev => prev.map(p => (ids.has(p.id) ? { ...p, held: true, heldDate: heldAt } : p)));
      showSuccess(`"${root.name}" moved to Held.`);
    } catch (err) { console.error(err); showError('Failed to hold product.'); }
  };

  // ── Actions: table ─────────────────────────────────────────────────────────

  // Plain direct override — no accurate/inaccurate workflow, no expected-qty
  // gating. Whatever the user types is written to products/{id}.quantity as-is.
  const startEditQty = (product) => {
    setEditingQtyId(product.id);
    setEditQtyValue(String(product.quantity ?? 0));
  };

  const cancelEditQty = () => {
    setEditingQtyId(null);
    setEditQtyValue('');
  };

  const saveEditQty = async (product) => {
    const newQty = parseFloat(editQtyValue);
    if (isNaN(newQty)) { showError('Enter a valid quantity.'); return; }
    try {
      await update(ref(database, `products/${product.id}`), { quantity: newQty });
      logActivity(user, { section: 'Stock', action: 'Edited', summary: `Changed quantity of "${product.name}" from ${toNumber(product.quantity)} to ${newQty}`, details: { id: product.id, changes: { quantity: { from: toNumber(product.quantity), to: newQty } } } });
      setProducts(prev => prev.map(p => p.id === product.id ? { ...p, quantity: newQty } : p));
      setEditingQtyId(null);
      setEditQtyValue('');
      showSuccess(`"${product.name}" quantity set to ${newQty}.`);
    } catch (err) { console.error(err); showError('Failed to update quantity.'); }
  };

  // The non-held price batches of `product`'s group, as a groupBatches entry.
  const groupOf = (product) => {
    const key = getBatchGroupKey(product);
    return groupBatches(products.filter(p => !p.held && getBatchGroupKey(p) === key))[0]
      || { key, root: product, batches: [product] };
  };

  // Splits a physical count for the whole product across its price batches.
  // Older stock is sold first, so what's left on the shelf is the newest:
  // fill the newest batch up to its expected remaining, then the next older
  // one, and so on; anything beyond every batch's expected stock goes on the
  // newest.
  const splitCount = (batches, counted) => {
    const newestFirst = [...batches].reverse();
    const split = {};
    let left = counted;
    newestFirst.forEach(b => {
      const take = Math.max(0, Math.min(getExpectedRemaining(b), left));
      split[b.id] = take;
      left -= take;
    });
    if (left > 0) split[newestFirst[0].id] += left;
    return split;
  };

  // Records a check on every batch of `group` — 'accurate' sets each batch's
  // quantity to its share of `counted`; 'pending' flags it for review. Each
  // batch keeps its own stockChecks/history record, so per-price stock and
  // the Stock History timeline stay correct.
  const checkGroup = async (group, counted, status, checkedAt) => {
    const { root, batches } = group;
    const split = splitCount(batches, counted);
    const expectedById = Object.fromEntries(batches.map(b => [b.id, getExpectedRemaining(b)]));
    const expected = Object.values(expectedById).reduce((sum, q) => sum + q, 0);
    const ids = new Set(batches.map(b => b.id));

    for (const b of batches) {
      const checkData = {
        productName: b.name, systemQuantity: expectedById[b.id],
        countedQuantity: split[b.id], status, checkedAt,
      };
      if (status === 'accurate') {
        await update(ref(database, `products/${b.id}`), { quantity: split[b.id] });
      }
      await update(ref(database, `stockChecks/${b.id}`), checkData);
      await pushHistory(b.id, b.name, expectedById[b.id], split[b.id], status === 'accurate' ? 'accurate' : 'inaccurate', checkedAt);
    }

    const details = { id: root.id, expected, counted, ...(batches.length > 1 ? { split } : {}) };
    if (status === 'accurate') {
      logActivity(user, { section: 'Stock', action: 'Stock check', summary: `Stock check: "${root.name}" marked accurate, quantity set to ${counted} (expected ${expected})`, details });
      const without = (prev) => { const n = { ...prev }; ids.forEach(id => delete n[id]); return n; };
      setProducts(prev => prev.map(p => ids.has(p.id) ? { ...p, quantity: split[p.id] } : p));
      setSoldTotals(without);
      setUsedTotals(without);
      setLegacyAdjustedUsedTotals(without);
      setPendingChecks(prev => prev.filter(c => !ids.has(c.id)));
    } else {
      logActivity(user, { section: 'Stock', action: 'Stock check', summary: `Stock check: "${root.name}" flagged inaccurate — counted ${counted}, expected ${expected}`, details });
      setPendingChecks(prev => [
        ...prev.filter(c => !ids.has(c.id)),
        ...batches.map(b => ({
          id: b.id, productName: b.name, systemQuantity: expectedById[b.id],
          countedQuantity: split[b.id], status: 'pending', checkedAt,
        })),
      ]);
    }
    setAllCheckedProductIds(prev => new Set([...prev, ...ids]));
  };

  const clearRowInputs = (key) => {
    setCountedQty(prev => { const n = { ...prev }; delete n[key]; return n; });
    setCheckDate(prev => { const n = { ...prev }; delete n[key]; return n; });
  };

  const handleAccurate = async (group) => {
    const counted = parseFloat(countedQty[group.key]);
    if (!countedQty[group.key] || isNaN(counted)) { showError(`Enter a counted qty for "${group.root.name}" first.`); return; }
    try {
      await checkGroup(group, counted, 'accurate', dateStrToISO(checkDate[group.key] || todayStr()));
      clearRowInputs(group.key);
      showSuccess(`✓ "${group.root.name}" updated to ${counted}.`);
    } catch (err) { console.error(err); showError('Failed to update stock.'); }
  };

  const handleInaccurate = async (group) => {
    const counted = parseFloat(countedQty[group.key]);
    if (!countedQty[group.key] || isNaN(counted)) { showError(`Enter a counted qty for "${group.root.name}" first.`); return; }
    try {
      await checkGroup(group, counted, 'pending', dateStrToISO(checkDate[group.key] || todayStr()));
      clearRowInputs(group.key);
      showSuccess(`"${group.root.name}" flagged for reconfirmation.`);
    } catch (err) { console.error(err); showError('Failed to save check.'); }
  };

  const handleRestoreArchive = async () => {
    if (!selectedArchive) {
      showError('Select an archive first.');
      return;
    }

    const confirmed = await confirm({
      title: 'Restore Archive?',
      message: `Restore archive from ${formatDate(selectedArchive.archivedAt)}? This will overwrite current live products, SoldItems, stockChecks, and stockCheckHistory.`,
      confirmLabel: 'Yes, Restore',
    });
    if (!confirmed) return;

    setIsRestoring(true);
    try {
      const productsPayload = objCount(selectedArchive.products) ? selectedArchive.products : null;
      const soldItemsPayload = objCount(selectedArchive.soldItems) ? selectedArchive.soldItems : null;
      const checksPayload = objCount(selectedArchive.stockChecks) ? selectedArchive.stockChecks : null;
      const historyPayload = objCount(selectedArchive.stockCheckHistory) ? selectedArchive.stockCheckHistory : null;

      await Promise.all([
        set(ref(database, 'products'), productsPayload),
        set(ref(database, 'SoldItems'), soldItemsPayload),
        set(ref(database, 'stockChecks'), checksPayload),
        set(ref(database, 'stockCheckHistory'), historyPayload),
      ]);
      logActivity(user, { section: 'Stock', action: 'Restored archive', summary: `Restored stock archive from ${formatDate(selectedArchive.archivedAt)} — replaced live products, Oil sales and stock checks` });

      await fetchData();
      setCountedQty({});
      if (activeTab === 'archives') fetchArchives();

      showSuccess(`Archive restored successfully (${objCount(selectedArchive.products)} products).`);
    } catch (err) {
      console.error(err);
      if (err?.code === 'PERMISSION_DENIED') {
        showError('Permission denied. Check read/write rules for products, SoldItems, stockChecks, and stockCheckHistory.');
      } else {
        showError('Failed to restore archive. Please try again.');
      }
    } finally {
      setIsRestoring(false);
    }
  };

  // ── Render: product rows (Check + Pending tabs) ────────────────────────────

  const groupStats = (batches) => batches.reduce((t, b) => ({
    current: t.current + getCurrentStockForDisplay(b),
    movement: t.movement + getMovementTotal(b),
    expected: t.expected + getExpectedRemaining(b),
  }), { current: 0, movement: 0, expected: 0 });

  // Current Stock with the direct-edit pencil, for a single price batch.
  const renderEditableStock = (product) => (editingQtyId === product.id ? (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'flex-end' }}>
      <input
        type="number" autoFocus value={editQtyValue}
        onChange={e => setEditQtyValue(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter') saveEditQty(product); if (e.key === 'Escape') cancelEditQty(); }}
        className="edit-input"
        style={{ width: 80 }}
      />
      <span title="Save">
        <button className="btn-small btn-success" onClick={() => saveEditQty(product)}><IconSave /></button>
      </span>
      <span title="Cancel">
        <button className="btn-small" onClick={cancelEditQty}><IconX /></button>
      </span>
    </div>
  ) : (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <span className="quantity-cell">{getCurrentStockForDisplay(product)}</span>
      <button
        className="btn-small" title="Edit quantity directly"
        onClick={() => startEditQty(product)}
      ><IconEdit /></button>
    </span>
  ));

  // One row per product, with its price batches summed. A product with more
  // than one price can be expanded to show (and directly edit) each price.
  // Click-to-sort state for each table on this page (the tables are drawn by
  // the render helpers below, so the state lives up here).
  const checkSort = useSortState();
  const pendingSort = useSortState();
  const monthlySort = useSortState();
  const historyEntriesSort = useSortState();
  const archivedProductsSort = useSortState();
  const archivedSoldSort = useSortState();
  const archivedChecksSort = useSortState();
  const archivedHistorySort = useSortState();
  const archivesListSort = useSortState();
  const groupSortColumns = (pendingTab) => ({
    barcode: (g) => getBatchCode(g.root),
    name: (g) => g.root.name,
    type: (g) => g.root.productType,
    current: (g) => groupStats(g.batches).current,
    movement: (g) => groupStats(g.batches).movement,
    expected: (g) => groupStats(g.batches).expected,
    status: (g) => {
      const pendingIds = new Set(pendingChecks.map((c) => c.id));
      const isPending = g.batches.some((b) => pendingIds.has(b.id));
      if (!pendingTab) return isPending ? 'Pending' : 'OK';
      if (isPending) return 'Inaccurate';
      if (g.batches.some((b) => !allCheckedProductIds.has(b.id))) return 'Not Checked';
      return 'Stock-In Pending';
    },
  });

  const renderGroupRows = (group, { pendingTab = false } = {}) => {
    const { key, root, batches } = group;
    const multi = batches.length > 1;
    const expanded = multi && expandedGroups.has(key);
    const pendingIds = new Set(pendingChecks.map(c => c.id));
    const isPending = batches.some(b => pendingIds.has(b.id));
    const isUnchecked = batches.some(b => !allCheckedProductIds.has(b.id));
    const isPendingStockIn = batches.some(b => pendingStockInProductIds.has(b.id));
    const { current, movement, expected } = groupStats(batches);
    const inputVal = countedQty[key] ?? '';
    const counted = parseFloat(inputVal);
    const hasDiff = inputVal !== '' && counted !== expected;
    const split = multi && inputVal !== '' && !isNaN(counted) ? splitCount(batches, counted) : null;
    const toggle = () => setExpandedGroups(prev => {
      const n = new Set(prev);
      if (n.has(key)) n.delete(key); else n.add(key);
      return n;
    });
    const price = (b) => `$${toNumber(b.itemCost).toFixed(2)}`;

    return (
      <React.Fragment key={key}>
        <tr className={isPending ? 'row-warning' : (pendingTab ? 'row-info' : '')}>
          <td title={getBatchCode(root)}><span className="barcode-cell">{getBatchCode(root)}</span></td>
          <td title={root.name}>
            <span className="product-name-cell">{root.name}</span>
            {' '}
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{[...new Set(batches.map(price))].join(' / ')}</span>
            {multi ? (
              <button
                type="button" onClick={toggle}
                title={expanded ? 'Hide each price' : 'Show each price'}
                style={{ fontSize: 11, marginLeft: 6, padding: '1px 6px', borderRadius: 999, border: 'none', cursor: 'pointer', background: 'var(--surface-2, #e9f0fa)', color: 'var(--brand)', whiteSpace: 'nowrap' }}
              >
                {expanded ? '▾' : '▸'} {batches.length} prices
              </button>
            ) : <BatchTag product={root} />}
          </td>
          <td title={root.productType}><span className="type-cell">{root.productType}</span></td>
          <td className="text-right">
            {!pendingTab && !multi ? renderEditableStock(root) : <span className="quantity-cell">{current}</span>}
          </td>
          <td className="text-right">
            <span className="quantity-cell" style={{ color: movement > 0 ? '#dc3545' : '#6c757d' }}>{movement}</span>
          </td>
          <td className="text-right">
            <span className="quantity-cell" style={{ fontWeight: 700, color: expected < 0 ? '#dc3545' : '#198754' }}>
              {expected}
            </span>
          </td>
          <td className="text-right">
            <input
              type="number" min="0" placeholder="Enter count" value={inputVal}
              onChange={e => setCountedQty(prev => ({ ...prev, [key]: e.target.value }))}
              className="edit-input"
              style={{ width: 90, borderColor: hasDiff ? '#dc3545' : inputVal !== '' ? '#28a745' : undefined }}
            />
            {hasDiff && <div style={{ fontSize: 11, color: '#dc3545', marginTop: 2 }}>Δ {(counted - expected).toFixed(0)} vs expected</div>}
            {split && (
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }} title="How the count is split across prices (newest stock first)">
                {batches.map(b => `${price(b)}: ${split[b.id]}`).join(' · ')}
              </div>
            )}
            <input
              type="date" value={checkDate[key] ?? ''}
              max={todayStr()}
              onChange={e => setCheckDate(prev => ({ ...prev, [key]: e.target.value }))}
              style={{ marginTop: 4, width: 90, padding: '2px 4px', borderRadius: 4, border: `1px solid ${checkDate[key] ? '#ccc' : '#dc3545'}`, fontSize: 11 }}
              title="Select the date you physically checked this product"
            />
          </td>
          <td>
            {pendingTab ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                {isPending && <span className="status-badge status-stock"><IconAlertTriangle /> Inaccurate</span>}
                {!isPending && isUnchecked && <span className="status-badge status-stock-confirmed"><IconPackage /> Not Checked</span>}
                {isPendingStockIn && (
                  <span className="status-badge status-stock" title="Unconfirmed stock-in transaction awaiting confirmation in Transactions">
                    <IconClipboard /> Stock-In Pending
                  </span>
                )}
              </div>
            ) : (isPending
              ? <span className="status-badge status-stock"><IconAlertTriangle /> Pending</span>
              : <span className="status-badge status-confirmed"><IconCheck /> OK</span>)}
          </td>
          <td>
            <div className="action-buttons">
              {/* title on a wrapping span, not just the button — disabled
                  buttons suppress hover tooltips in some browsers */}
              <span title="Mark this count as Accurate">
                <button className="btn-small btn-success" onClick={() => handleAccurate(group)} disabled={!checkDate[key]}><IconCheck /></button>
              </span>
              <span title="Flag this count as Inaccurate for review">
                <button className="btn-small btn-danger" onClick={() => handleInaccurate(group)} disabled={!checkDate[key]}><IconXCircle /></button>
              </span>
              <span title="Hold this product (move to Held)">
                <button className="btn-small btn-warning" onClick={() => handleHoldProduct(group)}><IconPause /></button>
              </span>
            </div>
          </td>
        </tr>
        {expanded && batches.map(b => {
          const bExpected = getExpectedRemaining(b);
          const bMovement = getMovementTotal(b);
          return (
            <tr key={b.id} style={{ backgroundColor: 'var(--surface-2, #f8f9fa)' }}>
              <td></td>
              <td>
                <span style={{ fontSize: 12, color: 'var(--text-muted)', paddingLeft: 12 }}>↳ {price(b)}</span>
                <BatchTag product={b} />
              </td>
              <td></td>
              <td className="text-right">
                {pendingTab ? <span className="quantity-cell">{getCurrentStockForDisplay(b)}</span> : renderEditableStock(b)}
              </td>
              <td className="text-right">
                <span className="quantity-cell" style={{ color: bMovement > 0 ? '#dc3545' : '#6c757d' }}>{bMovement}</span>
              </td>
              <td className="text-right">
                <span className="quantity-cell" style={{ color: bExpected < 0 ? '#dc3545' : '#198754' }}>{bExpected}</span>
              </td>
              <td className="text-right">
                {split && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>→ {split[b.id]}</span>}
              </td>
              <td>
                {pendingIds.has(b.id) && <span className="status-badge status-stock" style={{ fontSize: 11 }}><IconAlertTriangle /> Pending</span>}
              </td>
              <td></td>
            </tr>
          );
        })}
      </React.Fragment>
    );
  };

  // ── Render: Check tab ──────────────────────────────────────────────────────

  const renderCheckTab = () => (
    <div className="stock-tab-panel">
      <div className="header-section stock-panel-header">
        <div className="header-left">
          <h2 className="section-title">Stock Checker</h2>
          <div className="stats-badge">{filteredGroups.length} Products</div>
          {scopedPendingCount > 0 && (
            <div className="stats-badge badge-amber">
              {scopedPendingCount} Pending
            </div>
          )}
        </div>
        <div className="header-right">
          <button onClick={() => setScannerOpen(true)} className="btn-primary">
            <IconCamera /> Scan Barcode
          </button>
          <button onClick={fetchData} className={`btn-secondary ${isLoading ? 'refreshing' : ''}`} disabled={isLoading}>
            <IconRefresh /> {isLoading ? 'Loading...' : 'Refresh'}
          </button>
        </div>
      </div>

      <div className="stock-search-card">
        <div className="search-input-group">
          <IconSearch />
          <input
            type="text"
            placeholder="Search by name, barcode or type..."
            value={searchTerm}
            onChange={e => setSearchTerm(e.target.value)}
            className="search-input stock-search-input"
          />
        </div>
        {stockGroup === 'maghsal' && (
          <div className="filter-actions" style={{ marginTop: 'var(--s-3)' }}>
            <button
              className={usedFilter === 'all' ? 'btn-primary' : 'btn-secondary'}
              onClick={() => setUsedFilter('all')}
            >
              All Items
            </button>
            <button
              className={usedFilter === 'used' ? 'btn-primary' : 'btn-secondary'}
              onClick={() => setUsedFilter('used')}
            >
              Used
            </button>
          </div>
        )}
      </div>

      <div className="table-section">
        <div className="table-card">
          <div className="table-container">
            <table className="data-table">
              <thead>
                <tr>
                  {checkSort.th('barcode', 'Barcode')}
                  {checkSort.th('name', 'Product Name')}
                  {checkSort.th('type', 'Type')}
                  {checkSort.th('current', 'Current Stock', { className: 'text-right' })}
                  {checkSort.th('movement', stockGroup === 'maghsal' ? 'Used Since Check' : 'Sold Since Check', { className: 'text-right', title: `${stockGroup === 'maghsal' ? 'Used' : 'Sold'} since last stock check (click to sort)` })}
                  {checkSort.th('expected', 'Expected Remaining', { className: 'text-right' })}
                  <th className="text-right">Counted Qty</th>
                  {checkSort.th('status', 'Status')}
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {applySort(filteredGroups, checkSort.sort, groupSortColumns(false)).map(group => renderGroupRows(group))}
              </tbody>
            </table>
          </div>
          {filteredGroups.length === 0 && !isLoading && (
            <div className="empty-table">
              <div className="empty-icon"><IconPackage /></div>
              <p>No products found{searchTerm ? ` for "${searchTerm}"` : ''}</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );

  // ── Render: Pending tab ────────────────────────────────────────────────────

  const renderPendingTab = () => {
    const pendingProductIds = new Set(pendingChecks.map(c => c.id));
    // Pending Review = Inaccurate (flagged wrong count) + Not Checked (no
    // check on record at all) + Stock-In Pending (an "Add Missing Item →
    // Stock" transaction still awaiting confirmation in Transactions). A
    // product can land here for more than one of these reasons at once, and
    // is listed once with all its prices if any of them qualifies.
    const groups = groupBatches(scopedProductsForGroup.filter(p => !p.held));
    const isInaccurate = (g) => g.batches.some(b => pendingProductIds.has(b.id));
    const isUnchecked = (g) => g.batches.some(b => !allCheckedProductIds.has(b.id));
    const isStockInPending = (g) => g.batches.some(b => pendingStockInProductIds.has(b.id));
    const pendingGroups = groups.filter(g => isInaccurate(g) || isUnchecked(g) || isStockInPending(g));
    const inaccurateCount = groups.filter(isInaccurate).length;
    const uncheckedCount  = groups.filter(g => !isInaccurate(g) && isUnchecked(g)).length;
    const stockInPendingCount = groups.filter(isStockInPending).length;

    return (
      <div className="stock-tab-panel">
        <div className="header-section stock-panel-header">
          <div className="header-left">
            <h2 className="section-title">Pending Review</h2>
            <div className="stats-badge badge-amber">{pendingGroups.length} Items</div>
            {inaccurateCount > 0 && (
              <div className="stats-badge badge-red">{inaccurateCount} Inaccurate</div>
            )}
            {uncheckedCount > 0 && (
              <div className="stats-badge badge-blue">{uncheckedCount} Not Checked</div>
            )}
            {stockInPendingCount > 0 && (
              <div className="stats-badge badge-amber" title="Has an unconfirmed 'Add Missing Item → Stock' transaction awaiting confirmation in Transactions">
                {stockInPendingCount} Stock-In Pending
              </div>
            )}
          </div>
          <div className="header-right">
            <button onClick={fetchData} className="btn-secondary" disabled={isLoading}><IconRefresh /> {isLoading ? 'Loading...' : 'Refresh'}</button>
          </div>
        </div>

        <div className="table-section">
          <div className="table-card">
            <div className="table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    {pendingSort.th('barcode', 'Barcode')}
                    {pendingSort.th('name', 'Product Name')}
                    {pendingSort.th('type', 'Type')}
                    {pendingSort.th('current', 'Current Stock', { className: 'text-right' })}
                    {pendingSort.th('movement', stockGroup === 'maghsal' ? 'Used Since Check' : 'Sold Since Check', { className: 'text-right', title: `${stockGroup === 'maghsal' ? 'Used' : 'Sold'} since last stock check (click to sort)` })}
                    {pendingSort.th('expected', 'Expected Remaining', { className: 'text-right' })}
                    <th className="text-right">Counted Qty</th>
                    {pendingSort.th('status', 'Status')}
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {applySort(pendingGroups, pendingSort.sort, groupSortColumns(true)).map(group => renderGroupRows(group, { pendingTab: true }))}
                </tbody>
              </table>
            </div>
            {pendingGroups.length === 0 && !isLoading && (
              <div className="empty-table">
                <div className="empty-icon"><IconCheckCircle /></div>
                <p>All products checked and confirmed!</p>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  // ── Render: History tab ────────────────────────────────────────────────────

  const renderHistoryTab = () => {
    const searchText = historySearch.trim().toLowerCase();
    // One suggestion per product: price batches collapse onto the original
    // (or the oldest batch, if the original is gone).
    const suggestions = [];
    if (searchText) {
      const seen = new Set();
      products.forEach(p => {
        const inGroup = stockGroup === 'maghsal'
          ? productScope(p) === 'maghsal'
          : productScope(p) !== 'maghsal';
        const matches = inGroup && (
          p.name?.toLowerCase().includes(searchText) ||
          p.id?.toLowerCase().includes(searchText) ||
          String(getBatchCode(p)).toLowerCase().includes(searchText)
        );
        const key = getBatchGroupKey(p);
        if (!matches || seen.has(key)) return;
        seen.add(key);
        suggestions.push(getHistoryGroup(p)[0]);
      });
    }
    const groupPrices = (group) => [...new Set(group.map(b => `$${toNumber(b.itemCost).toFixed(2)}`))].join(' / ');
    const historyGroup = getHistoryGroup(historySelectedProduct);

    const fromMs = historyDateFrom ? new Date(historyDateFrom).setHours(0, 0, 0, 0) : null;
    const toMs   = historyDateTo   ? new Date(historyDateTo).setHours(23, 59, 59, 999) : null;
    const displayedEntries = productHistoryEntries.filter(entry => {
      const t = new Date(entry.date || 0).getTime();
      if (fromMs && t < fromMs) return false;
      if (toMs   && t > toMs)   return false;
      return true;
    });

    const historyIsMaghsal     = historySelectedProduct ? productScope(historySelectedProduct) === 'maghsal' : stockGroup === 'maghsal';
    const totalSoldAllTime     = monthlySummary.reduce((s, m) => s + m.sold, 0);
    const totalUsedAllTime     = monthlySummary.reduce((s, m) => s + (m.used || 0), 0);
    const totalRestockedAllTime = monthlySummary.reduce((s, m) => s + m.restocked, 0);
    // productHistoryEntries is newest-first (reversed after the walk), so its
    // first item carries the stockAfter balance the timeline actually ends on.
    // Falling back to getExpectedRemaining (used by the Stock Checker tab) can
    // disagree with the timeline below since it derives "since last check" from
    // a different cutoff — that mismatch is what made this card look wrong.
    const latestHistoryEntry  = productHistoryEntries[0];
    const expectedNow         = latestHistoryEntry && latestHistoryEntry.balanceKnown
      ? latestHistoryEntry.stockAfter
      : historyGroup.reduce((sum, b) => sum + getExpectedRemaining(b), 0);
    const movementHistoryLabel = historyIsMaghsal ? 'Used' : 'Sold';
    const movementHistoryTotal = historyIsMaghsal ? totalUsedAllTime : totalSoldAllTime;

    const qtyBadge = (val, color) => (
      <span style={{ fontWeight: 700, fontSize: 18, color }}>{val}</span>
    );

    return (
      <div>
        {/* Search */}
        <div style={{ margin: '12px 0', position: 'relative' }}>
          <input
            type="text"
            placeholder="Search product by name or barcode..."
            value={historySearch}
            onChange={e => {
              setHistorySearch(e.target.value);
              setHistorySelectedProduct(null);
              setProductHistoryEntries([]);
              setMonthlySummary([]);
            }}
            style={{ width: '100%', padding: '8px 12px', borderRadius: 6, border: '1px solid #ccc', fontSize: 14, boxSizing: 'border-box' }}
          />
          {suggestions.length > 0 && !historySelectedProduct && (
            <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, background: '#fff', border: '1px solid #ccc', borderRadius: 6, zIndex: 100, maxHeight: 200, overflowY: 'auto', boxShadow: '0 4px 12px rgba(0,0,0,0.1)' }}>
              {suggestions.map(p => (
                <div
                  key={p.id}
                  onClick={() => { setHistorySelectedProduct(p); setHistorySearch(p.name); fetchProductHistory(p); }}
                  style={{ padding: '8px 12px', cursor: 'pointer', borderBottom: '1px solid #f0f0f0', fontSize: 14 }}
                  onMouseEnter={e => e.currentTarget.style.background = '#f8f9fa'}
                  onMouseLeave={e => e.currentTarget.style.background = '#fff'}
                >
                  <strong>{p.name}</strong>
                  <span style={{ color: '#888', fontSize: 12, marginLeft: 8 }}>— {getBatchCode(p)} · {groupPrices(getHistoryGroup(p))}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {!historySelectedProduct && (
          <div className="empty-table">
            <div className="empty-icon"><IconSearch /></div>
            <p>Search for a product above to view its full history.</p>
          </div>
        )}

        {historySelectedProduct && productHistoryLoading && (
          <div style={{ padding: 32, textAlign: 'center', color: '#888' }}><IconRefresh /> Loading history...</div>
        )}

        {historySelectedProduct && !productHistoryLoading && (
          <>
            {/* Summary cards */}
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
              <div style={{ flex: 1, minWidth: 140, background: '#f8f9fa', borderRadius: 10, padding: '12px 16px', border: '1px solid #dee2e6' }}>
                <div style={{ fontSize: 12, color: '#888', marginBottom: 4 }}>Product</div>
                <div style={{ fontWeight: 700, fontSize: 15 }}>{historySelectedProduct.name}</div>
                <div style={{ fontSize: 12, color: '#888', fontFamily: 'monospace' }}>
                  {getBatchCode(historySelectedProduct)} · {groupPrices(historyGroup)}
                  {historyGroup.length > 1 && ` (${historyGroup.length} prices combined)`}
                </div>
              </div>
              <div style={{ minWidth: 120, background: '#fff', borderRadius: 10, padding: '12px 16px', border: '2px solid #198754' }}>
                <div style={{ fontSize: 12, color: '#888', marginBottom: 4 }}>Current Stock</div>
                {qtyBadge(expectedNow, expectedNow > 0 ? '#198754' : '#dc3545')}
              </div>
              <div style={{ minWidth: 120, background: '#fff', borderRadius: 10, padding: '12px 16px', border: '1px solid #dee2e6' }}>
                <div style={{ fontSize: 12, color: '#888', marginBottom: 4 }}>Total {movementHistoryLabel} (all time)</div>
                {qtyBadge(movementHistoryTotal, '#dc3545')}
              </div>
              <div style={{ minWidth: 120, background: '#fff', borderRadius: 10, padding: '12px 16px', border: '1px solid #dee2e6' }}>
                <div style={{ fontSize: 12, color: '#888', marginBottom: 4 }}>Total Restocked (all time)</div>
                {qtyBadge(totalRestockedAllTime, '#0d6efd')}
              </div>
            </div>

            {/* Monthly summary table */}
            {monthlySummary.length > 0 && (
              <div className="table-section" style={{ marginBottom: 16 }}>
                <div className="table-card">
                  <div style={{ padding: '10px 16px 4px', fontWeight: 700, fontSize: 14 }}>Monthly Breakdown</div>
                  <div className="table-container">
                    <table className="data-table">
                      <thead>
                        <tr>
                          {monthlySort.th('month', 'Month')}
                          {monthlySort.th('opening', 'Opening Stock', { className: 'text-right' })}
                          {monthlySort.th('restocked', 'Restocked', { className: 'text-right' })}
                          {monthlySort.th('movement', movementHistoryLabel, { className: 'text-right' })}
                          {monthlySort.th('closing', 'Closing Stock', { className: 'text-right' })}
                        </tr>
                      </thead>
                      <tbody>
                        {applySort(monthlySummary, monthlySort.sort, {
                          month: (m) => m.key,
                          opening: (m) => (m.openingKnown ? m.openingStock : null),
                          restocked: (m) => m.restocked || 0,
                          movement: (m) => (historyIsMaghsal ? m.used : m.sold) || 0,
                          closing: (m) => (m.closingKnown ? m.closingStock : null),
                        }).map(m => (
                          <tr key={m.key}>
                            <td><span style={{ fontWeight: 600 }}>{m.label}</span></td>
                            <td className="text-right">
                              <span style={{ color: '#555' }}>{m.openingKnown ? m.openingStock : '—'}</span>
                            </td>
                            <td className="text-right">
                              <span style={{ color: m.restocked > 0 ? '#0d6efd' : '#aaa', fontWeight: m.restocked > 0 ? 700 : 400 }}>
                                {m.restocked > 0 ? `+${m.restocked}` : '—'}
                              </span>
                            </td>
                            <td className="text-right">
                              <span style={{ color: (historyIsMaghsal ? m.used : m.sold) > 0 ? '#dc3545' : '#aaa', fontWeight: (historyIsMaghsal ? m.used : m.sold) > 0 ? 700 : 400 }}>
                                {(historyIsMaghsal ? m.used : m.sold) > 0 ? (historyIsMaghsal ? m.used : m.sold) : '—'}
                              </span>
                            </td>
                            <td className="text-right">
                              <span style={{ fontWeight: 700, color: m.closingKnown ? (m.closingStock > 0 ? '#198754' : '#dc3545') : '#aaa' }}>
                                {m.closingKnown ? m.closingStock : '—'}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}

            {/* Date filter for event timeline */}
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', margin: '12px 0', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13, fontWeight: 700 }}>Filter Events:</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <label style={{ fontSize: 13, whiteSpace: 'nowrap' }}>From</label>
                <input type="date" value={historyDateFrom} onChange={e => setHistoryDateFrom(e.target.value)}
                  style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid #ccc', fontSize: 13 }} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <label style={{ fontSize: 13, whiteSpace: 'nowrap' }}>To</label>
                <input type="date" value={historyDateTo} onChange={e => setHistoryDateTo(e.target.value)}
                  style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid #ccc', fontSize: 13 }} />
              </div>
              {(historyDateFrom || historyDateTo) && (
                <button className="btn-secondary" onClick={() => { setHistoryDateFrom(''); setHistoryDateTo(''); }} style={{ fontSize: 13 }}>
                  <IconX /> Clear
                </button>
              )}
              <span style={{ fontSize: 12, color: '#888', marginLeft: 'auto' }}>{displayedEntries.length} of {productHistoryEntries.length} events</span>
            </div>

            {/* Full event timeline */}
            <div className="table-section">
              <div className="table-card">
                <div className="table-container">
                  {displayedEntries.length === 0 ? (
                    <div className="empty-table">
                      <div className="empty-icon"><IconClipboard /></div>
                      <p>No events found{(historyDateFrom || historyDateTo) ? ' for this date range' : ' for this product'}.</p>
                    </div>
                  ) : (
                    <table className="data-table">
                      <thead>
                        <tr>
                          {historyEntriesSort.th('date', 'Date')}
                          {historyEntriesSort.th('type', 'Type')}
                          {historyEntriesSort.th('qty', 'Qty Change', { className: 'text-right' })}
                          {historyEntriesSort.th('stockAfter', 'Stock After', { className: 'text-right' })}
                          {historyEntriesSort.th('status', 'Status')}
                          <th>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {applySort(displayedEntries, historyEntriesSort.sort, {
                          date: (e) => e.date,
                          type: (e) => (e.isCheckEvent ? 'Stock Check' : e.type),
                          qty: (e) => (e.isCheckEvent ? e.setTo : e.isInfoEvent ? null : e.qty),
                          stockAfter: (e) => (!e.isInfoEvent && e.balanceKnown ? e.stockAfter : null),
                          status: (e) => e.paymentStatus,
                        }).map((entry, i) => {
                          const rowBg = entry.isCheckEvent
                            ? '#e8f5e9'
                            : entry.type === 'Held' ? '#fff8e1'
                            : entry.type === 'Deleted' ? '#fdecea'
                            : entry.type === 'Restored' ? '#e8f0fe'
                            : entry.type === 'Inaccurate Check' ? '#fff3cd'
                            : undefined;

                          const typeBadge = () => {
                            if (entry.isCheckEvent)
                              return <span style={{ padding: '3px 8px', borderRadius: 12, fontSize: 12, fontWeight: 600, backgroundColor: '#d4edda', color: '#155724' }}><IconCheck /> Stock Check</span>;
                            if (entry.type === 'Sale')
                              return <span style={{ padding: '3px 8px', borderRadius: 12, fontSize: 12, fontWeight: 600, backgroundColor: '#fde8e8', color: '#c0392b' }}><IconArrowUp /> Sale</span>;
                            if (entry.type === 'Used')
                              return <span style={{ padding: '3px 8px', borderRadius: 12, fontSize: 12, fontWeight: 600, backgroundColor: '#fff3cd', color: '#856404' }}><IconArrowUp /> Used</span>;
                            if (entry.type === 'Restock')
                              return <span style={{ padding: '3px 8px', borderRadius: 12, fontSize: 12, fontWeight: 600, backgroundColor: '#e8f0fe', color: '#1a56db' }}><IconArrowDown /> Restock</span>;
                            if (entry.type === 'Held')
                              return <span style={{ padding: '3px 8px', borderRadius: 12, fontSize: 12, fontWeight: 600, backgroundColor: '#fff8e1', color: '#b45309' }}><IconPause /> Held</span>;
                            if (entry.type === 'Restored')
                              return <span style={{ padding: '3px 8px', borderRadius: 12, fontSize: 12, fontWeight: 600, backgroundColor: '#e8f0fe', color: '#1a56db' }}><IconCornerUpLeft /> Restored</span>;
                            if (entry.type === 'Deleted')
                              return <span style={{ padding: '3px 8px', borderRadius: 12, fontSize: 12, fontWeight: 600, backgroundColor: '#fdecea', color: '#c0392b' }}><IconX /> Deleted</span>;
                            if (entry.type === 'Inaccurate Check')
                              return <span style={{ padding: '3px 8px', borderRadius: 12, fontSize: 12, fontWeight: 600, backgroundColor: '#fff3cd', color: '#856404' }}><IconAlertTriangle /> Inaccurate Check</span>;
                            return null;
                          };

                          return (
                          <tr key={i} style={{ backgroundColor: rowBg }}>
                            <td><span className="date-cell">{formatDate(entry.date)}</span></td>
                            <td>
                              {typeBadge()}
                              {entry.priceLabel && <span style={{ color: '#888', fontSize: 12, marginLeft: 6 }}>{entry.priceLabel}</span>}
                            </td>
                            <td className="text-right">
                              {entry.isCheckEvent ? (
                                <span style={{ color: '#155724', fontWeight: 700 }}>Set to {entry.setTo}</span>
                              ) : entry.isInfoEvent ? (
                                <span style={{ color: '#888', fontSize: 12 }}>{entry.note || '—'}</span>
                              ) : (
                                <span style={{ color: entry.qty < 0 ? '#dc3545' : '#0d6efd', fontWeight: 700 }}>
                                  {entry.qty > 0 ? '+' : ''}{entry.qty}
                                </span>
                              )}
                            </td>
                            <td className="text-right">
                              {entry.isInfoEvent ? (
                                <span style={{ color: '#aaa' }}>—</span>
                              ) : entry.balanceKnown ? (
                                <span style={{ fontWeight: 600, color: entry.stockAfter <= 0 ? '#dc3545' : '#198754' }}>
                                  {entry.stockAfter}
                                </span>
                              ) : (
                                <span style={{ color: '#aaa' }}>—</span>
                              )}
                            </td>
                            <td>
                              {entry.paymentStatus && (
                                <span className={`status-badge status-${entry.paymentStatus?.toLowerCase()}`}>
                                  {entry.paymentStatus}
                                </span>
                              )}
                            </td>
                            <td>
                              {entry.historyKey && (
                                <span title="Delete this history entry (does not change current stock)">
                                  <button className="btn-small btn-danger" onClick={() => handleDeleteHistoryEntry(entry)}><IconTrash /></button>
                                </span>
                              )}
                            </td>
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    );
  };

  // ── Render: Archives tab ───────────────────────────────────────────────────

  const renderArchivesTab = () => {
    const selectedSummary = selectedArchive?.summary || {};
    const selectedProductsCount = selectedArchive
      ? (selectedSummary.productsArchived ?? objCount(selectedArchive.products))
      : 0;
    const selectedSoldItemsCount = selectedArchive
      ? (selectedSummary.soldItemsArchived ?? objCount(selectedArchive.soldItems))
      : 0;
    const selectedChecksCount = selectedArchive ? objCount(selectedArchive.stockChecks) : 0;
    const selectedPendingChecks = selectedArchive
      ? (selectedSummary.pendingChecksArchived
        ?? Object.values(selectedArchive.stockChecks || {}).filter(c => c?.status === 'pending').length)
      : 0;
    const selectedHistoryMonths = selectedArchive
      ? (selectedSummary.historyMonthsArchived ?? objCount(selectedArchive.stockCheckHistory))
      : 0;
    const selectedHistoryEntries = selectedArchive
      ? historyEntriesCount(selectedArchive.stockCheckHistory)
      : 0;

    const archivedProducts = selectedArchive
      ? Object.entries(selectedArchive.products || {})
        .map(([id, value]) => ({ id, ...value }))
        .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
      : [];

    const archivedSoldItems = selectedArchive
      ? Object.entries(selectedArchive.soldItems || {})
        .map(([id, value]) => ({ id, ...value }))
        .sort((a, b) => new Date(b.dateScanned || 0) - new Date(a.dateScanned || 0))
      : [];

    const archivedStockChecks = selectedArchive
      ? Object.entries(selectedArchive.stockChecks || {})
        .map(([id, value]) => ({ id, ...value }))
        .sort((a, b) => new Date(b.reconfirmedAt || b.checkedAt || 0) - new Date(a.reconfirmedAt || a.checkedAt || 0))
      : [];

    const archivedHistoryEntries = selectedArchive
      ? Object.entries(selectedArchive.stockCheckHistory || {})
        .flatMap(([month, monthData]) =>
          Object.entries(monthData || {}).map(([entryId, entry]) => ({
            id: `${month}:${entryId}`,
            month,
            ...entry,
          }))
        )
        .sort((a, b) => new Date(b.checkedAt || 0) - new Date(a.checkedAt || 0))
      : [];

    const searchText = archiveSearchTerm.trim().toLowerCase();

    const filteredArchivedProducts = archivedProducts.filter((product) => (
      matchesSearch(
        [product.id, product.name, product.productType, product.quantity, product.purchasePrice, product.salePrice],
        searchText
      )
    ));

    const filteredArchivedSoldItems = archivedSoldItems.filter((item) => (
      matchesSearch(
        [item.id, item.barcode, item.productId, item.name, item.productName, item.customerName, item.customer, item.quantity, item.dateScanned],
        searchText
      )
    ));

    const filteredArchivedChecks = archivedStockChecks.filter((check) => (
      matchesSearch(
        [check.id, check.productName, check.status, check.systemQuantity, check.countedQuantity, check.checkedAt, check.reconfirmedAt],
        searchText
      )
    ));

    const filteredArchivedHistory = archivedHistoryEntries.filter((entry) => (
      matchesSearch(
        [entry.id, entry.month, entry.productId, entry.productName, entry.status, entry.systemQuantity, entry.countedQuantity, entry.checkedAt],
        searchText
      )
    ));

    const archiveViewOptions = [
      { key: 'products', label: `Products (${archivedProducts.length})` },
      { key: 'soldItems', label: `Sold Items (${archivedSoldItems.length})` },
      { key: 'stockChecks', label: `Checks (${archivedStockChecks.length})` },
      { key: 'history', label: `History (${archivedHistoryEntries.length})` },
    ];

    const activeArchiveView = archiveViewOptions.some((option) => option.key === archiveDetailView)
      ? archiveDetailView
      : 'products';

    const activeViewLabel = activeArchiveView === 'products'
      ? 'products'
      : activeArchiveView === 'soldItems'
        ? 'sold items'
        : activeArchiveView === 'stockChecks'
          ? 'stock checks'
          : 'history entries';

    const totalRows = activeArchiveView === 'products'
      ? archivedProducts.length
      : activeArchiveView === 'soldItems'
        ? archivedSoldItems.length
        : activeArchiveView === 'stockChecks'
          ? archivedStockChecks.length
          : archivedHistoryEntries.length;

    const visibleRows = activeArchiveView === 'products'
      ? filteredArchivedProducts.length
      : activeArchiveView === 'soldItems'
        ? filteredArchivedSoldItems.length
        : activeArchiveView === 'stockChecks'
          ? filteredArchivedChecks.length
          : filteredArchivedHistory.length;

    const renderArchiveDetailsTable = () => {
      if (activeArchiveView === 'products') {
        if (filteredArchivedProducts.length === 0) {
          return (
            <div className="empty-table" style={{ padding: 26 }}>
              <div className="empty-icon"><IconSearch /></div>
              <p>No archived products match this search.</p>
            </div>
          );
        }

        return (
          <div className="table-container archive-table-container">
            <table className="data-table archive-table">
              <thead>
                <tr>
                  {archivedProductsSort.th('barcode', 'Barcode')}
                  {archivedProductsSort.th('name', 'Name')}
                  {archivedProductsSort.th('type', 'Type')}
                  {archivedProductsSort.th('quantity', 'Qty', { className: 'text-right' })}
                </tr>
              </thead>
              <tbody>
                {applySort(filteredArchivedProducts, archivedProductsSort.sort, {
                  barcode: (p) => getBatchCode(p),
                  name: (p) => p.name,
                  type: (p) => p.productType || 'General',
                  quantity: (p) => Number(p.quantity ?? 0),
                }).map((product) => (
                  <tr key={product.id}>
                    <td><span className="barcode-cell">{getBatchCode(product)}</span></td>
                    <td><span className="product-name-cell">{product.name || 'Unnamed'}</span></td>
                    <td><span className="type-cell">{product.productType || 'General'}</span></td>
                    <td className="text-right"><span className="quantity-cell">{product.quantity ?? 0}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }

      if (activeArchiveView === 'soldItems') {
        if (filteredArchivedSoldItems.length === 0) {
          return (
            <div className="empty-table" style={{ padding: 26 }}>
              <div className="empty-icon"><IconSearch /></div>
              <p>No archived sold items match this search.</p>
            </div>
          );
        }

        return (
          <div className="table-container archive-table-container">
            <table className="data-table archive-table">
              <thead>
                <tr>
                  {archivedSoldSort.th('date', 'Sold At')}
                  {archivedSoldSort.th('barcode', 'Barcode')}
                  {archivedSoldSort.th('product', 'Product')}
                  {archivedSoldSort.th('customer', 'Customer')}
                  {archivedSoldSort.th('quantity', 'Qty', { className: 'text-right' })}
                </tr>
              </thead>
              <tbody>
                {applySort(filteredArchivedSoldItems, archivedSoldSort.sort, {
                  date: (i) => i.dateScanned,
                  barcode: (i) => i.barcode || i.productId,
                  product: (i) => i.name || i.productName,
                  customer: (i) => i.customerName || i.customer,
                  quantity: (i) => parseFloat(i.quantity) || 0,
                }).map((item) => (
                  <tr key={item.id}>
                    <td><span className="date-cell">{formatDate(item.dateScanned)}</span></td>
                    <td><span className="barcode-cell">{item.barcode || item.productId || 'N/A'}</span></td>
                    <td><span className="product-name-cell">{item.name || item.productName || 'Unknown Product'}</span></td>
                    <td><span className="type-cell">{item.customerName || item.customer || '—'}</span></td>
                    <td className="text-right"><span className="quantity-cell">{parseFloat(item.quantity) || 0}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }

      if (activeArchiveView === 'stockChecks') {
        if (filteredArchivedChecks.length === 0) {
          return (
            <div className="empty-table" style={{ padding: 26 }}>
              <div className="empty-icon"><IconSearch /></div>
              <p>No archived stock checks match this search.</p>
            </div>
          );
        }

        return (
          <div className="table-container archive-table-container">
            <table className="data-table archive-table">
              <thead>
                <tr>
                  {archivedChecksSort.th('date', 'Checked At')}
                  {archivedChecksSort.th('barcode', 'Barcode')}
                  {archivedChecksSort.th('product', 'Product')}
                  {archivedChecksSort.th('status', 'Status')}
                  {archivedChecksSort.th('system', 'System Qty', { className: 'text-right' })}
                  {archivedChecksSort.th('counted', 'Counted Qty', { className: 'text-right' })}
                </tr>
              </thead>
              <tbody>
                {applySort(filteredArchivedChecks, archivedChecksSort.sort, {
                  date: (c) => c.reconfirmedAt || c.checkedAt,
                  barcode: (c) => c.id,
                  product: (c) => c.productName,
                  status: (c) => c.status,
                  system: (c) => Number(c.systemQuantity ?? 0),
                  counted: (c) => c.countedQuantity,
                }).map((check) => (
                  <tr key={check.id}>
                    <td><span className="date-cell">{formatDate(check.reconfirmedAt || check.checkedAt)}</span></td>
                    <td><span className="barcode-cell">{check.id}</span></td>
                    <td><span className="product-name-cell">{check.productName || 'Unnamed'}</span></td>
                    <td>
                      {check.status === 'pending' ? (
                        <span style={{ backgroundColor: '#fff3cd', color: '#856404', padding: '3px 8px', borderRadius: 12, fontSize: 12 }}>
                          Pending
                        </span>
                      ) : (
                        <span style={{ backgroundColor: '#e8f5e9', color: '#2e7d32', padding: '3px 8px', borderRadius: 12, fontSize: 12 }}>
                          Accurate
                        </span>
                      )}
                    </td>
                    <td className="text-right"><span className="quantity-cell">{check.systemQuantity ?? 0}</span></td>
                    <td className="text-right"><span className="quantity-cell">{check.countedQuantity ?? '—'}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }

      if (filteredArchivedHistory.length === 0) {
        return (
          <div className="empty-table" style={{ padding: 26 }}>
            <div className="empty-icon"><IconSearch /></div>
            <p>No archived history entries match this search.</p>
          </div>
        );
      }

      return (
        <div className="table-container archive-table-container">
          <table className="data-table archive-table">
            <thead>
              <tr>
                {archivedHistorySort.th('date', 'Checked At')}
                {archivedHistorySort.th('month', 'Month')}
                {archivedHistorySort.th('barcode', 'Barcode')}
                {archivedHistorySort.th('product', 'Product')}
                {archivedHistorySort.th('status', 'Status')}
                {archivedHistorySort.th('system', 'System Qty', { className: 'text-right' })}
                {archivedHistorySort.th('counted', 'Counted Qty', { className: 'text-right' })}
              </tr>
            </thead>
            <tbody>
              {applySort(filteredArchivedHistory, archivedHistorySort.sort, {
                date: (e) => e.checkedAt,
                month: (e) => e.month,
                barcode: (e) => e.productId,
                product: (e) => e.productName,
                status: (e) => e.status,
                system: (e) => Number(e.systemQuantity ?? 0),
                counted: (e) => e.countedQuantity,
              }).map((entry) => (
                <tr key={entry.id}>
                  <td><span className="date-cell">{formatDate(entry.checkedAt)}</span></td>
                  <td><span className="type-cell">{entry.month}</span></td>
                  <td><span className="barcode-cell">{entry.productId || 'N/A'}</span></td>
                  <td><span className="product-name-cell">{entry.productName || 'Unnamed'}</span></td>
                  <td>
                    {entry.status === 'accurate' ? (
                      <span style={{ backgroundColor: '#e8f5e9', color: '#2e7d32', padding: '3px 8px', borderRadius: 12, fontSize: 12 }}>
                        Accurate
                      </span>
                    ) : (
                      <span style={{ backgroundColor: '#fff3cd', color: '#856404', padding: '3px 8px', borderRadius: 12, fontSize: 12 }}>
                        Inaccurate
                      </span>
                    )}
                  </td>
                  <td className="text-right"><span className="quantity-cell">{entry.systemQuantity ?? 0}</span></td>
                  <td className="text-right"><span className="quantity-cell">{entry.countedQuantity ?? '—'}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    };

    return (
      <div>
        <div className="header-section">
          <div className="header-left">
            <h2 className="section-title">Archived Snapshots</h2>
            <div className="stats-badge">{archivesData.length} Archives</div>
          </div>
          <div className="header-right">
            <button onClick={fetchArchives} className="btn-secondary" disabled={archivesLoading}>
              {archivesLoading ? <><IconRefresh /> Loading...</> : <><IconRefresh /> Refresh</>}
            </button>
          </div>
        </div>

        <div className="archive-layout">
          <div className="table-section" style={{ marginTop: 0 }}>
            <div className="table-card">
              <div className="table-container archive-table-container">
                {archivesLoading ? (
                  <div style={{ padding: 32, textAlign: 'center', color: '#888' }}><IconRefresh /> Loading archives...</div>
                ) : (
                  <table className="data-table archive-table">
                    <thead>
                      <tr>
                        {archivesListSort.th('date', 'Archived At')}
                        {archivesListSort.th('products', 'Products', { className: 'text-right' })}
                        {archivesListSort.th('sold', 'Sold Items', { className: 'text-right' })}
                        {archivesListSort.th('pending', 'Pending Checks', { className: 'text-right' })}
                      </tr>
                    </thead>
                    <tbody>
                      {applySort(archivesData, archivesListSort.sort, {
                        date: (a) => a.archivedAt,
                        products: (a) => a.summary?.productsArchived,
                        sold: (a) => a.summary?.soldItemsArchived,
                        pending: (a) => a.summary?.pendingChecksArchived,
                      }).map((archive) => (
                        <tr
                          key={archive.key}
                          onClick={() => setSelectedArchiveId(archive.key)}
                          style={{
                            cursor: 'pointer',
                            backgroundColor: selectedArchiveId === archive.key ? '#e7f1ff' : undefined,
                          }}
                        >
                          <td><span className="date-cell">{formatDate(archive.archivedAt)}</span></td>
                          <td className="text-right"><span className="quantity-cell">{archive.summary?.productsArchived ?? '—'}</span></td>
                          <td className="text-right"><span className="quantity-cell">{archive.summary?.soldItemsArchived ?? '—'}</span></td>
                          <td className="text-right"><span className="quantity-cell">{archive.summary?.pendingChecksArchived ?? '—'}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
              {!archivesLoading && archivesData.length === 0 && (
                <div className="empty-table">
                  <div className="empty-icon"><IconArchive /></div>
                  <p>No archives found yet.</p>
                </div>
              )}
            </div>
          </div>

          <div className="table-section" style={{ marginTop: 0 }}>
            <div className="table-card">
              {archiveDetailLoading ? (
                <div style={{ padding: 32, textAlign: 'center', color: '#888' }}><IconRefresh /> Loading archive details...</div>
              ) : !selectedArchive ? (
                <div className="empty-table">
                  <div className="empty-icon"><IconFolderOpen /></div>
                  <p>Select an archive to view details.</p>
                </div>
              ) : (
                <div style={{ padding: 16 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 12 }}>
                    <h3 style={{ margin: 0 }}>Archive Details</h3>
                    <button
                      className="btn-warning"
                      onClick={handleRestoreArchive}
                      disabled={isRestoring || archiveDetailLoading}
                      title="Restore this archive to live products, sold items, checks, and history"
                    >
                      <IconRefresh /> {isRestoring ? 'Restoring...' : 'Restore This Archive'}
                    </button>
                  </div>
                  <div className="archive-summary-grid">
                    <div style={{ background: '#f8f9fa', borderRadius: 8, padding: '10px 12px' }}>
                      <div style={{ fontSize: 12, color: '#666' }}>Archived At</div>
                      <div style={{ fontWeight: 700 }}>{formatDate(selectedArchive.archivedAt)}</div>
                    </div>
                    <div style={{ background: '#f8f9fa', borderRadius: 8, padding: '10px 12px' }}>
                      <div style={{ fontSize: 12, color: '#666' }}>Products</div>
                      <div style={{ fontWeight: 700 }}>{selectedProductsCount}</div>
                    </div>
                    <div style={{ background: '#f8f9fa', borderRadius: 8, padding: '10px 12px' }}>
                      <div style={{ fontSize: 12, color: '#666' }}>Sold Items</div>
                      <div style={{ fontWeight: 700 }}>{selectedSoldItemsCount}</div>
                    </div>
                    <div style={{ background: '#f8f9fa', borderRadius: 8, padding: '10px 12px' }}>
                      <div style={{ fontSize: 12, color: '#666' }}>Stock Checks</div>
                      <div style={{ fontWeight: 700 }}>{selectedChecksCount} total / {selectedPendingChecks} pending</div>
                    </div>
                    <div style={{ background: '#f8f9fa', borderRadius: 8, padding: '10px 12px' }}>
                      <div style={{ fontSize: 12, color: '#666' }}>History Months</div>
                      <div style={{ fontWeight: 700 }}>{selectedHistoryMonths}</div>
                    </div>
                    <div style={{ background: '#f8f9fa', borderRadius: 8, padding: '10px 12px' }}>
                      <div style={{ fontSize: 12, color: '#666' }}>History Entries</div>
                      <div style={{ fontWeight: 700 }}>{selectedHistoryEntries}</div>
                    </div>
                  </div>
                  <div className="archive-detail-controls">
                    <div className="tab-navigation archive-view-nav">
                      {archiveViewOptions.map((option) => (
                        <button
                          key={option.key}
                          onClick={() => setArchiveDetailView(option.key)}
                          className={`tab-button ${activeArchiveView === option.key ? 'active' : ''}`}
                        >
                          <span className="tab-label">{option.label}</span>
                        </button>
                      ))}
                    </div>
                    <div className="archive-search-box">
                      <div className="search-input-group">
                        <input
                          type="text"
                          value={archiveSearchTerm}
                          onChange={(event) => setArchiveSearchTerm(event.target.value)}
                          className="search-input"
                          placeholder={`Search ${activeViewLabel}...`}
                        />
                        {archiveSearchTerm && (
                          <button className="search-clear" onClick={() => setArchiveSearchTerm('')} title="Clear search">
                            <IconX />
                          </button>
                        )}
                      </div>
                      <div className="archive-search-meta">{visibleRows} of {totalRows} shown</div>
                    </div>
                  </div>

                  {renderArchiveDetailsTable()}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  };


  // ── Render: Scanner modal ──────────────────────────────────────────────────

  const renderScannerModal = () => {
    // The scan checks the whole product — every price batch together.
    const scannedGroup = scannedProduct ? groupOf(scannedProduct) : null;
    const scannedStats = scannedGroup ? groupStats(scannedGroup.batches) : { current: 0, movement: 0, expected: 0 };
    const systemQty = scannedStats.current;
    const movementSinceCheck = scannedStats.movement;
    const movementLabel = scannedProduct ? getMovementLabel(scannedProduct).replace(' Since Check', '') : 'Sold';
    const expectedQty = scannedStats.expected;
    const enteredQty = toNumber(scanQty);
    const hasEnteredQty = scanQty !== '' && !Number.isNaN(parseFloat(scanQty));
    const qtyDiff = enteredQty - expectedQty;

    return (
      <div className="modal-overlay">
        <div className="modal" style={{ maxWidth: 460 }}>
          <div className="modal-header">
            <h3 className="modal-title"><IconCamera /> Scan Product Barcode</h3>
            <button className="modal-close" onClick={() => setScannerOpen(false)}><IconX /></button>
          </div>

          <div className="modal-content">
            {!scannedProduct && (
              <div style={{ position: 'relative', borderRadius: 10, overflow: 'hidden', background: '#000', marginBottom: 12 }}>
                <video ref={scannerRef} style={{ width: '100%', display: 'block' }} />
                <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
                  <div style={{ position: 'absolute', top: '25%', left: '15%', width: 28, height: 28, borderTop: '3px solid #28a745', borderLeft: '3px solid #28a745' }} />
                  <div style={{ position: 'absolute', top: '25%', right: '15%', width: 28, height: 28, borderTop: '3px solid #28a745', borderRight: '3px solid #28a745' }} />
                  <div style={{ position: 'absolute', bottom: '25%', left: '15%', width: 28, height: 28, borderBottom: '3px solid #28a745', borderLeft: '3px solid #28a745' }} />
                  <div style={{ position: 'absolute', bottom: '25%', right: '15%', width: 28, height: 28, borderBottom: '3px solid #28a745', borderRight: '3px solid #28a745' }} />
                </div>
              </div>
            )}

            <p style={{ textAlign: 'center', fontSize: 13, color: '#666', margin: '0 0 12px' }}>{scanStatus}</p>

            {scannedProduct && (
              <div style={{ background: '#f8f9fa', borderRadius: 10, padding: 16, border: '1px solid #dee2e6' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 15 }}>{scannedGroup.root.name}</div>
                    <div style={{ fontSize: 12, color: '#888', marginTop: 2 }}>
                      {getBatchCode(scannedGroup.root)}
                      {scannedGroup.batches.length > 1 && ` · ${scannedGroup.batches.length} prices combined`}
                    </div>
                    <div style={{ fontSize: 12, color: '#888' }}>{scannedProduct.productType}</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: 12, color: '#888' }}>Expected Qty</div>
                    <div style={{ fontWeight: 700, fontSize: 22, color: expectedQty < 0 ? '#dc3545' : '#198754' }}>{expectedQty}</div>
                    <div style={{ fontSize: 12, color: '#888', marginTop: 4 }}>
                      System {systemQty} • {movementLabel} {movementSinceCheck}
                    </div>
                  </div>
                </div>

                <label style={{ display: 'block', fontWeight: 600, fontSize: 13, marginBottom: 6 }}>
                  Counted Quantity <span style={{ color: '#dc3545' }}>*</span>
                </label>
                <input
                  type="number" min="0" autoFocus
                  value={scanQty}
                  onChange={e => setScanQty(e.target.value)}
                  placeholder="Enter physical count..."
                  style={{ width: '100%', padding: '8px 12px', borderRadius: 6, border: '1px solid #ccc', fontSize: 15, boxSizing: 'border-box' }}
                />
                <label style={{ display: 'block', fontWeight: 600, fontSize: 13, marginBottom: 4, marginTop: 12 }}>
                  Check Date <span style={{ fontWeight: 400, color: '#888', fontSize: 12 }}>(optional — defaults to today)</span>
                </label>
                <input
                  type="date"
                  value={scanDate}
                  max={todayStr()}
                  onChange={e => setScanDate(e.target.value)}
                  style={{ width: '100%', padding: '8px 12px', borderRadius: 6, border: '1px solid #ccc', fontSize: 14, boxSizing: 'border-box' }}
                />

                {hasEnteredQty && (
                  <div style={{ marginTop: 8, fontSize: 13, fontWeight: 600, color: qtyDiff === 0 ? '#198754' : '#dc3545' }}>
                    {qtyDiff === 0
                      ? 'Matches expected quantity'
                      : `Δ ${qtyDiff > 0 ? '+' : ''}${qtyDiff} vs expected`}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
                  <button className="btn-small btn-success" style={{ flex: 1, padding: '8px 0' }} onClick={handleScanAccurate} disabled={!scanDate}><IconCheck /> Accurate</button>
                  <button className="btn-small btn-danger" style={{ flex: 1, padding: '8px 0' }} onClick={handleScanInaccurate} disabled={!scanDate}><IconXCircle /> Inaccurate</button>
                </div>

                <button
                  onClick={() => { setScannedProduct(null); setScanQty(''); setScannerPaused(false); setScanStatus('Align barcode within the frame.'); }}
                  style={{ marginTop: 8, width: '100%', padding: '6px 0', background: 'none', border: '1px solid #ccc', borderRadius: 6, cursor: 'pointer', fontSize: 13, color: '#666' }}
                >
                  <IconCornerUpLeft /> Scan a different product
                </button>
              </div>
            )}
          </div>

          <div className="modal-footer">
            <button className="btn-secondary" onClick={() => setScannerOpen(false)}>Close Scanner</button>
          </div>
        </div>
      </div>
    );
  };

  // ── Main ───────────────────────────────────────────────────────────────────

  // Scoped to the active stock group so these header counts always match what
  // the Check / Pending tabs actually list below — previously these summed
  // across both Oil & Filter and Maghsal, which made the tabs look like they
  // were missing products whenever the other group also had pending items.
  // Counted per product (all its prices together), matching the rows below.
  const scopedGroups = groupBatches(scopedProductsForGroup);
  const pendingCheckIds = new Set(pendingChecks.map(c => c.id));
  const checkedProductsCount = scopedGroups.filter(g => g.batches.every(b => allCheckedProductIds.has(b.id))).length;
  const uncheckedProductsCount = Math.max(scopedGroups.length - checkedProductsCount, 0);
  const scopedPendingCount = scopedGroups.filter(g => g.batches.some(b => pendingCheckIds.has(b.id))).length;
  const filteredGroups = groupBatches(filteredProducts);
  const visibleStockQuantity = filteredProducts.reduce((sum, product) => sum + getCurrentStockForDisplay(product), 0);

  return (
    <div className="page-shell stock-shell">
      <PageHeader
        title="Stock"
        subtitle={stockGroup === 'maghsal'
          ? 'Maghsal stock — items used or sold during services.'
          : 'Oil & Filter stock — main inventory.'}
      />

      {/* Stock Group Selector */}
      <div className="stock-group-selector">
        <button
          type="button"
          className={`stock-group-button ${stockGroup === 'oil-filter' ? 'active' : ''}`}
          onClick={() => setStockGroup('oil-filter')}
        >
          <IconPackage />
          <span className="stock-group-label">
            <span className="stock-group-title">Oil &amp; Filter Stock</span>
            <span className="stock-group-sub">Oil, Filter, and other items</span>
          </span>
        </button>
        <button
          type="button"
          className={`stock-group-button ${stockGroup === 'maghsal' ? 'active' : ''}`}
          onClick={() => setStockGroup('maghsal')}
        >
          <IconPackage />
          <span className="stock-group-label">
            <span className="stock-group-title">Maghsal Stock</span>
            <span className="stock-group-sub">Items used or sold during services</span>
          </span>
        </button>
      </div>

      {successMessage && <div className="success-message"><span className="message-icon"><IconCheck /></span>{successMessage}</div>}
      {errorMessage   && <div className="error-message"><span className="message-icon"><IconAlertTriangle /></span>{errorMessage}</div>}

      <div className="summary-cards">
        <div className="summary-card highlight">
          <div className="summary-card-content">
            <span className="summary-card-label">Visible Stock Qty</span>
            <span className="summary-card-value">{visibleStockQuantity}</span>
          </div>
        </div>
        <div className="summary-card">
          <div className="summary-card-content">
            <span className="summary-card-label">Checked</span>
            <span className="summary-card-value" style={{ color: '#198754' }}>{checkedProductsCount}</span>
          </div>
        </div>
        <div className="summary-card">
          <div className="summary-card-content">
            <span className="summary-card-label">Pending</span>
            <span className="summary-card-value" style={{ color: '#c2740a' }}>{scopedPendingCount}</span>
          </div>
        </div>
        <div className="summary-card">
          <div className="summary-card-content">
            <span className="summary-card-label">Not Checked</span>
            <span className="summary-card-value">{uncheckedProductsCount}</span>
          </div>
        </div>
      </div>

      <div className="stock-primary-tabs tab-navigation">
        <button onClick={() => setActiveTab('check')}   className={`tab-button ${activeTab === 'check'   ? 'active' : ''}`}>
          <span className="tab-icon"><IconSearch /></span><span className="tab-label">Check Stock</span>
        </button>
        <button onClick={() => setActiveTab('pending')} className={`tab-button ${activeTab === 'pending' ? 'active' : ''}`}>
          <span className="tab-icon"><IconAlertTriangle /></span><span className="tab-label">Pending</span>
        </button>
        <button onClick={() => setActiveTab('history')} className={`tab-button ${activeTab === 'history' ? 'active' : ''}`}>
          <span className="tab-icon"><IconCalendar /></span><span className="tab-label">History</span>
        </button>
        <button onClick={() => setActiveTab('archives')} className={`tab-button ${activeTab === 'archives' ? 'active' : ''}`}>
          <span className="tab-icon"><IconArchive /></span><span className="tab-label">Archives</span>
        </button>
        <button
          onClick={() => setShowZeroStock(prev => !prev)}
          className={`tab-button ${showZeroStock ? 'active' : ''}`}
          title="All products show by default, including zero-stock ones. Enable this to narrow the list down to only zero-stock items."
        >
          <span className="tab-icon"><IconPackage /></span><span className="tab-label">Zero Stock Only</span>
        </button>
      </div>

      {/* Scope sub-filter (applies to Check / Pending views). Maghsal stock has
          no sub-categories so the row is hidden there. */}
      {(activeTab === 'check' || activeTab === 'pending') && stockGroup === 'oil-filter' && (
        <div className="stock-scope-tabs tab-navigation">
          <button onClick={() => setScopeFilter('all')} className={`tab-button ${scopeFilter === 'all' ? 'active' : ''}`}>
            <span className="tab-label">All</span>
          </button>
          <button onClick={() => setScopeFilter('oil')} className={`tab-button ${scopeFilter === 'oil' ? 'active' : ''}`}>
            <span className="tab-label">Oil</span>
          </button>
          <button onClick={() => setScopeFilter('filter')} className={`tab-button ${scopeFilter === 'filter' ? 'active' : ''}`}>
            <span className="tab-label">Filter</span>
          </button>
          <button onClick={() => setScopeFilter('other')} className={`tab-button ${scopeFilter === 'other' ? 'active' : ''}`}>
            <span className="tab-label">Other</span>
          </button>
        </div>
      )}

      <div className="tab-content">
        {activeTab === 'check'    && renderCheckTab()}
        {activeTab === 'pending'  && renderPendingTab()}
        {activeTab === 'history'  && renderHistoryTab()}
        {activeTab === 'archives' && renderArchivesTab()}
      </div>

      {scannerOpen && renderScannerModal()}
      {confirmDialog}
    </div>
  );
};

export default RemainingProducts;
