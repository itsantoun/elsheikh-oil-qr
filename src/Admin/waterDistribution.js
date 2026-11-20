import React, { useState, useEffect, useContext, useMemo, useCallback } from 'react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { database } from '../Auth/firebase';
import { ref, get, update, onValue } from 'firebase/database';
import { UserContext } from '../Auth/userContext';
import '../CSS/soldItems.css';
import { IconRefresh, IconX, IconPlus, IconEdit, IconTrash, IconArrowUpDown } from '../utils/icons';
import PageHeader from '../Components/PageHeader';
import { useConfirmDialog } from '../Components/ConfirmDialog';
import { moveToTrash } from '../utils/trash';
import { activityUpdate, saveEntryWithLog, recordLabel, logExport } from '../utils/activityLog';
import { printPdfDoc } from '../utils/printPdf';
import { addReceiptHeader, createReceiptDoc, getReceiptDensity, receiptTableOptions } from '../utils/pdfReceipt';
import { useExchangeRate, formatUSD, formatLBP, formatNumberInput, stripCommas } from '../utils/exchangeRate';
import { getEmployeeDisplayName } from './employees';
import { buildCustomerIndex, recordCustomerId, recordCustomerName } from '../utils/customerLink';

const DISTRIBUTION_TYPES = [
  { value: 'water-distribution', label: 'Water Distribution' },
  { value: 'pickup-water-distribution', label: 'Pickup Distribution' },
];
const getDistributionTypeLabel = (value) => DISTRIBUTION_TYPES.find((t) => t.value === value)?.label || 'N/A';

const sortByName = (a, b) => {
  const nameA = (a.name || '').trim().toLowerCase();
  const nameB = (b.name || '').trim().toLowerCase();
  if (nameA < nameB) return -1;
  if (nameA > nameB) return 1;
  return 0;
};

const toNumber = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

const WaterDistribution = () => {
  const { user } = useContext(UserContext);
  const [entries, setEntries] = useState([]);
  const [entriesLoaded, setEntriesLoaded] = useState(false);
  const [employees, setEmployees] = useState([]);
  const [customers, setCustomers] = useState([]);
  // Every customer (not just this page's type) — entries show the current
  // name of the customer they're linked to by id, so renames carry over.
  const [customerIndex, setCustomerIndex] = useState(() => buildCustomerIndex([]));
  const customerNameOf = (e) => recordCustomerName(e, customerIndex);

  // Filters
  const [customerFilter, setCustomerFilter] = useState('');
  // Free-text search across everything known about a customer (phone,
  // address/building, city, remark, the employees who served them, entry
  // remarks…) — narrows the table to the customers it matches.
  const [customerSearch, setCustomerSearch] = useState('');
  // Entries whose remark contains this text — blank = no filter.
  const [remarksFilter, setRemarksFilter] = useState('');
  // Clicking the Customer, Employee or Status header cycles A→Z, Z→A, then
  // back to newest first; clicking another header starts that one at A→Z.
  const [tableSort, setTableSort] = useState({ field: '', order: '' });
  const cycleSort = (field) => setTableSort((prev) => {
    if (prev.field !== field) return { field, order: 'asc' };
    return prev.order === 'asc' ? { field, order: 'desc' } : { field: '', order: '' };
  });
  const sortableHeader = (field, label) => {
    const order = tableSort.field === field ? tableSort.order : '';
    return (
      <th
        className="sortable-header"
        onClick={() => cycleSort(field)}
        title={order === 'asc' ? 'Sorted A→Z — click for Z→A' : order === 'desc' ? 'Sorted Z→A — click for newest first' : `Sort by ${label.toLowerCase()} A→Z`}
      >
        <div className="header-content">
          {label}
          <span className="sort-icon">{order === 'asc' ? '↑' : order === 'desc' ? '↓' : <IconArrowUpDown />}</span>
        </div>
      </th>
    );
  };
  const [employeeFilter, setEmployeeFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('All');
  // Empty array = no filter (show all statuses). Multi-select: any status in
  // this list is included.
  const [paymentStatusFilters, setPaymentStatusFilters] = useState([]);
  const togglePaymentStatusFilter = (status) => {
    setPaymentStatusFilters((prev) => (
      prev.includes(status) ? prev.filter((s) => s !== status) : [...prev, status]
    ));
  };
  const [dateFromFilter, setDateFromFilter] = useState('');
  const [dateToFilter, setDateToFilter] = useState('');

  const [errorMessage, setErrorMessage] = useState(null);
  const [successMessage, setSuccessMessage] = useState(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Bulk payment-status selection — persisted so a page refresh doesn't
  // silently drop what was checked (same pattern as Water Filling).
  // Not remembered between visits — a selection left over from an earlier
  // visit could otherwise be bulk-updated by mistake.
  const [selectedIds, setSelectedIds] = useState([]);
  const [isBulkUpdating, setIsBulkUpdating] = useState(false);

  // Drop the selection older versions of this page saved.
  useEffect(() => {
    try { localStorage.removeItem('waterDistributionSelectedIds'); } catch { /* ignore storage errors */ }
  }, []);

  // Add/Edit modal
  const [showModal, setShowModal] = useState(false);
  const [editingEntryId, setEditingEntryId] = useState(null);
  const [formCustomerId, setFormCustomerId] = useState('');
  const [formEmployeeId, setFormEmployeeId] = useState('');
  // Which service this entry is: 'water-distribution' or
  // 'pickup-water-distribution' — mirrors the customer's client-type tags
  // and picks up that tag's own pricing (see handleCustomerChange).
  const [formDistributionType, setFormDistributionType] = useState('');
  const [formDate, setFormDate] = useState('');
  const [formQuantity, setFormQuantity] = useState('1');
  const [formUnitPrice, setFormUnitPrice] = useState('');
  const [formPriceCurrency, setFormPriceCurrency] = useState('USD');
  const [formTotalPrice, setFormTotalPrice] = useState('');
  // True once the user has hand-edited Total Price — while true, changing
  // quantity/unit price no longer overwrites their override.
  const [totalPriceTouched, setTotalPriceTouched] = useState(false);
  const [formPaymentStatus, setFormPaymentStatus] = useState('Unpaid');
  const [formDatePaid, setFormDatePaid] = useState('');
  const [formRemark, setFormRemark] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const [confirm, confirmDialog] = useConfirmDialog();
  const exchangeRate = useExchangeRate();

  // ── Format helpers ──────────────────────────────
  const formatDate = (d) => {
    try {
      const date = new Date(d);
      if (isNaN(date.getTime())) return 'Invalid Date';
      const day = String(date.getDate()).padStart(2, '0');
      const month = String(date.getMonth() + 1).padStart(2, '0');
      return `${day}-${month}-${date.getFullYear()}`;
    } catch { return 'Invalid Date'; }
  };

  const formatDateForInput = (d) => {
    try {
      const date = new Date(d);
      if (isNaN(date.getTime())) return '';
      const day = String(date.getDate()).padStart(2, '0');
      const month = String(date.getMonth() + 1).padStart(2, '0');
      return `${date.getFullYear()}-${month}-${day}`;
    } catch { return ''; }
  };

  const getDateDisplay = (v) => {
    if (!v) return '';
    const [y, m, d] = v.split('-');
    return `${d}-${m}-${y}`;
  };

  const sortByDate = (items, order = 'asc') => {
    return [...items].sort((a, b) => {
      const da = new Date(a.date).getTime();
      const db = new Date(b.date).getTime();
      return order === 'asc' ? da - db : db - da;
    });
  };

  const convertDateInputToISO = (value) => {
    if (!value) return new Date().toISOString();
    const [year, month, day] = value.split('-').map(Number);
    if (!year || !month || !day) return new Date().toISOString();
    return new Date(year, month - 1, day, 12, 0, 0, 0).toISOString();
  };

  const flash = (msg, kind = 'success') => {
    if (kind === 'success') { setSuccessMessage(msg); setErrorMessage(null); }
    else { setErrorMessage(msg); setSuccessMessage(null); }
    setTimeout(() => { setSuccessMessage(null); setErrorMessage(null); }, 3500);
  };

  // ── Fetch ────────────────────────────────────────
  useEffect(() => {
    const customersRef = ref(database, 'customers');
    const employeesRef = ref(database, 'employees');
    const entriesRef = ref(database, 'waterDistributionEntries');

    const unsubCustomers = onValue(customersRef, (snap) => {
      let list = [];
      if (snap.exists()) {
        const data = snap.val();
        list = Object.keys(data)
          .filter((k) => {
            const types = data[k].clientTypes || [];
            return types.includes('water-distribution') || types.includes('pickup-water-distribution');
          })
          .map((k) => ({
            id: k,
            name: data[k].name || '',
            nameArabic: data[k].nameArabic || '',
            phone: data[k].phone || '',
            address: data[k].address || '',
            city: data[k].city || '',
            remark: data[k].remark || '',
            clientTypes: data[k].clientTypes || [],
            waterDistributionPricing: data[k].waterDistributionPricing || null,
            pickupWaterDistributionPricing: data[k].pickupWaterDistributionPricing || null,
          }));
        list.sort(sortByName);
      }
      setCustomerIndex(buildCustomerIndex(snap.exists() ? snap.val() : {}));
      setCustomers(list);
    });

    const unsubEmployees = onValue(employeesRef, (snap) => {
      let list = [];
      if (snap.exists()) {
        const data = snap.val();
        list = Object.keys(data).map((k) => ({ id: k, name: data[k].name || '', nickname: data[k].nickname || '' }));
        list.sort((a, b) => getEmployeeDisplayName(a).localeCompare(getEmployeeDisplayName(b)));
      }
      setEmployees(list);
    });

    const unsubEntries = onValue(entriesRef, (snap) => {
      if (!snap.exists()) { setEntries([]); setEntriesLoaded(true); return; }
      const data = snap.val();
      const list = Object.keys(data).map((k) => ({ id: k, ...data[k] }));
      setEntries(sortByDate(list, 'desc'));
      setEntriesLoaded(true);
    });

    return () => { unsubCustomers(); unsubEmployees(); unsubEntries(); };
  }, []);

  // Total Price = Unit Price * Quantity, recalculated whenever unit price or
  // quantity changes — unless the user has typed a manual override.
  const recalcTotalPrice = (unitPrice, quantity) => {
    const price = toNumber(unitPrice);
    return price ? String(price * toNumber(quantity)) : '';
  };

  // Shows the amount only in the currency it was actually entered in — no
  // USD/LBP conversion, since a customer's Water Distribution price is fixed
  // in whichever currency their pricing was set up in.
  const formatPrice = (amount, currency) => (currency === 'LBP' ? formatLBP(amount) : formatUSD(amount));

  const selectedFormCustomer = customers.find((c) => c.id === formCustomerId) || null;

  // Which of the two distribution services a given customer is tagged for —
  // usually just one, occasionally both (letting the user pick per entry).
  const availableTypesForCustomer = (customer) => (
    customer
      ? DISTRIBUTION_TYPES.filter((t) => (customer.clientTypes || []).includes(t.value))
      : DISTRIBUTION_TYPES
  );
  const availableTypesForForm = availableTypesForCustomer(selectedFormCustomer);

  const pricingForCustomerAndType = (customer, type) => {
    if (!customer || !type) return null;
    return type === 'pickup-water-distribution'
      ? customer.pickupWaterDistributionPricing
      : customer.waterDistributionPricing;
  };

  // Resolved live against the current Employees list (rather than the raw
  // string saved on the entry) so this always reflects their current
  // nickname. If that employee was since deleted, the name saved on the
  // entry is shown, marked "(Removed)".
  const entryEmployeeName = useCallback((entry) => {
    const assigned = employees.find((emp) => emp.id === entry.employeeId);
    if (assigned) return getEmployeeDisplayName(assigned);
    return entry.employeeName ? `${entry.employeeName} (Removed)` : '';
  }, [employees]);

  const employeeOptions = useMemo(() => {
    const names = new Set(employees.map((e) => getEmployeeDisplayName(e)).filter(Boolean));
    entries.forEach((e) => { const n = entryEmployeeName(e); if (n) names.add(n); });
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [employees, entries, entryEmployeeName]);

  // The entry open in the Edit modal — its employee may since have been
  // deleted, in which case they stay selectable (marked Removed) and saving
  // leaves them assigned.
  const editingEntry = editingEntryId ? entries.find((e) => e.id === editingEntryId) || null : null;
  const removedFormEmployee = editingEntry && editingEntry.employeeId && formEmployeeId === editingEntry.employeeId
    && !employees.some((e) => e.id === formEmployeeId)
    ? { id: editingEntry.employeeId, label: entryEmployeeName(editingEntry) || 'Unknown (Removed)' }
    : null;

  // ── Smart customer search ────────────────────────
  // Each matching customer comes with the field(s) that matched, so the
  // user sees why (e.g. "Phone: 03 12 2376"). Digits are also compared with
  // spaces/dashes stripped, so "032376" finds "03 2376".
  const customerSearchMatches = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    if (!q) return null;
    const qDigits = q.replace(/\D/g, '');
    const digitsOnly = qDigits.length > 0 && /^[\d\s\-+/]+$/.test(q);
    const hit = (value) => {
      const v = String(value || '').toLowerCase();
      if (!v) return false;
      if (v.includes(q)) return true;
      return digitsOnly && v.replace(/\D/g, '').includes(qDigits);
    };

    // Employees and remarks from each customer's entries.
    const fromEntries = new Map();
    entries.forEach((e) => {
      const id = recordCustomerId(e, customerIndex);
      if (!id) return;
      if (!fromEntries.has(id)) fromEntries.set(id, { employees: new Set(), remarks: new Set() });
      const info = fromEntries.get(id);
      const emp = entryEmployeeName(e);
      if (emp) info.employees.add(emp);
      if (e.remark) info.remarks.add(e.remark);
    });

    const results = [];
    customers.forEach((c) => {
      const reasons = [];
      const check = (label, value) => { if (hit(value)) reasons.push(`${label}: ${value}`); };
      check('Name', c.name);
      check('Arabic Name', c.nameArabic);
      check('Phone', c.phone);
      check('Address', c.address);
      check('City', c.city);
      check('Remark', c.remark);
      const info = fromEntries.get(c.id);
      if (info) {
        info.employees.forEach((n) => check('Employee', n));
        info.remarks.forEach((r) => check('Entry Remark', r));
      }
      if (reasons.length > 0) results.push({ customer: c, reasons });
    });
    return results;
  }, [customerSearch, customers, entries, customerIndex, entryEmployeeName]);

  // ── Filters ──────────────────────────────────────
  const filtered = useMemo(() => {
    let result = entries;

    if (customerSearchMatches) {
      const ids = new Set(customerSearchMatches.map((m) => m.customer.id));
      result = result.filter((e) => ids.has(recordCustomerId(e, customerIndex)));
    }

    if (customerFilter) {
      const cf = customerFilter.toLowerCase();
      result = result.filter((e) =>
        recordCustomerName(e, customerIndex).toLowerCase().includes(cf) ||
        (e.customerName || '').toLowerCase().includes(cf) ||
        (e.customerNameArabic || '').toLowerCase().includes(cf)
      );
    }

    if (remarksFilter.trim()) {
      const rf = remarksFilter.trim().toLowerCase();
      result = result.filter((e) => (e.remark || '').toLowerCase().includes(rf));
    }

    if (employeeFilter) {
      result = result.filter((e) => entryEmployeeName(e) === employeeFilter);
    }

    if (typeFilter !== 'All') {
      result = result.filter((e) => (e.distributionType || '') === typeFilter);
    }

    if (paymentStatusFilters.length > 0) {
      result = result.filter((e) => paymentStatusFilters.includes(e.paymentStatus || ''));
    }

    if (dateFromFilter || dateToFilter) {
      const fromMs = dateFromFilter ? new Date(`${dateFromFilter}T00:00:00`).getTime() : null;
      const toMs = dateToFilter ? new Date(`${dateToFilter}T23:59:59.999`).getTime() : null;
      result = result.filter((e) => {
        const ms = new Date(e.date).getTime();
        if (isNaN(ms)) return false;
        if (fromMs !== null && ms < fromMs) return false;
        if (toMs !== null && ms > toMs) return false;
        return true;
      });
    }

    const byDate = sortByDate(result, 'desc');
    if (!tableSort.field) return byDate;
    // Stable sort, so entries with the same value stay newest first; entries
    // with no value always go last.
    const sortValue = {
      customer: (e) => recordCustomerName(e, customerIndex),
      employee: (e) => entryEmployeeName(e),
      status: (e) => e.paymentStatus || 'Unpaid',
    }[tableSort.field];
    const dir = tableSort.order === 'asc' ? 1 : -1;
    return [...byDate].sort((a, b) => {
      const va = String(sortValue(a) || '').trim();
      const vb = String(sortValue(b) || '').trim();
      if (!va || !vb) return (va ? 0 : 1) - (vb ? 0 : 1);
      return dir * va.localeCompare(vb, undefined, { sensitivity: 'base' });
    });
  }, [entries, customerIndex, entryEmployeeName, customerSearchMatches, customerFilter, remarksFilter, tableSort, employeeFilter, typeFilter, paymentStatusFilters, dateFromFilter, dateToFilter]);

  // The saved selection is never pruned automatically — a refresh can deliver
  // entries in more than one snapshot, and pruning against an early one wiped
  // restored check marks. Ids whose entry no longer exists are just ignored
  // for counts and bulk actions (and dropped when deleted from this page).
  const liveSelectedIds = useMemo(() => {
    if (!entriesLoaded) return selectedIds;
    const ids = new Set(entries.map((e) => e.id));
    return selectedIds.filter((id) => ids.has(id));
  }, [selectedIds, entries, entriesLoaded]);

  const toggleSelected = (id) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const allFilteredSelected = filtered.length > 0 && filtered.every((e) => selectedIds.includes(e.id));
  const toggleSelectAll = () => {
    setSelectedIds(allFilteredSelected ? [] : filtered.map((e) => e.id));
  };

  const clearSelection = () => setSelectedIds([]);

  // Clicking "Paid" opens this inline picker instead of applying immediately,
  // so one Date Paid can be applied to every selected entry at once.
  const [showBulkDatePaid, setShowBulkDatePaid] = useState(false);
  const [bulkRemark, setBulkRemark] = useState('');
  const [bulkDatePaid, setBulkDatePaid] = useState(() => formatDateForInput(new Date().toISOString()));

  // `remark` (optional, Mark as Paid only) is added to every selected record's
  // remark — appended after any existing remark so nothing is lost.
  const handleBulkPaymentStatus = async (status, datePaid = null, remark = '') => {
    if (liveSelectedIds.length === 0 || isBulkUpdating) return;
    // Lock the bulk buttons immediately — not just once the write starts —
    // so clicking a second status while this confirmation popup is still
    // open can't open a second popup that silently replaces this one.
    setIsBulkUpdating(true);
    // Snapshot the ids being written — selectedIds is cleared right after,
    // so this is what we verify against below.
    const targetIds = [...liveSelectedIds].filter((id) => filtered.some((r) => r.id === id));
    if (targetIds.length === 0) { setIsBulkUpdating(false); return; }

    // Show exactly which entries are about to change before committing —
    // so a stale/mismatched selection is caught here instead of discovered
    // after the fact.
    const targetEntries = targetIds
      .map((id) => entries.find((e) => e.id === id))
      .filter(Boolean);
    const confirmed = await confirm({
      title: `Mark ${targetIds.length} ${targetIds.length === 1 ? 'entry' : 'entries'} as ${status}?`,
      message: (
        <div>
          <p>The following {targetIds.length === 1 ? 'entry' : 'entries'} will be marked <strong>{status}</strong>:</p>
          <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid var(--border-light)', borderRadius: 6, padding: '6px 10px', marginTop: 8 }}>
            {targetEntries.map((e) => (
              <div key={e.id} style={{ fontSize: 13, padding: '3px 0' }}>
                {formatDate(e.date)} — {customerNameOf(e) || 'N/A'} ({getDistributionTypeLabel(e.distributionType)})
              </div>
            ))}
          </div>
          {(targetEntries.length > 10 || (status !== 'Free' && targetEntries.some((r) => r.paymentStatus === 'Free'))) && (
            <p style={{ color: 'var(--red, #dc3545)', marginTop: 8, fontWeight: 600 }}>
              Check this list carefully:
              {targetEntries.length > 10 && ` ${targetEntries.length} records will change.`}
              {status !== 'Free' && targetEntries.some((r) => r.paymentStatus === 'Free')
                && ` ${targetEntries.filter((r) => r.paymentStatus === 'Free').length} Free item(s) will become ${status}.`}
            </p>
          )}
          {targetEntries.length < targetIds.length && (
            <p style={{ color: 'var(--red, #dc3545)', marginTop: 8 }}>
              {targetIds.length - targetEntries.length} selected {targetIds.length - targetEntries.length === 1 ? 'entry no longer exists' : 'entries no longer exist'} and will be skipped.
            </p>
          )}
        </div>
      ),
      confirmLabel: `Yes, mark as ${status}`,
      danger: false,
    });
    if (!confirmed) { setIsBulkUpdating(false); return; }

    try {
      // Only write to ids confirmed to still exist (targetEntries) — never
      // write to a path that isn't a real record, which would silently
      // create an orphan node instead of erroring.
      const writeIds = targetEntries.map((e) => e.id);
      const updates = {};
      writeIds.forEach((id) => {
        updates[`waterDistributionEntries/${id}/paymentStatus`] = status;
        // Free totals 0; an entry leaving Free gets Unit Price × Quantity back.
        const entry = targetEntries.find((r) => r.id === id);
        if (status === 'Free') {
          updates[`waterDistributionEntries/${id}/totalPrice`] = 0;
        } else if (entry?.paymentStatus === 'Free') {
          updates[`waterDistributionEntries/${id}/totalPrice`] = toNumber(entry.unitPrice) * toNumber(entry.quantity);
        }
        if (status === 'Paid') {
          updates[`waterDistributionEntries/${id}/datePaid`] = convertDateInputToISO(datePaid || formatDateForInput(new Date().toISOString()));
          const newRemark = String(remark || '').trim();
          if (newRemark) {
            const existing = String(targetEntries.find((r) => r.id === id)?.remark || '').trim();
            updates[`waterDistributionEntries/${id}/remark`] = existing ? `${existing} | ${newRemark}` : newRemark;
          }
        }
      });
      Object.assign(updates, activityUpdate(user, {
        section: 'Water Distribution',
        action: 'Bulk status',
        summary: `Marked ${writeIds.length} Water Distribution ${writeIds.length === 1 ? 'entry' : 'entries'} as ${status}${status === 'Paid' && datePaid ? ` (Date Paid ${datePaid})` : ''}`,
        details: {
          collection: 'waterDistributionEntries',
          status,
          datePaid: status === 'Paid' ? (datePaid || null) : null,
          remark: remark || null,
          records: targetEntries.map((e) => ({ id: e.id, label: recordLabel(e), from: e.paymentStatus || null })),
        },
      }));
      await update(ref(database), updates);
      flash(`Marked ${writeIds.length} ${writeIds.length === 1 ? 'entry' : 'entries'} as ${status}.`);
      setSelectedIds([]);
      setShowBulkDatePaid(false);
      setBulkRemark('');

      // Firebase's update() is atomic — it either applies to every path or
      // throws — but verify anyway so a mismatch is surfaced immediately
      // instead of silently going unnoticed.
      const snap = await get(ref(database, 'waterDistributionEntries'));
      const data = snap.exists() ? snap.val() : {};
      const notApplied = writeIds.filter((id) => data[id]?.paymentStatus !== status);
      if (notApplied.length > 0) {
        console.error('Bulk payment status: some ids did not apply', notApplied);
        flash(`${notApplied.length} of ${writeIds.length} entries did not update — they may have been deleted or changed by someone else. Refresh and try again.`, 'error');
      }
    } catch (err) {
      console.error('Bulk payment status update failed:', err);
      flash(`Failed to update entries: ${err?.message || err}`, 'error');
    } finally {
      setIsBulkUpdating(false);
    }
  };

  const totals = useMemo(() => {
    const t = { count: 0, quantity: 0, paidCount: 0, unpaidCount: 0, holdCount: 0, freeCount: 0, totalPriceUSD: 0, totalPriceLBP: 0 };
    for (const e of filtered) {
      t.count += 1;
      t.quantity += toNumber(e.quantity);
      if (e.paymentStatus === 'Paid') t.paidCount += 1;
      else if (e.paymentStatus === 'Hold') t.holdCount += 1;
      else if (e.paymentStatus === 'Free') t.freeCount += 1;
      else t.unpaidCount += 1;

      if (e.priceCurrency === 'LBP') t.totalPriceLBP += toNumber(e.totalPrice);
      else t.totalPriceUSD += toNumber(e.totalPrice);
    }
    return t;
  }, [filtered]);

  const clearAllFilters = () => {
    setCustomerFilter('');
    setCustomerSearch('');
    setRemarksFilter('');
    setEmployeeFilter('');
    setTypeFilter('All');
    setPaymentStatusFilters([]);
    setDateFromFilter('');
    setDateToFilter('');
  };

  // Prints the entries exactly as currently filtered, with the active filters
  // in the header. Each price stays in the currency it was entered in, so
  // USD and LBP are totalled separately (no conversion, like the page).
  const handlePrint = async () => {
    if (filtered.length === 0) { flash('No entries to print.', 'error'); return; }

    const rows = filtered.map((e) => [
      formatDate(e.date),
      customerNameOf(e) || 'N/A',
      entryEmployeeName(e) || '—',
      getDistributionTypeLabel(e.distributionType),
      String(toNumber(e.quantity)),
      formatPrice(toNumber(e.unitPrice), e.priceCurrency),
      formatPrice(toNumber(e.totalPrice), e.priceCurrency),
      e.paymentStatus || 'Unpaid',
      e.remark || '',
    ]);

    const filterParts = [
      customerSearch.trim() && `Search: "${customerSearch.trim()}"`,
      employeeFilter && `Employee: ${employeeFilter}`,
      typeFilter !== 'All' && `Type: ${getDistributionTypeLabel(typeFilter)}`,
      paymentStatusFilters.length > 0 && `Status: ${paymentStatusFilters.join(', ')}`,
      remarksFilter.trim() && `Remarks: "${remarksFilter.trim()}"`,
    ].filter(Boolean);
    const dateRange = dateFromFilter || dateToFilter
      ? `${dateFromFilter ? getDateDisplay(dateFromFilter) : 'Start'} to ${dateToFilter ? getDateDisplay(dateToFilter) : 'Today'}`
      : 'All time';

    const doc = createReceiptDoc(jsPDF, { format: 'a4' });
    const density = getReceiptDensity(rows.length);
    const startY = await addReceiptHeader(doc, {
      title: 'WATER DISTRIBUTION',
      clientLabel: 'Customer',
      client: [customerFilter || 'All Customers', ...filterParts].join(' · '),
      dateRange,
      compact: true,
    });

    autoTable(doc, {
      ...receiptTableOptions({
        head: ['Date', 'Customer', 'Employee', 'Type', 'Qty', 'Unit Price', 'Total', 'Status', 'Remarks'],
        body: rows,
        startY,
        rightAlignedColumns: [4, 5, 6],
        density,
      }),
      columnStyles: {
        0: { cellWidth: 24 },
        1: { cellWidth: 45 },
        2: { cellWidth: 30 },
        3: { cellWidth: 30 },
        4: { halign: 'right', cellWidth: 14 },
        5: { halign: 'right', cellWidth: 24 },
        6: { halign: 'right', cellWidth: 26 },
        7: { cellWidth: 18 },
        8: { cellWidth: 66 },
      },
    });

    const summary = [
      ['Entries', String(totals.count)],
      ['Total Quantity', String(totals.quantity)],
      ...(totals.totalPriceUSD ? [['Total (USD)', formatUSD(totals.totalPriceUSD)]] : []),
      ...(totals.totalPriceLBP ? [['Total (LBP)', formatLBP(totals.totalPriceLBP)]] : []),
    ];
    const pageWidth = doc.internal.pageSize.getWidth();
    autoTable(doc, {
      body: summary,
      startY: doc.lastAutoTable.finalY + 4,
      theme: 'plain',
      tableWidth: 80,
      margin: { left: pageWidth - 90 },
      styles: { fontSize: density.fontSize + 1, cellPadding: 1.2 },
      columnStyles: { 0: { fontStyle: 'bold' }, 1: { halign: 'right', fontStyle: 'bold' } },
    });

    logExport(user, 'Water Distribution', `entries (${filtered.length})`, 'PDF', true);
    printPdfDoc(doc);
  };

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      setIsRefreshing(false);
    }
  };

  // ── Add / Edit modal ──────────────────────────────
  const openAddModal = () => {
    setEditingEntryId(null);
    setFormCustomerId('');
    setFormEmployeeId('');
    setFormDistributionType('');
    setFormDate(formatDateForInput(new Date().toISOString()));
    setFormQuantity('1');
    setFormUnitPrice('');
    setFormPriceCurrency('USD');
    setFormTotalPrice('');
    setTotalPriceTouched(false);
    setFormPaymentStatus('Unpaid');
    setFormDatePaid('');
    setFormRemark('');
    setShowModal(true);
  };

  const openEditModal = (entry) => {
    setEditingEntryId(entry.id);
    setFormCustomerId(entry.customerId || recordCustomerId(entry, customerIndex));
    setFormEmployeeId(entry.employeeId || employees.find((e) => e.name === entry.employeeName)?.id || '');
    setFormDistributionType(entry.distributionType || '');
    setFormDate(formatDateForInput(entry.date));
    setFormQuantity(String(toNumber(entry.quantity)));
    setFormUnitPrice(entry.unitPrice != null ? String(toNumber(entry.unitPrice)) : '');
    setFormPriceCurrency(entry.priceCurrency || 'USD');
    // Show the saved Total Price as-is when the modal opens, but leave it
    // untouched (not "manually overridden") so changing Quantity or Unit
    // Price during this edit still recalculates it live — same as when
    // adding a new entry. It only stops tracking once the user actually
    // types into Total Price themselves.
    setFormTotalPrice(entry.totalPrice != null ? String(toNumber(entry.totalPrice)) : '');
    setTotalPriceTouched(false);
    setFormPaymentStatus(entry.paymentStatus || 'Unpaid');
    setFormDatePaid(entry.datePaid ? formatDateForInput(entry.datePaid) : '');
    setFormRemark(entry.remark || '');
    setShowModal(true);
  };

  // ── Bulk comment ───────────────────────
  // Sets the typed comment on every selected entry, replacing what was there.
  const [showBulkComment, setShowBulkComment] = useState(false);
  const [bulkComment, setBulkComment] = useState('');
  // Comments already in use, offered as suggestions so the same wording is
  // reused (the Client Reports comment dropdown groups by exact text).
  const commentSuggestions = useMemo(() => {
    const seen = new Map();
    entries.forEach((e) => String(e.remark || '').split('|').map((p) => p.trim()).filter(Boolean)
      .forEach((p) => { if (!seen.has(p.toLowerCase())) seen.set(p.toLowerCase(), p); }));
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  }, [entries]);

  const handleBulkComment = async () => {
    const text = bulkComment.trim();
    if (liveSelectedIds.length === 0 || isBulkUpdating) return;
    if (!text) { flash('Type a comment first.', 'error'); return; }
    setIsBulkUpdating(true);
    const targetIds = [...liveSelectedIds].filter((id) => filtered.some((r) => r.id === id));
    const targetEntries = targetIds.map((id) => entries.find((e) => e.id === id)).filter(Boolean);
    if (targetEntries.length === 0) { setIsBulkUpdating(false); return; }
    const newRemark = () => text;
    const confirmed = await confirm({
      title: `Set the comment on ${targetEntries.length} ${targetEntries.length === 1 ? 'entry' : 'entries'}?`,
      message: (
        <div>
          <div style={{ maxHeight: 260, overflowY: 'auto', border: '1px solid var(--border-light)', borderRadius: 6, padding: '6px 10px', marginTop: 8 }}>
            {targetEntries.map((e) => (
              <div key={e.id} style={{ fontSize: 13, padding: '3px 0' }}>
                {formatDate(e.date)} — {customerNameOf(e) || 'N/A'}: <em>{e.remark || '—'}</em> → <strong>{newRemark(e) || '—'}</strong>
              </div>
            ))}
          </div>
          {targetEntries.length > 10 && (
            <p style={{ color: 'var(--red, #dc3545)', marginTop: 8, fontWeight: 600 }}>
              Check this list carefully: {targetEntries.length} records will change.
            </p>
          )}
        </div>
      ),
      confirmLabel: 'Yes, save comments',
      danger: false,
    });
    if (!confirmed) { setIsBulkUpdating(false); return; }
    try {
      const updates = {};
      targetEntries.forEach((e) => { updates[`waterDistributionEntries/${e.id}/remark`] = newRemark(e); });
      Object.assign(updates, activityUpdate(user, {
        section: 'Water Distribution',
        action: 'Bulk comment',
        summary: `Set comment "${text}" on ${targetEntries.length} Water Distribution ${targetEntries.length === 1 ? 'entry' : 'entries'}`,
        details: {
          collection: 'waterDistributionEntries',
          comment: text,
          records: targetEntries.map((e) => ({ id: e.id, label: recordLabel(e), from: e.remark || null })),
        },
      }));
      await update(ref(database), updates);
      flash(`Comment saved on ${targetEntries.length} ${targetEntries.length === 1 ? 'entry' : 'entries'}.`);
      setSelectedIds([]);
      setShowBulkComment(false);
      setBulkComment('');
    } catch (err) {
      console.error('Bulk comment failed:', err);
      flash(`Failed to save comments: ${err?.message || err}`, 'error');
    } finally {
      setIsBulkUpdating(false);
    }
  };

  const handleBulkStatusClick = (status) => {
    if (status === 'Paid') {
      setBulkDatePaid(formatDateForInput(new Date().toISOString()));
      setBulkRemark('');
      setShowBulkComment(false);
      setShowBulkDatePaid(true);
      return;
    }
    handleBulkPaymentStatus(status);
  };

  // Switching to Paid defaults Date Paid to today (only if it's not already
  // set) so the field isn't left blank; switching away leaves it untouched.
  // Free always totals 0; leaving Free goes back to Unit Price × Quantity.
  const handlePaymentStatusChange = (status) => {
    setFormPaymentStatus(status);
    if (status === 'Paid' && !formDatePaid) {
      setFormDatePaid(formatDateForInput(new Date().toISOString()));
    }
    if (status === 'Free') {
      setFormTotalPrice('0');
    } else if (formPaymentStatus === 'Free') {
      setTotalPriceTouched(false);
      setFormTotalPrice(recalcTotalPrice(formUnitPrice, formQuantity));
    }
  };
  // Total for the current price/quantity — 0 while the entry is Free.
  const autoTotalPrice = (unitPrice, quantity) => (formPaymentStatus === 'Free' ? '0' : recalcTotalPrice(unitPrice, quantity));

  const closeModal = () => { setShowModal(false); setEditingEntryId(null); };

  // Selecting a customer auto-picks their distribution Type (when they're
  // only tagged for one of the two) and its matching price — the user can
  // still change the Type/price manually afterward.
  const handleCustomerChange = (customerId) => {
    setFormCustomerId(customerId);
    const customer = customers.find((c) => c.id === customerId);
    const types = availableTypesForCustomer(customer);
    const newType = types.length === 1 ? types[0].value
      : (types.some((t) => t.value === formDistributionType) ? formDistributionType : '');
    setFormDistributionType(newType);

    const pricing = pricingForCustomerAndType(customer, newType);
    const newUnitPrice = pricing ? String(toNumber(pricing.price)) : '';
    setFormUnitPrice(newUnitPrice);
    setFormPriceCurrency(pricing?.currency || 'USD');
    setTotalPriceTouched(false);
    setFormTotalPrice(autoTotalPrice(newUnitPrice, formQuantity));
  };

  const handleEmployeeChange = (employeeId) => {
    setFormEmployeeId(employeeId);
  };

  // Changing Type re-applies that type's price for the current customer —
  // a genuinely different type means a genuinely different price.
  const handleDistributionTypeChange = (type) => {
    setFormDistributionType(type);
    const pricing = pricingForCustomerAndType(selectedFormCustomer, type);
    const newUnitPrice = pricing ? String(toNumber(pricing.price)) : '';
    setFormUnitPrice(newUnitPrice);
    setFormPriceCurrency(pricing?.currency || 'USD');
    setTotalPriceTouched(false);
    setFormTotalPrice(autoTotalPrice(newUnitPrice, formQuantity));
  };

  const handleUnitPriceChange = (value) => {
    setFormUnitPrice(value);
    if (!totalPriceTouched) {
      setFormTotalPrice(autoTotalPrice(value, formQuantity));
    }
  };

  const handleQuantityChange = (value) => {
    setFormQuantity(value);
    if (!totalPriceTouched) {
      setFormTotalPrice(autoTotalPrice(formUnitPrice, value));
    }
  };

  const handleTotalPriceChange = (value) => {
    setFormTotalPrice(value);
    setTotalPriceTouched(true);
  };

  // Customer is only required when adding a new entry — an existing entry
  // saved before Customer existed as a field can still be edited (e.g. to
  // fix quantity/price) without being forced to backfill it first.
  const customerRequired = !editingEntryId;

  // Employee is always optional — adding or editing an entry never requires
  // picking one.
  const canSave = Boolean(
    (formCustomerId || !customerRequired) &&
    formDistributionType &&
    formDate &&
    toNumber(formQuantity) > 0 &&
    !isSaving
  );

  // Surfaced near the Save button so a disabled Update isn't silently
  // confusing — this matters most when editing an entry saved before
  // Customer existed as a field, which leaves it unset.
  const missingFieldMessages = [
    !formCustomerId && customerRequired && 'Select a Customer',
    !formDistributionType && 'Select a Type',
    !formDate && 'Select a Date',
    toNumber(formQuantity) <= 0 && 'Enter a Quantity greater than 0',
  ].filter(Boolean);

  const handleSave = async () => {
    if (!canSave) return;
    // Customer may be intentionally left unset when editing an old entry —
    // only validate it if the user actually picked one (or it's required).
    let selectedCustomer = null;
    if (formCustomerId) {
      selectedCustomer = customers.find((c) => c.id === formCustomerId);
      if (!selectedCustomer) {
        flash('Selected customer is no longer available.', 'error');
        return;
      }
    } else if (customerRequired) {
      flash('Select a customer.', 'error');
      return;
    }
    // Employee is optional — only validate it if the user actually picked one.
    let selectedEmployee = null;
    if (formEmployeeId) {
      selectedEmployee = employees.find((e) => e.id === formEmployeeId);
      if (!selectedEmployee && !removedFormEmployee) {
        flash('Selected employee is no longer available.', 'error');
        return;
      }
    }

    setIsSaving(true);
    try {
      const quantity = toNumber(formQuantity);
      const unitPrice = toNumber(formUnitPrice);
      // Total Price is user-editable — save what's in the field (defaulting
      // to Unit Price × Quantity if it was left blank) rather than forcing
      // the calculated value.
      const totalPrice = formPaymentStatus === 'Free' ? 0
        : (formTotalPrice !== '' ? toNumber(formTotalPrice) : unitPrice * quantity);

      const payload = {
        // Omitted (not cleared) when left unset on an old entry — Firebase's
        // update() only touches keys present here, so this preserves
        // whatever the entry already had for customer.
        ...(selectedCustomer ? {
          customerId: selectedCustomer.id,
          customerName: selectedCustomer.name || '',
          customerNameArabic: selectedCustomer.nameArabic || '',
        } : {}),
        // Omitted (not cleared) when left unset — Firebase's update() only
        // touches keys present here, so this preserves whatever the entry
        // already had for employee.
        ...(selectedEmployee ? { employeeId: selectedEmployee.id, employeeName: selectedEmployee.name || '' } : {}),
        distributionType: formDistributionType,
        date: convertDateInputToISO(formDate),
        quantity,
        unitPrice,
        priceCurrency: formPriceCurrency,
        totalPrice,
        paymentStatus: formPaymentStatus,
        datePaid: formPaymentStatus === 'Paid'
          ? convertDateInputToISO(formDatePaid || formatDateForInput(new Date().toISOString()))
          : null,
        remark: formRemark.trim(),
      };

      if (editingEntryId) {
        await saveEntryWithLog(user, {
          collection: 'waterDistributionEntries',
          section: 'Water Distribution',
          id: editingEntryId,
          before: entries.find((e) => e.id === editingEntryId),
          data: payload,
        });
        flash('Entry updated.');
      } else {
        await saveEntryWithLog(user, {
          collection: 'waterDistributionEntries',
          section: 'Water Distribution',
          data: {
            ...payload,
            loggedBy: user?.name || user?.displayName || user?.email || 'Unknown',
            loggedByUid: user?.uid || '',
            createdAt: new Date().toISOString(),
          },
        });
        flash('Entry saved.');
      }
      closeModal();
    } catch (err) {
      console.error('Water Distribution save failed:', err);
      flash(`Failed to save entry: ${err?.message || err}`, 'error');
    } finally {
      setIsSaving(false);
    }
  };

  // ── Delete ───────────────────────
  const requestDelete = async (id) => {
    const confirmed = await confirm({
      title: 'Delete Entry?',
      message: 'This entry will be removed from Water Distribution records and moved to Trash, where an admin can restore it.',
    });
    if (!confirmed) return;
    try {
      await moveToTrash('waterDistributionEntries', id, user);
      setSelectedIds((prev) => prev.filter((x) => x !== id));
      flash('Entry deleted.');
    } catch (err) {
      console.error(err);
      flash(`Failed to delete entry: ${err?.message || err}`, 'error');
    }
  };

  // ── Render ───────────────────────────────────────
  return (
    <div className="page-shell">
      <PageHeader
        title="Water Distribution"
        subtitle="Track water distribution entries per customer."
        actions={(
          <>
            <button className="btn-secondary" onClick={handleRefresh} disabled={isRefreshing}>
              <IconRefresh /> {isRefreshing ? 'Refreshing...' : 'Refresh'}
            </button>
            <button className="btn-secondary" onClick={handlePrint} disabled={filtered.length === 0}>
              Print
            </button>
            <button className="btn-primary" onClick={openAddModal}>
              <IconPlus /> Add Entry
            </button>
          </>
        )}
      />

      {successMessage && <div className="success-message">{successMessage}</div>}
      {errorMessage && <div className="error-message">{errorMessage}</div>}

      {/* Summary */}
      {filtered.length > 0 && (
        <div className="kpi-grid">
          <div className="kpi-card">
            <div className="kpi-card-label">Entries</div>
            <div className="kpi-card-value">{totals.count}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-card-label">Total Quantity</div>
            <div className="kpi-card-value">{totals.quantity}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-card-label">Total Account (USD)</div>
            <div className="kpi-card-value">{formatUSD(totals.totalPriceUSD)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-card-label">Total Account (LL)</div>
            <div className="kpi-card-value">{formatLBP(totals.totalPriceLBP)}</div>
          </div>
          <div className="kpi-card tone-green">
            <div className="kpi-card-label">Paid</div>
            <div className="kpi-card-value">{totals.paidCount}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-card-label">Unpaid</div>
            <div className="kpi-card-value">{totals.unpaidCount}</div>
          </div>
          <div className="kpi-card tone-cyan">
            <div className="kpi-card-label">Hold</div>
            <div className="kpi-card-value">{totals.holdCount}</div>
          </div>
          <div className="kpi-card tone-purple">
            <div className="kpi-card-label">Free</div>
            <div className="kpi-card-value">{totals.freeCount}</div>
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="filters-section">
        <div className="filters-grid">
          <div className="filter-group">
            <label>Customer</label>
            <select value={customerFilter} onChange={(e) => setCustomerFilter(e.target.value)}>
              <option value="">All Customers</option>
              {customers.map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
            </select>
          </div>

          <div className="filter-group">
            <label>Search Customer</label>
            <input
              type="text"
              value={customerSearch}
              onChange={(e) => setCustomerSearch(e.target.value)}
              placeholder="Name, phone, building, employee…"
            />
          </div>

          <div className="filter-group">
            <label>Remarks</label>
            <input
              type="text"
              list="wd-remarks-filter-options"
              value={remarksFilter}
              onChange={(e) => setRemarksFilter(e.target.value)}
              placeholder="Type or pick a remark"
            />
            <datalist id="wd-remarks-filter-options">
              {commentSuggestions.map((c) => <option key={c} value={c} />)}
            </datalist>
          </div>

          <div className="filter-group">
            <label>Employee</label>
            <select value={employeeFilter} onChange={(e) => setEmployeeFilter(e.target.value)}>
              <option value="">All Employees</option>
              {employeeOptions.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </div>

          <div className="filter-group">
            <label>Type</label>
            <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
              <option value="All">All Types</option>
              {DISTRIBUTION_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
          </div>

          <div className="filter-group">
            <label>Payment Status</label>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {['Paid', 'Unpaid', 'Hold', 'Free'].map((s) => (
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
            </div>
          </div>

          <div className="filter-group">
            <label>From Date</label>
            <input type="date" value={dateFromFilter} onChange={(e) => setDateFromFilter(e.target.value)} />
          </div>

          <div className="filter-group">
            <label>To Date</label>
            <input type="date" value={dateToFilter} onChange={(e) => setDateToFilter(e.target.value)} />
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
          <div className="filter-actions">
            <button className="btn-secondary" onClick={clearAllFilters}>Clear Filters</button>
          </div>
          <div className="exchange-rate-banner">
            <span className="exchange-rate-banner-label">Exchange Rate</span>
            <span className="exchange-rate-banner-value">1 USD = {exchangeRate.toLocaleString('en-US')} L.L</span>
          </div>
        </div>
      </div>

      {/* Smart search results — the customers the search matched, and why */}
      {customerSearchMatches && (
        <div className="active-filters" style={{ alignItems: 'flex-start' }}>
          <span className="active-filters-title">
            {customerSearchMatches.length === 0
              ? `No customers match "${customerSearch.trim()}"`
              : `${customerSearchMatches.length} customer${customerSearchMatches.length === 1 ? '' : 's'} match "${customerSearch.trim()}":`}
          </span>
          <div className="filter-tags">
            {customerSearchMatches.map(({ customer, reasons }) => (
              <button
                key={customer.id}
                type="button"
                className="btn-secondary"
                title="Show only this customer"
                onClick={() => { setCustomerFilter(customer.name); setCustomerSearch(''); }}
                style={{ padding: '4px 10px', fontSize: 12, textAlign: 'left' }}
              >
                <strong>{customer.name || customer.nameArabic}</strong>
                <span style={{ color: 'var(--text-muted)' }}> — {reasons.join(' · ')}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Active filter tags */}
      {(customerFilter || customerSearch.trim() || remarksFilter.trim() || employeeFilter || typeFilter !== 'All' || paymentStatusFilters.length > 0 || dateFromFilter || dateToFilter) && (
        <div className="active-filters">
          <span className="active-filters-title">Active Filters:</span>
          <div className="filter-tags">
            {customerFilter && <span className="filter-tag">Customer: {customerFilter}<button onClick={() => setCustomerFilter('')}><IconX /></button></span>}
            {customerSearch.trim() && <span className="filter-tag">Search: {customerSearch.trim()}<button onClick={() => setCustomerSearch('')}><IconX /></button></span>}
            {remarksFilter.trim() && <span className="filter-tag">Remarks: {remarksFilter.trim()}<button onClick={() => setRemarksFilter('')}><IconX /></button></span>}
            {employeeFilter && <span className="filter-tag">Employee: {employeeFilter}<button onClick={() => setEmployeeFilter('')}><IconX /></button></span>}
            {typeFilter !== 'All' && <span className="filter-tag">Type: {getDistributionTypeLabel(typeFilter)}<button onClick={() => setTypeFilter('All')}><IconX /></button></span>}
            {paymentStatusFilters.map((s) => (
              <span key={s} className="filter-tag">Status: {s}<button onClick={() => togglePaymentStatusFilter(s)}><IconX /></button></span>
            ))}
            {dateFromFilter && <span className="filter-tag">From: {getDateDisplay(dateFromFilter)}<button onClick={() => setDateFromFilter('')}><IconX /></button></span>}
            {dateToFilter && <span className="filter-tag">To: {getDateDisplay(dateToFilter)}<button onClick={() => setDateToFilter('')}><IconX /></button></span>}
          </div>
        </div>
      )}

      {/* Bulk actions */}
      {liveSelectedIds.length > 0 && (
        <div className="filters-section" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <strong>{liveSelectedIds.length} selected</strong>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Set payment status:</span>
            {['Paid', 'Unpaid', 'Hold', 'Free'].map((s) => (
              <button
                key={s}
                type="button"
                className="btn-secondary"
                disabled={isBulkUpdating}
                onClick={() => handleBulkStatusClick(s)}
                style={{ padding: '4px 10px', fontSize: 12 }}
              >
                {s}
              </button>
            ))}
            <button
              type="button"
              className="btn-secondary"
              disabled={isBulkUpdating}
              onClick={() => { setShowBulkDatePaid(false); setShowBulkComment(true); }}
              style={{ padding: '4px 10px', fontSize: 12 }}
            >
              Comment
            </button>
          </div>
          <button className="btn-secondary" onClick={clearSelection} disabled={isBulkUpdating}>Clear Selection</button>

          {showBulkComment && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', width: '100%' }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Comment for all {liveSelectedIds.length} selected:</span>
              <input
                type="text"
                list="wd-comment-suggestions"
                value={bulkComment}
                onChange={(e) => setBulkComment(e.target.value)}
                placeholder="Type or pick a comment"
                style={{ padding: '4px 8px', fontSize: 12, minWidth: 220 }}
              />
              <datalist id="wd-comment-suggestions">
                {commentSuggestions.map((c) => <option key={c} value={c} />)}
              </datalist>
              <button
                type="button"
                className="btn-primary"
                disabled={isBulkUpdating}
                onClick={handleBulkComment}
                style={{ padding: '4px 10px', fontSize: 12 }}
              >
                Apply
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={isBulkUpdating}
                onClick={() => setShowBulkComment(false)}
                style={{ padding: '4px 10px', fontSize: 12 }}
              >
                Cancel
              </button>
            </div>
          )}

          {showBulkDatePaid && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', width: '100%' }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Date Paid for all {liveSelectedIds.length} selected:</span>
              <input
                type="date"
                value={bulkDatePaid}
                onChange={(e) => setBulkDatePaid(e.target.value)}
                style={{ padding: '4px 8px', fontSize: 12 }}
              />
              <input
                type="text"
                value={bulkRemark}
                onChange={(e) => setBulkRemark(e.target.value)}
                placeholder="Remark (optional)"
                style={{ padding: '4px 8px', fontSize: 12, minWidth: 200 }}
              />
              <button
                type="button"
                className="btn-primary"
                disabled={isBulkUpdating}
                onClick={() => handleBulkPaymentStatus('Paid', bulkDatePaid, bulkRemark)}
                style={{ padding: '4px 10px', fontSize: 12 }}
              >
                Apply
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={isBulkUpdating}
                onClick={() => setShowBulkDatePaid(false)}
                style={{ padding: '4px 10px', fontSize: 12 }}
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      )}

      {/* Table */}
      <div className="table-container">
        {filtered.length === 0 ? (
          <div className="empty-table">
            <p>No Water Distribution entries match the current filters.</p>
            <button className="btn-secondary" onClick={clearAllFilters} style={{ marginTop: 10 }}>Clear Filters</button>
          </div>
        ) : (
          <table className="data-table dense">
            <thead>
              <tr>
                <th style={{ width: 32 }}>
                  <input type="checkbox" checked={allFilteredSelected} onChange={toggleSelectAll} title="Select all" />
                </th>
                <th>Date</th>
                {sortableHeader('customer', 'Customer')}
                {sortableHeader('employee', 'Employee')}
                <th>Type</th>
                <th className="text-right">Quantity</th>
                <th>Unit Price</th>
                <th>Total Price</th>
                {sortableHeader('status', 'Status')}
                <th>Date Paid</th>
                <th>Remark</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((e) => (
                <tr key={e.id} className={selectedIds.includes(e.id) ? 'checked-row' : ''}>
                  <td>
                    <input type="checkbox" checked={selectedIds.includes(e.id)} onChange={() => toggleSelected(e.id)} />
                  </td>
                  <td className="date-cell">
                    <span className="date-display">{formatDate(e.date)}</span>
                  </td>
                  <td><span className="cell-clip-sm" title={customerNameOf(e) || 'N/A'}>{customerNameOf(e) || 'N/A'}</span></td>
                  <td><span className="cell-clip-sm" title={entryEmployeeName(e) || '—'}>{entryEmployeeName(e) || '—'}</span></td>
                  <td>{getDistributionTypeLabel(e.distributionType)}</td>
                  <td className="text-right">{toNumber(e.quantity)}</td>
                  <td>{formatPrice(toNumber(e.unitPrice), e.priceCurrency)}</td>
                  <td>{formatPrice(toNumber(e.totalPrice), e.priceCurrency)}</td>
                  <td>
                    <span className={`status-badge status-${(e.paymentStatus || '').toLowerCase()}`}>{e.paymentStatus || 'N/A'}</span>
                  </td>
                  <td className="date-cell">
                    {e.paymentStatus === 'Paid' && e.datePaid ? <span className="date-display">{formatDate(e.datePaid)}</span> : '—'}
                  </td>
                  <td><span className="cell-clip-sm" title={e.remark || '—'}>{e.remark || '—'}</span></td>
                  <td>
                    <div className="action-buttons">
                      <button className="btn-small btn-primary" onClick={() => openEditModal(e)} title="Edit Entry">
                        <IconEdit />
                      </button>
                      <button className="btn-small btn-danger" onClick={() => requestDelete(e.id)} title="Delete Entry">
                        <IconTrash />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Add/Edit Modal */}
      {showModal && (
        <div className="modal-overlay">
          <div className="modal" style={{ maxWidth: 560 }}>
            <div className="modal-header">
              <h3 className="modal-title">{editingEntryId ? 'Edit Entry' : 'Add Water Distribution Entry'}</h3>
              <button className="modal-close" onClick={closeModal}><IconX /></button>
            </div>
            <div className="modal-content" style={{ padding: 18, gap: 10 }}>
              <div className="exchange-rate-banner">
                <span className="exchange-rate-banner-label">Exchange Rate</span>
                <span className="exchange-rate-banner-value">1 USD = {exchangeRate.toLocaleString('en-US')} L.L</span>
              </div>
              <div className="missing-item-form-grid" style={{ marginTop: 0 }}>
                <div className="form-group">
                  <label className="form-label">Customer</label>
                  <select value={formCustomerId} onChange={(e) => handleCustomerChange(e.target.value)} className="form-select" disabled={isSaving}>
                    <option value="">Select Customer</option>
                    {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                  {customers.length === 0 && (
                    <p className="form-hint">No customers are tagged for Water Distribution or Pickup Distribution yet. Add it from <strong>Customers</strong>.</p>
                  )}
                </div>

                <div className="form-group">
                  <label className="form-label">Employee</label>
                  <select value={formEmployeeId} onChange={(e) => handleEmployeeChange(e.target.value)} className="form-select" disabled={isSaving}>
                    <option value="">Select Employee</option>
                    {removedFormEmployee && <option value={removedFormEmployee.id}>{removedFormEmployee.label}</option>}
                    {employees.map((e) => <option key={e.id} value={e.id}>{getEmployeeDisplayName(e)}</option>)}
                  </select>
                  {employees.length === 0 && (
                    <p className="form-hint">No employees found. Add one from <strong>Employees</strong>.</p>
                  )}
                </div>

                <div className="form-group">
                  <label className="form-label">Type</label>
                  {availableTypesForForm.length === 1 ? (
                    // Only one type applies to this customer — just show it,
                    // no dropdown to open for a choice that isn't really one.
                    <div className="form-input" style={{ display: 'flex', alignItems: 'center' }}>
                      {availableTypesForForm[0].label}
                    </div>
                  ) : (
                    <select value={formDistributionType} onChange={(e) => handleDistributionTypeChange(e.target.value)} className="form-select" disabled={isSaving}>
                      <option value="">Select Type</option>
                      {availableTypesForForm.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                    </select>
                  )}
                  {formCustomerId && availableTypesForForm.length === 0 && (
                    <p className="form-hint">This customer isn't tagged for Water Distribution or Pickup Distribution — add a tag from <strong>Customers</strong>.</p>
                  )}
                </div>

                <div className="form-group">
                  <label className="form-label">Date</label>
                  <input type="date" value={formDate} onChange={(e) => setFormDate(e.target.value)} className="form-input" disabled={isSaving} />
                </div>

                <div className="form-group">
                  <label className="form-label">Quantity</label>
                  <input type="number" min="1" step="1" value={formQuantity} onChange={(e) => handleQuantityChange(e.target.value)} className="form-input" disabled={isSaving} />
                </div>

                <div className="form-group">
                  <label className="form-label">Unit Price ({formPriceCurrency})</label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={formatNumberInput(formUnitPrice)}
                      onChange={(e) => handleUnitPriceChange(stripCommas(e.target.value))}
                      className="form-input"
                      disabled={isSaving}
                    />
                    {['USD', 'LBP'].map((currency) => (
                      <button
                        key={currency}
                        type="button"
                        className={formPriceCurrency === currency ? 'btn-primary' : 'btn-secondary'}
                        onClick={() => setFormPriceCurrency(currency)}
                        disabled={isSaving}
                        style={{ padding: '4px 10px', fontSize: 12 }}
                      >
                        {currency}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="form-group">
                  <label className="form-label">Total Price ({formPriceCurrency})</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={formatNumberInput(formTotalPrice)}
                    onChange={(e) => handleTotalPriceChange(stripCommas(e.target.value))}
                    className="form-input"
                    disabled={isSaving}
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Payment Status</label>
                  <select value={formPaymentStatus} onChange={(e) => handlePaymentStatusChange(e.target.value)} className="form-select" disabled={isSaving}>
                    <option value="Unpaid">Unpaid</option>
                    <option value="Hold">Hold</option>
                    <option value="Paid">Paid</option>
                    <option value="Free">Free</option>
                  </select>
                </div>

                {formPaymentStatus === 'Paid' && (
                  <div className="form-group">
                    <label className="form-label">Date Paid</label>
                    <input type="date" value={formDatePaid} onChange={(e) => setFormDatePaid(e.target.value)} className="form-input" disabled={isSaving} />
                  </div>
                )}
              </div>

              {(formCustomerId || (totalPriceTouched && formTotalPrice !== '')) && (
                <p className="form-hint" style={{ margin: 0 }}>
                  {(() => {
                    const pricing = pricingForCustomerAndType(selectedFormCustomer, formDistributionType);
                    if (pricing?.price != null) {
                      return `Customer price on file: ${formatPrice(toNumber(pricing.price), pricing.currency)}`;
                    }
                    return formCustomerId && formDistributionType && (
                      <>No pricing set for this customer/type — set it from <strong>Customers</strong>, or enter it manually.</>
                    );
                  })()}
                  {totalPriceTouched && formTotalPrice !== '' && (
                    <span style={{ color: 'var(--brand)' }}>
                      {formCustomerId ? ' · ' : ''}Total Price manually overridden: {formatPrice(toNumber(formTotalPrice), formPriceCurrency)}
                    </span>
                  )}
                </p>
              )}

              <div className="form-group">
                <label className="form-label">Notes / Remark</label>
                <textarea value={formRemark} onChange={(e) => setFormRemark(e.target.value)} className="form-textarea" rows="2" disabled={isSaving} />
              </div>
            </div>
            <div className="modal-footer" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
              {missingFieldMessages.length > 0 && (
                <p style={{ fontSize: 12, color: 'var(--red, #dc3545)', margin: 0 }}>
                  Before saving: {missingFieldMessages.join(' · ')}
                </p>
              )}
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn-primary" onClick={handleSave} disabled={!canSave}>
                  {isSaving ? 'Saving...' : (editingEntryId ? 'Update Entry' : 'Save Entry')}
                </button>
                <button className="btn-secondary" onClick={closeModal} disabled={isSaving}>Close</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {confirmDialog}
    </div>
  );
};

export default WaterDistribution;
