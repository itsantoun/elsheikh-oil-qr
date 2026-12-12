import React, { useContext, useEffect, useMemo, useState } from 'react';
import { useSortState, applySort } from '../utils/tableSort';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { database } from '../Auth/firebase';
import { ref, onValue, get, push, remove } from 'firebase/database';
import { UserContext } from '../Auth/userContext';
import '../CSS/soldItems.css';
import { saveBlobToExportFolder, ensureExportFolderPermission } from '../utils/exportFolder';
import { printPdfBlob } from '../utils/printPdf';
import {
  createReceiptDoc,
  addReceiptHeader,
  getReceiptDensity,
  receiptTableOptions,
  drawTotalsBlock,
  drawContinuationHeader,
  money,
} from '../utils/pdfReceipt';
import { useConfirmDialog } from '../Components/ConfirmDialog';
import { useExchangeRate, convertPrice } from '../utils/exchangeRate';
import { IconEye, IconTrash } from '../utils/icons';
import { getEmployeeDisplayName } from './employees';
import { buildCustomerIndex, recordCustomerId, recordCustomerName } from '../utils/customerLink';
import { logActivity, logExport } from '../utils/activityLog';

// ── Helpers ──────────────────────────────────────────────────────────────────
const toNumber = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

const formatCurrency = (v) =>
  Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const formatDate = (d) => {
  try {
    const date = new Date(d);
    if (isNaN(date.getTime())) return '—';
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    return `${day}-${month}-${date.getFullYear()}`;
  } catch { return '—'; }
};

// YYYY-MM-DD -> DD-MM-YYYY for labels/filenames
const isoToDisplay = (iso) => {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return `${d}-${m}-${y}`;
};

// Month key (YYYY-MM, local time) and its label, e.g. "October 2026".
const monthKeyOf = (d) => {
  const date = new Date(d);
  if (isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};
const monthLabelOf = (key) => {
  const [y, m] = key.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });
};

const isStockLikeStatus = (status) => String(status || '').toLowerCase().startsWith('stock');

// Mirrors fetchProducts.js: derive the broad type (oil / filter / maghsal / other).
const normalizeScope = (scope, productType = '') => {
  const value = String(scope || '').toLowerCase();
  const type = String(productType || '').toLowerCase();
  if (value === 'other') return 'other';
  if (value.startsWith('maghsal') || type === 'maghsal') return 'maghsal';
  if (value === 'filter' || type.includes('filter')) return 'filter';
  if (value === 'oil' || type.includes('oil')) return 'oil';
  return type ? 'other' : 'oil';
};

const SCOPE_TITLES = { oil: 'Oil', filter: 'Filter', maghsal: 'Maghsal' };
// Section display order — Oil first, then Filter, then Maghsal, then Water Filling/Distribution, then anything else.
const SECTION_RANK = { Oil: 0, Filter: 1, Maghsal: 2, 'Water Filling': 3, 'Water Distribution': 4 };
const sectionRank = (title) => (title in SECTION_RANK ? SECTION_RANK[title] : 99);

const WATER_FILLING_LABELS = { normal: 'Water Filling', small: 'Water Filling (Small)' };
const waterFillingItemLabel = (type) => WATER_FILLING_LABELS[type] || type || 'Water Filling';

// Oil/Filter per-item revenue (mirrors soldItems.js).
const getItemRevenue = (item) => {
  const quantity = toNumber(item.quantity);
  const parsedItemCost = parseFloat(item.itemCost);
  const hasItemCost = Number.isFinite(parsedItemCost);
  const parsedTotalCost = parseFloat(item.totalCost);
  const hasTotalCost = Number.isFinite(parsedTotalCost);
  const unitSellPrice = hasItemCost
    ? parsedItemCost
    : (quantity > 0 ? (hasTotalCost ? parsedTotalCost / quantity : 0) : 0);
  return { quantity, revenue: hasTotalCost ? parsedTotalCost : unitSellPrice * quantity };
};

// Maghsal per-entry total (mirrors maghsal.js).
const entryServicePrice = (e) => toNumber(e.servicePrice ?? e.price);
const entryGoodsTotal = (e) => {
  if (typeof e.goodsTotal !== 'undefined') return toNumber(e.goodsTotal);
  if (Array.isArray(e.goodsSold)) {
    return e.goodsSold.reduce((acc, g) => acc + toNumber(g.quantity) * toNumber(g.unitPrice), 0);
  }
  return 0;
};
const entryTotal = (e) => {
  if (typeof e.totalPrice !== 'undefined') return toNumber(e.totalPrice);
  return entryServicePrice(e) + entryGoodsTotal(e);
};

const sanitizeCSVCell = (value) => {
  const raw = value == null ? '' : String(value);
  const flattened = raw.replace(/\r?\n/g, ' ');
  return /^[=+\-@]/.test(flattened) ? `'${flattened}` : flattened;
};

// Every section's total row shows the summed quantity of its line items.
// A comment split into its parts ("Mark as Paid" appends with " | ").
const remarkParts = (remark) => String(remark || '').split('|').map((p) => p.trim()).filter(Boolean);

// Reports by comment alone span several employees, so their rows name the
// employee — the screen, PDF and CSV then give that its own column.
const hasEmployeeColumn = (sections) => (sections || []).some((g) => (g.rows || []).some((r) => r.employee));
const sectionQuantity = (g) => g.rows.reduce((a, r) => a + toNumber(r.quantity), 0);

const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60);

// Locale-aware, case-insensitive name compare (handles Arabic + Latin).
const compareNames = (a, b) =>
  String(a || '').trim().localeCompare(String(b || '').trim(), 'ar-EG', { numeric: true, sensitivity: 'base' });

const GROUP_FILL = [233, 240, 250];

// Services whose records are assigned to an employee (Employees list), and so
// can be reported per employee. Water Filling only qualifies through older
// entries saved while it still had an Employee field.
const EMPLOYEE_SERVICES = ['Water Distribution', 'Water Filling'];

// ── Component ──────────────────────────────────────────────────────────────────
const ClientReports = () => {
  const { user } = useContext(UserContext);
  const exchangeRate = useExchangeRate();

  const [maghsalEntries, setMaghsalEntries] = useState([]);
  const [waterFillingEntries, setWaterFillingEntries] = useState([]);
  const [waterDistributionEntries, setWaterDistributionEntries] = useState([]);
  const [soldItems, setSoldItems] = useState([]);
  const [products, setProducts] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [reportHistory, setReportHistory] = useState([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  // Report History shows one month at a time (by the report's From date) —
  // the current month by default.
  const [historyMonth, setHistoryMonth] = useState(() => monthKeyOf(new Date()));

  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [customerId, setCustomerId] = useState('');
  // 'client' = per-client statement; 'employee' = everything one employee did
  // for the employee-tracked services (e.g. Adel's Water Distribution).
  const [reportFor, setReportFor] = useState('client');
  const [employeeId, setEmployeeId] = useState('');
  const [employees, setEmployees] = useState([]);
  const isEmployeeReport = reportFor === 'employee';
  const [typeFilter, setTypeFilter] = useState('All');
  // Empty array = no filter (show all statuses). Multi-select: any status in
  // this list is included.
  const [paymentStatusFilters, setPaymentStatusFilters] = useState([]);
  const togglePaymentStatusFilter = (status) => {
    setPaymentStatusFilters((prev) => (
      prev.includes(status) ? prev.filter((s) => s !== status) : [...prev, status]
    ));
  };
  // A Water Distribution comment picked from the dropdown — blank = no filter.
  const [commentFilter, setCommentFilter] = useState('');
  const [message, setMessage] = useState(null);
  const [messageKind, setMessageKind] = useState('success');

  const [pendingSnapshot, setPendingSnapshot] = useState(null);
  const [isSavingReport, setIsSavingReport] = useState(false);
  const [viewingHistoryId, setViewingHistoryId] = useState(null);
  const [confirm, confirmDialog] = useConfirmDialog();

  // ── Data load ───────────────────────────────────────────────────────────────
  useEffect(() => {
    const customersRef = ref(database, 'customers');
    const maghsalRef = ref(database, 'maghsalEntries');
    const waterFillingRef = ref(database, 'waterFillingEntries');
    const waterDistributionRef = ref(database, 'waterDistributionEntries');
    const soldRef = ref(database, 'SoldItems');
    const productsRef = ref(database, 'products');
    const employeesRef = ref(database, 'employees');

    const unsubE = onValue(employeesRef, (snap) => {
      const data = snap.exists() ? snap.val() : {};
      const list = Object.keys(data).map((k) => ({ id: k, name: data[k].name || '', nickname: data[k].nickname || '' }));
      list.sort((a, b) => compareNames(getEmployeeDisplayName(a), getEmployeeDisplayName(b)));
      setEmployees(list);
    });

    const unsubC = onValue(customersRef, (snap) => {
      const data = snap.exists() ? snap.val() : {};
      const list = Object.keys(data).map((k) => ({
        id: k, name: data[k].name, nameArabic: data[k].nameArabic || '',
      }));
      // Alphabetical by display name (English, falling back to Arabic).
      list.sort((a, b) => compareNames(a.name || a.nameArabic, b.name || b.nameArabic));
      setCustomers(list);
    });

    const unsubM = onValue(maghsalRef, (snap) => {
      const data = snap.exists() ? snap.val() : {};
      setMaghsalEntries(Object.keys(data).map((k) => ({ id: k, ...data[k] })));
    });

    const unsubW = onValue(waterFillingRef, (snap) => {
      const data = snap.exists() ? snap.val() : {};
      setWaterFillingEntries(Object.keys(data).map((k) => ({ id: k, ...data[k] })));
    });

    const unsubWD = onValue(waterDistributionRef, (snap) => {
      const data = snap.exists() ? snap.val() : {};
      setWaterDistributionEntries(Object.keys(data).map((k) => ({ id: k, ...data[k] })));
    });

    const unsubP = onValue(productsRef, (snap) => {
      const data = snap.exists() ? snap.val() : {};
      setProducts(Object.keys(data).map((k) => ({ id: k, ...data[k] })));
    });

    // SoldItems' customerName is stored in Arabic; resolve to English when possible.
    const unsubS = onValue(soldRef, (snap) => {
      get(customersRef).then((cSnap) => {
        const cData = cSnap.exists() ? cSnap.val() : {};
        const cList = Object.keys(cData).map((k) => ({
          id: k, name: cData[k].name, nameArabic: cData[k].nameArabic || '',
        }));
        const data = snap.exists() ? snap.val() : {};
        const list = Object.keys(data)
          .map((k) => ({
            id: k,
            ...data[k],
            customerName: cList.find((c) => c.nameArabic === data[k].customerName)?.name || data[k].customerName,
          }))
          .filter((item) => !isStockLikeStatus(item.paymentStatus));
        setSoldItems(list);
      });
    });

    return () => { unsubC(); unsubE(); unsubM(); unsubW(); unsubWD(); unsubP(); unsubS(); };
  }, []);

  const applyHistorySnapshot = (snap) => {
    const data = snap.exists() ? snap.val() : {};
    const list = Object.keys(data).map((k) => ({ id: k, ...data[k] }));
    list.sort((a, b) => new Date(b.generatedAt).getTime() - new Date(a.generatedAt).getTime());
    setReportHistory(list);
  };

  // Manual refetch — used right after saving a new report and by the Refresh
  // button, so history is current even if the live listener ever drops
  // (e.g. after a permission error, Firebase does not auto-resubscribe it).
  const fetchReportHistory = async () => {
    setIsLoadingHistory(true);
    try {
      const snap = await get(ref(database, 'reports'));
      applyHistorySnapshot(snap);
    } catch (err) {
      console.error('Failed to refresh report history:', err);
      flash(`Failed to refresh report history: ${err?.message || err}`, 'error');
    } finally {
      setIsLoadingHistory(false);
    }
  };

  // Saved report history — frozen snapshots created via the Generate flow.
  useEffect(() => {
    const historyRef = ref(database, 'reports');
    const unsub = onValue(historyRef, applyHistorySnapshot, (err) => {
      console.error('Failed to load report history:', err);
      flash(`Failed to load report history: ${err?.message || err}`, 'error');
    });
    return () => unsub();
  }, []);

  const flash = (msg, kind = 'success') => {
    setMessage(msg);
    setMessageKind(kind);
    setTimeout(() => setMessage(null), 3000);
  };

  const selectedCustomer = useMemo(
    () => customers.find((c) => c.id === customerId) || null,
    [customers, customerId]
  );

  // Employees deleted from the Employees list still have records saved under
  // their id and name — keep them reportable, marked "(Removed)".
  const reportEmployees = useMemo(() => {
    const list = employees.map((e) => ({ id: e.id, label: getEmployeeDisplayName(e) }));
    const known = new Set(list.map((e) => e.id));
    [...waterDistributionEntries, ...waterFillingEntries].forEach((r) => {
      if (!r.employeeId || known.has(r.employeeId)) return;
      known.add(r.employeeId);
      list.push({ id: r.employeeId, label: `${r.employeeName || 'Unknown'} (Removed)` });
    });
    return list.sort((a, b) => compareNames(a.label, b.label));
  }, [employees, waterDistributionEntries, waterFillingEntries]);

  const selectedEmployee = useMemo(
    () => reportEmployees.find((e) => e.id === employeeId) || null,
    [reportEmployees, employeeId]
  );

  // Employee report: the Comment dropdown isn't tied to the employee — it
  // always lists every Water Distribution comment. A comment picked with no
  // employee reports that comment across all employees; with an employee,
  // just that employee's entries carrying it.
  const reportByComment = isEmployeeReport && !selectedEmployee && Boolean(commentFilter.trim());

  // Whoever the report is about — the client, the employee, or the comment.
  const subjectName = isEmployeeReport
    ? (reportByComment ? `Comment "${commentFilter.trim()}"` : (selectedEmployee ? selectedEmployee.label : ''))
    : (selectedCustomer?.name || '');
  const hasSubject = isEmployeeReport ? Boolean(selectedEmployee) || reportByComment : Boolean(selectedCustomer);
  const subjectWord = isEmployeeReport ? 'employee' : 'client';

  const switchReportFor = (value) => {
    setReportFor(value);
    setTypeFilter('All');
  };

  // ── Date range bounds (blank => unbounded) ────────────────────────────────────
  const bounds = useMemo(() => ({
    fromMs: dateFrom ? new Date(`${dateFrom}T00:00:00`).getTime() : -Infinity,
    toMs: dateTo ? new Date(`${dateTo}T23:59:59.999`).getTime() : Infinity,
  }), [dateFrom, dateTo]);

  const inRange = (dateValue) => {
    const ms = new Date(dateValue).getTime();
    if (isNaN(ms)) return false;
    return ms >= bounds.fromMs && ms <= bounds.toMs;
  };

  // Records follow the customer by id, so a rename never drops them out of
  // the statement (see utils/customerLink).
  const customerIndex = useMemo(() => buildCustomerIndex(customers), [customers]);
  const matchesSelectedCustomer = (rec) => Boolean(selectedCustomer)
    && recordCustomerId(rec, customerIndex) === selectedCustomer.id;

  // Water Distribution comments of the selected client (or employee), for
  // the Comment dropdown. "Mark as Paid" appends to a comment with " | ", so
  // each part is offered on its own.
  const commentOptions = useMemo(() => {
    if (!isEmployeeReport && !selectedCustomer) return [];
    const seen = new Map();
    waterDistributionEntries.forEach((e) => {
      const mine = isEmployeeReport || matchesSelectedCustomer(e);
      if (!mine) return;
      remarkParts(e.remark).forEach((part) => {
        const key = part.toLowerCase();
        const cur = seen.get(key) || { label: part, count: 0 };
        cur.count += 1;
        seen.set(key, cur);
      });
    });
    return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label));
  }, [waterDistributionEntries, isEmployeeReport, selectedCustomer, customerIndex]); // eslint-disable-line react-hooks/exhaustive-deps

  // A client's picked comment only makes sense for that client; an employee
  // report's comment is independent of the employee, so it's kept.
  useEffect(() => { setCommentFilter(''); }, [customerId, reportFor]);
  const showCommentFilter = (typeFilter === 'All' || typeFilter === 'Water Distribution') && commentOptions.length > 0;
  useEffect(() => { if (!showCommentFilter) setCommentFilter(''); }, [showCommentFilter]);
  // Opening a client's or employee's report is logged (Activity Log only).
  useEffect(() => {
    if (!hasSubject) return;
    logActivity(user, { section: 'Reports', action: 'Viewed', summary: `Viewed ${subjectWord} report for ${subjectName}` });
  }, [customerId, employeeId, reportFor, hasSubject]); // eslint-disable-line react-hooks/exhaustive-deps

  // Available type options for the filter. Miscellaneous ("other" scope)
  // products are grouped under a single "Other" entry here instead of one
  // dropdown option per individual product name/type (e.g. "Spartan",
  // "Spartan 650ml") — the statement below still shows their real names as
  // section headers, this is only about keeping the filter list clean.
  const availableTypes = useMemo(() => {
    if (isEmployeeReport) {
      return EMPLOYEE_SERVICES.filter((t) => t === 'Water Distribution'
        || (t === 'Water Filling' && waterFillingEntries.some((e) => e.employeeId)));
    }
    const set = new Set(['Oil', 'Filter', 'Maghsal', 'Water Filling', 'Water Distribution']);
    const hasOther = products.some((p) => normalizeScope(p.scope, p.productType) === 'other');
    if (hasOther) set.add('Other');
    return [...set].sort((a, b) => sectionRank(a) - sectionRank(b) || a.localeCompare(b));
  }, [products, isEmployeeReport, waterFillingEntries]);

  // Determine the section title (Oil / Filter / Maghsal / custom) for a sold item.
  const sectionForSoldItem = (item) => {
    const product = products.find((p) => (
      p.id === item.barcode || p.id === item.productId || p.id === item.id
    ));
    const scopeVal = normalizeScope(product?.scope, product?.productType);
    if (scopeVal === 'other') return (product?.productType || item.category || 'Other');
    return SCOPE_TITLES[scopeVal] || 'Other';
  };

  // "Other" in the Type filter should match any of those individually-named
  // sections, not the literal string "Other".
  const KNOWN_SECTIONS = ['Oil', 'Filter', 'Maghsal', 'Water Filling', 'Water Distribution'];
  const matchesTypeFilter = (section) => {
    if (typeFilter === 'All') return true;
    if (typeFilter === 'Other') return !KNOWN_SECTIONS.includes(section);
    return typeFilter === section;
  };

  // Payment Status options — Paid/Unpaid/Hold/Free always offered regardless
  // of whether any record currently uses them, plus anything else found live.
  // "Used" is intentionally excluded — not a status worth filtering by here.
  const availablePaymentStatuses = useMemo(() => {
    const set = new Set(['Paid', 'Unpaid', 'Hold', 'Free']);
    maghsalEntries.forEach((e) => set.add(e.paymentStatus || 'N/A'));
    waterFillingEntries.forEach((e) => set.add(e.paymentStatus || 'N/A'));
    waterDistributionEntries.forEach((e) => set.add(e.paymentStatus || 'N/A'));
    soldItems.forEach((it) => set.add(it.paymentStatus || 'N/A'));
    set.delete('Used');
    return [...set].sort();
  }, [maghsalEntries, waterFillingEntries, waterDistributionEntries, soldItems]);

  // ── Client statement, grouped into sections (Oil, Filter, Maghsal, …) ─────────
  const statement = useMemo(() => {
    if (!hasSubject) return { sections: [], paid: 0, unpaid: 0, grandTotal: 0, totalQuantity: 0 };

    const records = [];
    // Client report: the client's records. Employee report: records assigned
    // to that employee — the Item column then names the client served. A
    // comment picked with no employee matches every employee's records.
    const matchesSubject = (e) => (isEmployeeReport
      ? reportByComment || e.employeeId === selectedEmployee.id
      : matchesSelectedCustomer(e));

    const rowEmployeeName = (e) => {
      const assigned = employees.find((emp) => emp.id === e.employeeId);
      return (assigned ? getEmployeeDisplayName(assigned) : e.employeeName) || '';
    };

    const matchesStatusFilter = (status) => paymentStatusFilters.length === 0 || paymentStatusFilters.includes(status || 'N/A');
    // The comment filter is for Water Distribution: while a comment is
    // picked, only Water Distribution entries carrying it are shown.
    const commentTerm = commentFilter.trim().toLowerCase();
    const matchesCommentFilter = (remark) => !commentTerm
      || remarkParts(remark).some((part) => part.toLowerCase() === commentTerm);

    maghsalEntries.forEach((e) => {
      if (isEmployeeReport) return;
      if (typeFilter !== 'All' && typeFilter !== 'Maghsal') return;
      if (!matchesSelectedCustomer(e)) return;
      if (!inRange(e.date)) return;
      if (!matchesStatusFilter(e.paymentStatus)) return;
      if (commentTerm) return;
      records.push({
        key: `m-${e.id}`,
        date: e.date,
        section: 'Maghsal',
        item: e.serviceCategory || e.category || 'Service',
        quantity: toNumber(e.quantity ?? e.consumablesUsed?.[0]?.quantity),
        total: entryTotal(e),
        status: e.paymentStatus || 'N/A',
      });
    });

    waterFillingEntries.forEach((e) => {
      if (typeFilter !== 'All' && typeFilter !== 'Water Filling') return;
      if (!matchesSubject(e)) return;
      if (!inRange(e.date)) return;
      if (!matchesStatusFilter(e.paymentStatus)) return;
      if (commentTerm) return;
      // Statement totals are USD-denominated — convert LBP premiums so they
      // aggregate correctly alongside Oil/Filter/Maghsal totals.
      const totalUSD = e.premiumCurrency === 'LBP'
        ? convertPrice(toNumber(e.totalPremium), 'LBP', exchangeRate)
        : toNumber(e.totalPremium);
      records.push({
        key: `w-${e.id}`,
        date: e.date,
        section: 'Water Filling',
        item: isEmployeeReport ? (recordCustomerName(e, customerIndex) || 'N/A') : waterFillingItemLabel(e.transactionType),
        quantity: toNumber(e.quantity),
        total: totalUSD,
        status: e.paymentStatus || 'N/A',
      });
    });

    waterDistributionEntries.forEach((e) => {
      if (typeFilter !== 'All' && typeFilter !== 'Water Distribution') return;
      if (!matchesSubject(e)) return;
      if (!inRange(e.date)) return;
      if (!matchesStatusFilter(e.paymentStatus)) return;
      if (!matchesCommentFilter(e.remark)) return;
      // Statement totals are USD-denominated — convert LBP prices so they
      // aggregate correctly alongside Oil/Filter/Maghsal/Water Filling totals.
      const totalUSD = e.priceCurrency === 'LBP'
        ? convertPrice(toNumber(e.totalPrice), 'LBP', exchangeRate)
        : toNumber(e.totalPrice);
      records.push({
        key: `wd-${e.id}`,
        date: e.date,
        section: 'Water Distribution',
        item: isEmployeeReport ? (recordCustomerName(e, customerIndex) || 'N/A') : (e.truckType || 'Water Distribution'),
        ...(reportByComment ? { employee: rowEmployeeName(e) } : {}),
        quantity: toNumber(e.quantity),
        total: totalUSD,
        status: e.paymentStatus || 'N/A',
      });
    });

    soldItems.forEach((it) => {
      if (isEmployeeReport) return;
      if (!matchesSelectedCustomer(it)) return;
      if (!inRange(it.dateScanned)) return;
      const section = sectionForSoldItem(it);
      if (!matchesTypeFilter(section)) return;
      if (!matchesStatusFilter(it.paymentStatus)) return;
      if (commentTerm) return;
      const { quantity, revenue } = getItemRevenue(it);
      records.push({
        key: `o-${it.id}`,
        date: it.dateScanned,
        section,
        item: it.name || 'Item',
        quantity,
        total: revenue,
        status: it.paymentStatus || 'N/A',
      });
    });

    const map = new Map();
    records.forEach((r) => {
      const g = map.get(r.section) || { section: r.section, rows: [], subtotal: 0 };
      g.rows.push(r);
      g.subtotal += r.total;
      map.set(r.section, g);
    });

    const sections = [...map.values()];
    // Rows within a section: chronological by date.
    sections.forEach((g) => g.rows.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()));
    // Sections: Oil, Filter, Maghsal, then the rest alphabetically.
    sections.sort((a, b) => sectionRank(a.section) - sectionRank(b.section) || a.section.localeCompare(b.section));

    let paid = 0, unpaid = 0, grandTotal = 0, totalQuantity = 0;
    records.forEach((r) => {
      grandTotal += r.total;
      // Quantity is Water Filling-only — other sections use different units
      // (liters, service count, etc.) that don't sum meaningfully together.
      if (r.section === 'Water Filling') totalQuantity += toNumber(r.quantity);
      if (r.status === 'Paid') paid += r.total;
      else if (r.status === 'Unpaid') unpaid += r.total;
    });

    return { sections, paid, unpaid, grandTotal, totalQuantity };
  }, [selectedCustomer, selectedEmployee, isEmployeeReport, hasSubject, reportByComment, employees, maghsalEntries, waterFillingEntries, waterDistributionEntries, soldItems, products, customerIndex, typeFilter, paymentStatusFilters, commentFilter, bounds, exchangeRate]); // eslint-disable-line react-hooks/exhaustive-deps

  const recordCount = useMemo(
    () => statement.sections.reduce((acc, g) => acc + g.rows.length, 0),
    [statement]
  );

  // ── Range label for headers / filenames ───────────────────────────────────────
  const rangeLabel = () => {
    if (dateFrom && dateTo) return `From ${isoToDisplay(dateFrom)} to ${isoToDisplay(dateTo)}`;
    if (dateFrom) return `From ${isoToDisplay(dateFrom)}`;
    if (dateTo) return `Up to ${isoToDisplay(dateTo)}`;
    return 'All time';
  };

  const fileLabel = () => {
    const parts = [];
    if (hasSubject) parts.push(safeName(subjectName));
    parts.push(dateFrom || dateTo ? `${dateFrom || 'start'}_to_${dateTo || 'now'}` : 'all_time');
    return parts.join('_');
  };

  // ── Report History (frozen snapshots) ─────────────────────────────────────────
  // A report belongs to the month of its From date (YYYY-MM-DD, sliced to avoid
  // UTC parsing shifts); "All time" reports with no From fall back to generated date.
  const historyMonthOf = (h) => (h.dateFrom ? h.dateFrom.slice(0, 7) : monthKeyOf(h.generatedAt));

  const historyMonths = useMemo(() => {
    const set = new Set([monthKeyOf(new Date()), historyMonth]);
    reportHistory.forEach((h) => { const k = historyMonthOf(h); if (k) set.add(k); });
    return [...set].sort((a, b) => b.localeCompare(a));
  }, [reportHistory, historyMonth]);

  const visibleHistory = useMemo(
    () => reportHistory.filter((h) => historyMonthOf(h) === historyMonth),
    [reportHistory, historyMonth]
  );

  const viewedEntry = useMemo(
    () => reportHistory.find((h) => h.id === viewingHistoryId) || null,
    [reportHistory, viewingHistoryId]
  );

  const generateReport = () => {
    if (!hasSubject) { flash(`Select ${isEmployeeReport ? 'an employee or a comment' : 'a client'} first.`, 'error'); return; }
    if (recordCount === 0) { flash(`No activity for this ${subjectWord} in range.`, 'error'); return; }
    setViewingHistoryId(null);
    setPendingSnapshot({
      reportFor,
      // customerName holds whoever the report is about (client or employee),
      // so history, view and PDF read it the same way for both kinds.
      ...(isEmployeeReport ? {
        employeeId: reportByComment ? '' : selectedEmployee.id,
        customerName: subjectName,
      } : {
        customerId: selectedCustomer.id,
        customerName: selectedCustomer.name,
        customerNameArabic: selectedCustomer.nameArabic || '',
      }),
      typeFilter,
      commentFilter: commentFilter.trim(),
      dateFrom,
      dateTo,
      rangeLabel: rangeLabel(),
      recordCount,
      sections: statement.sections,
      paid: statement.paid,
      unpaid: statement.unpaid,
      grandTotal: statement.grandTotal,
      totalQuantity: statement.totalQuantity,
    });
  };

  const cancelGenerate = () => setPendingSnapshot(null);

  const confirmGenerate = async () => {
    if (!pendingSnapshot) return;
    const snapshot = pendingSnapshot;
    // Close the popup immediately — saving continues in the background.
    setPendingSnapshot(null);
    setIsSavingReport(true);
    try {
      await push(ref(database, 'reports'), {
        ...snapshot,
        generatedAt: new Date().toISOString(),
        generatedBy: user?.name || user?.displayName || user?.email || 'Unknown',
      });
      logActivity(user, {
        section: 'Reports',
        action: 'Saved',
        summary: `Saved report for ${snapshot.customerName || 'unknown'} (${snapshot.rangeLabel || 'all time'}, ${snapshot.recordCount ?? 0} records)`,
      });
      await fetchReportHistory();
      flash('Report saved to history.');
    } catch (err) {
      console.error('Failed to save report to history:', err);
      flash(`Failed to save report: ${err?.message || err}`, 'error');
    } finally {
      setIsSavingReport(false);
    }
  };

  const viewHistoryEntry = (id) => setViewingHistoryId(id);
  const backToLiveView = () => setViewingHistoryId(null);

  const requestDeleteHistory = async (id) => {
    const confirmed = await confirm({
      title: 'Delete this saved report?',
      message: 'This removes it from Report History. This action cannot be undone.',
    });
    if (!confirmed) return;
    try {
      const removed = reportHistory.find((h) => h.id === id);
      await remove(ref(database, `reports/${id}`));
      logActivity(user, {
        section: 'Reports',
        action: 'Deleted',
        summary: `Deleted saved report for ${removed?.customerName || 'unknown'} (${removed?.rangeLabel || ''})`,
      });
      if (viewingHistoryId === id) setViewingHistoryId(null);
      flash('Report removed from history.');
    } catch (err) {
      console.error('Failed to delete report:', err);
      flash(`Failed to delete report: ${err?.message || err}`, 'error');
    }
  };

  // ── PDF export (A5 landscape — shared receipt theme), grouped into sections ────
  // Shared builder — used for both the live statement and a saved history snapshot.
  const reportSaveResult = (result) => {
    if (result.strategy === 'folder') flash(`Saved to "${result.folderName}/${result.filename}"`);
    else if (result.error) flash(`Couldn't save to the export folder (${result.error}) — downloaded instead.`, 'error');
  };

  // `print: true` sends the same PDF to the printer instead of saving it.
  const buildAndSaveStatementPDF = async ({ sections, paid, unpaid, grandTotal, recordCount: count, customerName, rangeLabel: range, filename, forEmployee = false, print = false }) => {
    const title = forEmployee ? 'EMPLOYEE REPORT' : 'CLIENT REPORT';
    const clientLabel = forEmployee ? 'Employee' : 'Bill To';
    // Ask for folder permission before building the PDF — a long statement can
    // take long enough that the click's user activation expires, and the
    // browser then refuses the permission prompt and falls back to Downloads.
    if (!print) await ensureExportFolderPermission();
    // A4 (not the default A5 receipt size) — client statements can run long
    // across several sections/date ranges and need the extra room so rows
    // don't awkwardly overflow onto another page more than necessary.
    const doc = createReceiptDoc(jsPDF, { format: 'a4' });
    const density = getReceiptDensity(count + sections.length, 1.4);
    const startY = await addReceiptHeader(doc, {
      title,
      clientLabel,
      // subtitle: 'Statement by Type',
      client: customerName,
      dateRange: range,
      compact: true,
    });

    const showEmployee = hasEmployeeColumn(sections);
    const totalColumn = showEmployee ? 6 : 5;
    const body = [];
    const groupHeaderIndexes = new Set();
    const groupTotalIndexes = new Set();
    sections.forEach((g) => {
      groupHeaderIndexes.add(body.length);
      body.push([{ content: g.section, colSpan: totalColumn + 1 }]);

      g.rows.forEach((r) => {
        const qty = toNumber(r.quantity);
        const priceCell = qty > 0 ? money(r.total / qty) : '—';
        body.push([formatDate(r.date), r.item, ...(showEmployee ? [r.employee || '—'] : []), r.quantity || '—', priceCell, r.status, money(r.total)]);
      });

      groupTotalIndexes.add(body.length);
      body.push([
        { content: `${g.section} Total`, colSpan: showEmployee ? 3 : 2, styles: { halign: 'right' } },
        { content: String(sectionQuantity(g)), styles: { halign: 'right' } },
        { content: '', colSpan: 2 },
        { content: money(g.subtotal) },
      ]);
    });

    autoTable(doc, {
      ...receiptTableOptions({
        head: ['Date', forEmployee ? 'Client' : 'Item', ...(showEmployee ? ['Employee'] : []), 'Quantity', 'Price per unit', 'Status', 'Total'],
        body,
        startY,
        rightAlignedColumns: showEmployee ? [3, 4, 6] : [2, 3, 5],
        density,
        // Leaves room at the top of page 2+ for the repeating client-name
        // header drawn below, so a multi-page report is still identifiable
        // after being separated from page 1.
        topMargin: 22,
        onPageDraw: (data) => {
          const pageNumber = data.doc.internal.getCurrentPageInfo().pageNumber;
          if (pageNumber > 1) drawContinuationHeader(data.doc, { title, client: customerName, clientLabel: forEmployee ? 'Employee' : 'Client' });
        },
      }),
      // Column widths scaled up from the A5 default to use A4's extra width.
      columnStyles: showEmployee ? {
        0: { cellWidth: 30 },
        1: { cellWidth: 62 },
        2: { cellWidth: 42 },
        3: { halign: 'right', cellWidth: 25 },
        4: { halign: 'right', cellWidth: 34 },
        5: { cellWidth: 36 },
        6: { halign: 'right', cellWidth: 48 },
      } : {
        0: { cellWidth: 36 },
        1: { cellWidth: 67 },
        2: { halign: 'right', cellWidth: 25 },
        3: { halign: 'right', cellWidth: 34 },
        4: { cellWidth: 39 },
        5: { halign: 'right', cellWidth: 48 },
      },
      didParseCell: (data) => {
        if (data.section === 'body' && (groupHeaderIndexes.has(data.row.index) || groupTotalIndexes.has(data.row.index))) {
          data.cell.styles.fillColor = GROUP_FILL;
          data.cell.styles.fontStyle = 'bold';
          if (data.column.index === totalColumn) data.cell.styles.halign = 'right';
        } else if (data.section === 'body' && data.column.index === totalColumn) {
          // Line-item totals stay small so the Grand Total banner below
          // reads as the headline figure on the receipt.
          data.cell.styles.fontSize = Math.max(density.fontSize - 1.5, 5.5);
        }
      },
    });

    drawTotalsBlock(doc, {
      paid,
      unpaid,
      grandTotal,
      startY: doc.lastAutoTable.finalY + 4,
      compact: density.totalsCompact,
      showBreakdown: false,
    });

    const blob = doc.output('blob');
    if (print) { printPdfBlob(blob); return; }
    const result = await saveBlobToExportFolder(blob, filename);
    reportSaveResult(result);
  };

  const exportPDF = async ({ print = false } = {}) => {
    if (!hasSubject) { flash(`Select ${isEmployeeReport ? 'an employee or a comment' : 'a client'} first.`, 'error'); return; }
    if (recordCount === 0) { flash(`No activity for this ${subjectWord} in range.`, 'error'); return; }
    await buildAndSaveStatementPDF({
      sections: statement.sections,
      paid: statement.paid,
      unpaid: statement.unpaid,
      grandTotal: statement.grandTotal,
      totalQuantity: statement.totalQuantity,
      recordCount,
      customerName: subjectName,
      rangeLabel: rangeLabel(),
      filename: `${fileLabel()}.pdf`,
      forEmployee: isEmployeeReport,
      print,
    });
    logExport(user, 'Reports', `${subjectWord} report for ${subjectName} (${rangeLabel()})`, 'PDF', print);
  };

  // Older saved reports (from before the Total Quantity field existed) won't
  // have it stored — fall back to summing just the Water Filling line items
  // (other sections use different units that don't sum meaningfully).
  const entryTotalQuantity = (entry) => (
    entry.totalQuantity != null
      ? entry.totalQuantity
      : (entry.sections.find((g) => g.section === 'Water Filling')?.rows || [])
          .reduce((a, r) => a + toNumber(r.quantity), 0)
  );

  const exportHistoryPDF = async (entry, { print = false } = {}) => {
    if (!entry) return;
    const parts = [safeName(entry.customerName), entry.dateFrom || entry.dateTo ? `${entry.dateFrom || 'start'}_to_${entry.dateTo || 'now'}` : 'all_time'];
    await buildAndSaveStatementPDF({
      sections: entry.sections,
      paid: entry.paid,
      unpaid: entry.unpaid,
      grandTotal: entry.grandTotal,
      totalQuantity: entryTotalQuantity(entry),
      recordCount: entry.recordCount,
      customerName: entry.customerName,
      rangeLabel: entry.rangeLabel,
      filename: `${parts.join('_')}.pdf`,
      forEmployee: entry.reportFor === 'employee',
      print,
    });
    logExport(user, 'Reports', `saved report for ${entry.customerName} (${entry.rangeLabel})`, 'PDF', print);
  };

  // ── CSV export ────────────────────────────────────────────────────────────────
  const exportCSV = async () => {
    if (!hasSubject) { flash(`Select ${isEmployeeReport ? 'an employee or a comment' : 'a client'} first.`, 'error'); return; }
    if (recordCount === 0) { flash(`No activity for this ${subjectWord} in range.`, 'error'); return; }

    const showEmployee = hasEmployeeColumn(statement.sections);
    const blankEmployee = showEmployee ? [''] : [];
    const headers = ['Date', 'Type', isEmployeeReport ? 'Client' : 'Item', ...(showEmployee ? ['Employee'] : []), 'Quantity', 'Status', 'Total'];
    const rows = [];
    statement.sections.forEach((g) => {
      g.rows.forEach((r) => rows.push([formatDate(r.date), g.section, r.item, ...(showEmployee ? [r.employee || ''] : []), r.quantity || '', r.status, r.total.toFixed(2)]));
      rows.push(['', `${g.section} Subtotal`, '', ...blankEmployee, sectionQuantity(g), '', g.subtotal.toFixed(2)]);
      rows.push([]);
    });
    rows.push(['Total Paid', '', '', ...blankEmployee, '', '', statement.paid.toFixed(2)]);
    rows.push(['Total Unpaid', '', '', ...blankEmployee, '', '', statement.unpaid.toFixed(2)]);
    rows.push(['Grand Total', '', '', ...blankEmployee, '', '', statement.grandTotal.toFixed(2)]);

    const csv = '﻿' +
      [headers, ...rows]
        .map((r) => (Array.isArray(r) ? r : []).map((c) => `"${sanitizeCSVCell(c).replace(/"/g, '""')}"`).join(','))
        .join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const filename = `${fileLabel()}.csv`;
    const result = await saveBlobToExportFolder(blob, filename);
    reportSaveResult(result);
    logExport(user, 'Reports', `${subjectWord} report for ${subjectName} (${rangeLabel()})`, 'Excel (CSV)');
  };

  // ── Quick range presets ───────────────────────────────────────────────────────
  const isoOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const setRangeAll = () => { setDateFrom(''); setDateTo(''); };
  const setRangeToday = () => { const t = isoOf(new Date()); setDateFrom(t); setDateTo(t); };
  const setRangeWeek = () => { const d = new Date(); d.setDate(d.getDate() - 6); setDateFrom(isoOf(d)); setDateTo(isoOf(new Date())); };
  const setRangeThisMonth = () => { const d = new Date(); setDateFrom(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`); setDateTo(isoOf(new Date())); };
  const setRangeMonth = () => { const d = new Date(); d.setMonth(d.getMonth() - 1); setDateFrom(isoOf(d)); setDateTo(isoOf(new Date())); };

  // ── Render ────────────────────────────────────────────────────────────────────
  // Click-to-sort state. Statement rows sort within their section.
  const statementSort = useSortState();
  const savedSort = useSortState();
  const historySort = useSortState();
  const statementColumns = {
    quantity: (r) => (r.quantity ? toNumber(r.quantity) : null),
    unitPrice: (r) => (toNumber(r.quantity) > 0 ? r.total / toNumber(r.quantity) : null),
    total: (r) => toNumber(r.total),
  };

  return (
    <div className="page-shell">
      <div className="page-shell-header">
        <div className="page-shell-header-left">
          <h1 className="page-shell-header-title">Reports</h1>
          <p className="page-shell-header-subtitle">
            Per-client statement grouped by type — Oil, Filter, Maghsal, Water Filling and more — or per-employee for Water Distribution.
          </p>
        </div>
        <div className="page-shell-header-actions">
          <button className="btn-secondary" onClick={exportCSV}>Export CSV</button>
          <button className="btn-secondary" onClick={() => exportPDF()}>Export PDF</button>
          <button className="btn-secondary" onClick={() => exportPDF({ print: true })}>Print</button>
          <button className="btn-primary" onClick={generateReport}>Generate Report</button>
        </div>
      </div>

      {message && <div className={messageKind === 'error' ? 'error-message' : 'success-message'}>{message}</div>}

      {/* Controls */}
      <div className="ui-card">
        <div className="ui-card-header">
          <h2 className="ui-card-title">Report Settings</h2>
        </div>

        <div className="filters-grid">
          <div className="filter-group">
            <label>Report For</label>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className={!isEmployeeReport ? 'btn-primary' : 'btn-secondary'} onClick={() => switchReportFor('client')}>Client</button>
              <button type="button" className={isEmployeeReport ? 'btn-primary' : 'btn-secondary'} onClick={() => switchReportFor('employee')}>Employee</button>
            </div>
          </div>

          {isEmployeeReport ? (
            <div className="filter-group">
              <label>Employee</label>
              <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
                <option value="">Select employee…</option>
                {reportEmployees.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
              </select>
            </div>
          ) : (
            <div className="filter-group">
              <label>Client</label>
              <select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
                <option value="">Select client…</option>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}{c.nameArabic ? ` — ${c.nameArabic}` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="filter-group">
            <label>{isEmployeeReport ? 'Service' : 'Type'}</label>
            <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
              <option value="All">All</option>
              {availableTypes.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>

          <div className="filter-group">
            <label>Payment Status <span style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 400 }}></span></label>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {availablePaymentStatuses.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={paymentStatusFilters.includes(s) ? 'btn-primary' : 'btn-secondary'}
                  onClick={() => togglePaymentStatusFilter(s)}
                  style={{ padding: '4px 10px', fontSize: 12 }}
                >
                  {s}
                </button>
              ))}
              {paymentStatusFilters.length > 0 && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setPaymentStatusFilters([])}
                  style={{ padding: '4px 10px', fontSize: 12 }}
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          {showCommentFilter && (
            <div className="filter-group">
              <label>Water Distribution Comment</label>
              <select value={commentFilter} onChange={(e) => setCommentFilter(e.target.value)}>
                <option value="">All Comments</option>
                {commentOptions.map((o) => (
                  <option key={o.label} value={o.label}>{o.label} ({o.count})</option>
                ))}
              </select>
            </div>
          )}

          <div className="filter-group">
            <label>From</label>
            <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
          </div>

          <div className="filter-group">
            <label>To</label>
            <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
          </div>
        </div>

        <div className="filter-actions" style={{ marginTop: 'var(--s-3)' }}>
          <button className="btn-secondary" onClick={setRangeAll}>All time</button>
          <button className="btn-secondary" onClick={setRangeToday}>Today</button>
          <button className="btn-secondary" onClick={setRangeWeek}>Last 7 days</button>
          <button className="btn-secondary" onClick={setRangeThisMonth}>This month</button>
          <button className="btn-secondary" onClick={setRangeMonth}>Last 30 days</button>
        </div>
      </div>

      {/* Client statement, grouped by type */}
      <div className="ui-card">
        <div className="ui-card-header">
          <h2 className="ui-card-title">
            Statement {hasSubject ? `— ${subjectName}` : ''}
          </h2>
          <span className="ui-card-subtle">{recordCount} record(s) · {rangeLabel()}</span>
        </div>

        {!hasSubject ? (
          <div className="empty-state-card">Select {isEmployeeReport ? 'an employee' : 'a client'} to view their statement.</div>
        ) : recordCount === 0 ? (
          <div className="empty-state-card">No activity for this {subjectWord} in the selected range.</div>
        ) : (
          <>
            <div className="table-container" style={{ boxShadow: 'none', border: 'none' }}>
              <table className="data-table">
                <thead>
                  <tr>
                    {statementSort.th('date', 'Date')}
                    {statementSort.th('item', isEmployeeReport ? 'Client' : 'Item')}
                    {hasEmployeeColumn(statement.sections) && statementSort.th('employee', 'Employee')}
                    {statementSort.th('quantity', 'Quantity', { className: 'text-right' })}
                    {statementSort.th('unitPrice', 'Price per unit', { className: 'text-right' })}
                    {statementSort.th('status', 'Status')}
                    {statementSort.th('total', 'Total', { className: 'text-right' })}
                  </tr>
                </thead>
                <tbody>
                  {statement.sections.map((g) => (
                    <React.Fragment key={g.section}>
                      <tr style={{ background: 'var(--surface-2, #e9f0fa)' }}>
                        <td colSpan={hasEmployeeColumn(statement.sections) ? 7 : 6} style={{ fontWeight: 700 }}>{g.section}</td>
                      </tr>
                      {applySort(g.rows, statementSort.sort, statementColumns).map((r) => (
                        <tr key={r.key}>
                          <td>{formatDate(r.date)}</td>
                          <td>{r.item}</td>
                          {hasEmployeeColumn(statement.sections) && <td>{r.employee || '—'}</td>}
                          <td className="text-right">{r.quantity || '—'}</td>
                          <td className="text-right">
                            {toNumber(r.quantity) > 0 ? `$${formatCurrency(r.total / toNumber(r.quantity))}` : '—'}
                          </td>
                          <td><span className={`status-badge status-${(r.status || '').toLowerCase()}`}>{r.status}</span></td>
                          <td className="text-right" style={{ fontWeight: 600 }}>${formatCurrency(r.total)}</td>
                        </tr>
                      ))}
                      <tr style={{ background: 'var(--surface-2, #e9f0fa)' }}>
                        <td colSpan={hasEmployeeColumn(statement.sections) ? 3 : 2} style={{ textAlign: 'right', fontWeight: 700 }}>{g.section} Total</td>
                        <td className="text-right" style={{ fontWeight: 700 }}>{sectionQuantity(g)}</td>
                        <td colSpan={2}></td>
                        <td className="text-right" style={{ fontWeight: 700 }}>${formatCurrency(g.subtotal)}</td>
                      </tr>
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="missing-item-summary" style={{ marginTop: 'var(--s-3)', padding: '16px 18px' }}>
              <span style={{ color: 'var(--brand)', fontWeight: 800, fontSize: 26 }}>Grand Total: ${formatCurrency(statement.grandTotal)}</span>
            </div>
          </>
        )}
      </div>

      {/* Report History — frozen snapshots saved via Generate Report */}
      <div className="ui-card">
        <div className="ui-card-header">
          <h2 className="ui-card-title">Report History</h2>
          <span className="ui-card-subtle">{visibleHistory.length} saved report(s)</span>
          <select value={historyMonth} onChange={(e) => setHistoryMonth(e.target.value)} style={{ padding: '6px 10px' }}>
            {historyMonths.map((k) => <option key={k} value={k}>{monthLabelOf(k)}</option>)}
          </select>
          <button className="btn-secondary" onClick={fetchReportHistory} disabled={isLoadingHistory}>
            {isLoadingHistory ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        {visibleHistory.length === 0 ? (
          <div className="empty-state-card">No reports from {monthLabelOf(historyMonth)}.</div>
        ) : (
          <div className="table-container" style={{ boxShadow: 'none', border: 'none' }}>
            <table className="data-table">
              <thead>
                <tr>
                  {historySort.th('generatedAt', 'Generated')}
                  {historySort.th('customerName', 'Client / Employee')}
                  {historySort.th('typeFilter', 'Type')}
                  {historySort.th('rangeLabel', 'Range')}
                  {historySort.th('grandTotal', 'Total', { className: 'text-right' })}
                  {historySort.th('generatedBy', 'By')}
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {applySort(visibleHistory, historySort.sort).map((h) => (
                  <tr key={h.id} style={h.id === viewingHistoryId ? { background: 'var(--surface-2, #e9f0fa)' } : undefined}>
                    <td>{formatDate(h.generatedAt)}</td>
                    <td>{h.customerName}{h.reportFor === 'employee' && <span className="ui-card-subtle"> (Employee)</span>}</td>
                    <td>{h.typeFilter}</td>
                    <td>{h.rangeLabel}</td>
                    <td className="text-right">${formatCurrency(h.grandTotal)}</td>
                    <td>{h.generatedBy}</td>
                    <td>
                      <div className="action-buttons">
                        <button className="btn-small btn-secondary" onClick={() => viewHistoryEntry(h.id)} title="View"><IconEye /></button>
                        <button className="btn-small btn-danger" onClick={() => requestDeleteHistory(h.id)} title="Delete"><IconTrash /></button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* View saved report popup */}
      {viewedEntry && (
        <div className="modal-overlay">
          <div className="modal" style={{ maxWidth: '820px' }}>
            <div className="modal-header">
              <h3 className="modal-title">Saved {viewedEntry.reportFor === 'employee' ? 'Employee ' : ''}Report — {viewedEntry.customerName}</h3>
              <button className="modal-close" onClick={backToLiveView}>×</button>
            </div>
            <div className="modal-content">
              <span className="ui-card-subtle">
                Type: {viewedEntry.typeFilter}{viewedEntry.commentFilter ? ` · Comment: "${viewedEntry.commentFilter}"` : ''} · Range: {viewedEntry.rangeLabel} · {viewedEntry.recordCount} record(s)
                · Generated {formatDate(viewedEntry.generatedAt)} by {viewedEntry.generatedBy}
              </span>

              <div className="table-container" style={{ boxShadow: 'none', border: 'none' }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      {savedSort.th('date', 'Date')}
                      {savedSort.th('item', viewedEntry.reportFor === 'employee' ? 'Client' : 'Item')}
                      {hasEmployeeColumn(viewedEntry.sections) && savedSort.th('employee', 'Employee')}
                      {savedSort.th('quantity', 'Quantity', { className: 'text-right' })}
                      {savedSort.th('unitPrice', 'Price per unit', { className: 'text-right' })}
                      {savedSort.th('status', 'Status')}
                      {savedSort.th('total', 'Total', { className: 'text-right' })}
                    </tr>
                  </thead>
                  <tbody>
                    {viewedEntry.sections.map((g) => (
                      <React.Fragment key={g.section}>
                        <tr style={{ background: 'var(--surface-2, #e9f0fa)' }}>
                          <td colSpan={hasEmployeeColumn(viewedEntry.sections) ? 7 : 6} style={{ fontWeight: 700 }}>{g.section}</td>
                        </tr>
                        {applySort(g.rows, savedSort.sort, statementColumns).map((r) => (
                          <tr key={r.key}>
                            <td>{formatDate(r.date)}</td>
                            <td>{r.item}</td>
                            {hasEmployeeColumn(viewedEntry.sections) && <td>{r.employee || '—'}</td>}
                            <td className="text-right">{r.quantity || '—'}</td>
                            <td className="text-right">
                              {toNumber(r.quantity) > 0 ? `$${formatCurrency(r.total / toNumber(r.quantity))}` : '—'}
                            </td>
                            <td><span className={`status-badge status-${(r.status || '').toLowerCase()}`}>{r.status}</span></td>
                            <td className="text-right" style={{ fontWeight: 600 }}>${formatCurrency(r.total)}</td>
                          </tr>
                        ))}
                        <tr style={{ background: 'var(--surface-2, #e9f0fa)' }}>
                          <td colSpan={hasEmployeeColumn(viewedEntry.sections) ? 3 : 2} style={{ textAlign: 'right', fontWeight: 700 }}>{g.section} Total</td>
                          <td className="text-right" style={{ fontWeight: 700 }}>{sectionQuantity(g)}</td>
                          <td colSpan={2}></td>
                          <td className="text-right" style={{ fontWeight: 700 }}>${formatCurrency(g.subtotal)}</td>
                        </tr>
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="missing-item-summary" style={{ padding: '16px 18px' }}>
                <span style={{ color: 'var(--brand)', fontWeight: 800, fontSize: 26 }}>Grand Total: ${formatCurrency(viewedEntry.grandTotal)}</span>
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn-primary" onClick={() => exportHistoryPDF(viewedEntry)}>Export PDF</button>
              <button className="btn-secondary" onClick={() => exportHistoryPDF(viewedEntry, { print: true })}>Print</button>
              <button className="btn-secondary" onClick={backToLiveView}>Close</button>
            </div>
          </div>
        </div>
      )}

      {/* Generate Report confirmation */}
      {pendingSnapshot && (
        <div className="modal-overlay">
          <div className="modal">
            <div className="modal-header">
              <h3 className="modal-title">Save this report to history?</h3>
            </div>
            <div className="modal-content">
              <p>
                {pendingSnapshot.reportFor === 'employee' ? 'Employee' : 'Client'}: <strong>{pendingSnapshot.customerName}</strong><br />
                Type: {pendingSnapshot.typeFilter}{pendingSnapshot.commentFilter ? ` · Comment: "${pendingSnapshot.commentFilter}"` : ''} · Range: {pendingSnapshot.rangeLabel}<br />
                {pendingSnapshot.recordCount} record(s) · Grand Total: ${formatCurrency(pendingSnapshot.grandTotal)}
              </p>
              <p>Confirming will save a snapshot to Report History so you can find it again later without regenerating it.</p>
            </div>
            <div className="modal-footer">
              <button className="btn-primary" onClick={confirmGenerate} disabled={isSavingReport}>
                {isSavingReport ? 'Saving…' : 'OK'}
              </button>
              <button className="btn-secondary" onClick={cancelGenerate} disabled={isSavingReport}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {confirmDialog}
    </div>
  );
};

export default ClientReports;
