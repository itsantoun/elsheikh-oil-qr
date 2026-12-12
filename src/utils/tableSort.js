import React, { useState } from 'react';
import { IconArrowUpDown } from './icons';

// Click-to-sort table headers, shared by every table in the app.
//
//   const { sorted, th } = useTableSort(rows, {
//     date: (r) => r.date,          // value used to sort that column
//     customer: (r) => r.customerName,
//   });
//   <thead><tr>{th('date', 'Date')}{th('customer', 'Customer')}</tr></thead>
//   <tbody>{sorted.map(...)}</tbody>
//
// Clicking a header cycles ascending → descending → the table's own order;
// clicking another header starts that one ascending. The sort is stable, so
// rows with equal values keep the table's own order, and rows with no value
// always go last.

const isBlank = (v) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '')
  || (typeof v === 'number' && Number.isNaN(v));

// Numbers sort as numbers, dates (Date objects or date-looking strings) by
// time, everything else as text, with digits compared numerically ("2" < "10").
const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
// Plain numbers, and amounts with a currency mark: "1,250", "$12.50", "150,000 LBP".
const NUMBER_RE = /^(?:[$€£]|USD|LBP|L\.L\.?)?\s*(-?[\d,]*\.?\d+)\s*(?:[$€£%]|USD|LBP|L\.L\.?)?$/i;
const normalize = (v) => {
  if (v instanceof Date) return { kind: 'n', v: v.getTime() };
  if (typeof v === 'number') return { kind: 'n', v };
  if (typeof v === 'boolean') return { kind: 'n', v: v ? 1 : 0 };
  const s = String(v).trim();
  if (DATE_RE.test(s)) {
    const t = new Date(s).getTime();
    if (!Number.isNaN(t)) return { kind: 'n', v: t };
  }
  const m = s.match(NUMBER_RE);
  if (m) return { kind: 'n', v: parseFloat(m[1].replace(/,/g, '')) };
  return { kind: 's', v: s };
};

export const compareValues = (a, b) => {
  const na = normalize(a);
  const nb = normalize(b);
  if (na.kind === 'n' && nb.kind === 'n') return na.v - nb.v;
  return String(na.v).localeCompare(String(nb.v), undefined, { sensitivity: 'base', numeric: true });
};

export const sortRows = (rows, accessor, order) => {
  if (!accessor || !order || !Array.isArray(rows)) return rows;
  const dir = order === 'asc' ? 1 : -1;
  return rows
    .map((row, i) => ({ row, i, v: accessor(row) }))
    .sort((a, b) => {
      const ba = isBlank(a.v);
      const bb = isBlank(b.v);
      if (ba || bb) return ba === bb ? a.i - b.i : (ba ? 1 : -1);
      return dir * compareValues(a.v, b.v) || a.i - b.i;
    })
    .map((x) => x.row);
};

export const SortableTh = ({ label, order, onClick, className = '', title, ...rest }) => (
  <th
    {...rest}
    className={`sortable-header ${className}`.trim()}
    onClick={onClick}
    title={title || (order === 'asc' ? 'Sorted ascending: click for descending'
      : order === 'desc' ? 'Sorted descending: click to clear'
        : 'Click to sort')}
  >
    <div className={`header-content${className.includes('text-right') ? ' header-content-right' : ''}`}>
      {label}
      <span className="sort-icon">{order === 'asc' ? '↑' : order === 'desc' ? '↓' : <IconArrowUpDown />}</span>
    </div>
  </th>
);

export const useSortState = () => {
  const [sort, setSort] = useState({ field: '', order: '' });
  const cycle = (field) => setSort((prev) => {
    if (prev.field !== field) return { field, order: 'asc' };
    return prev.order === 'asc' ? { field, order: 'desc' } : { field: '', order: '' };
  });
  const th = (field, label, props = {}) => (
    <SortableTh
      key={field}
      label={label}
      order={sort.field === field ? sort.order : ''}
      onClick={() => cycle(field)}
      {...props}
    />
  );
  return { sort, cycle, th };
};

// A column with no accessor sorts by the row's property of the same name.
const accessorFor = (accessors, field) => (accessors && accessors[field]) || ((row) => row?.[field]);

export const useTableSort = (rows, accessors = {}) => {
  const { sort, th } = useSortState();
  const sorted = sort.field ? sortRows(rows, accessorFor(accessors, sort.field), sort.order) : rows;
  return { sorted, th, sort };
};

// For tables drawn inside helper functions, where a hook can't be called:
// keep `useSortState()` at the top of the component and sort with this.
export const applySort = (rows, sort, accessors = {}) => (
  sort.field ? sortRows(rows, accessorFor(accessors, sort.field), sort.order) : rows
);
