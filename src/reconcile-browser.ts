import { widthOf, type Frame, type Rect, type TableColumn, type TableProps, type TableRow } from 'tui';
import { keepEnd, type Fact } from './interactive-host.ts';
import { groupColumns, paymentColumns, type RecordColumn, type ReconcileGroup, type ReconcilePayment } from './reconcile-report.ts';
import { StraddleTable } from './tui-shell.ts';

// ---------- A table sized by its records ----------

const GAP = 2;

interface FittedTable {
  readonly room: number;
  readonly columns: readonly TableColumn[];
  readonly rows: readonly TableRow[];
  // The columns that left or were shortened, by their place in the record.
  readonly cut: readonly number[];
}

interface RecordTable<T> {
  readonly records: readonly T[];
  // The header and every record.
  readonly rows: number;
  // What the table, as it was last drawn, leaves out of a record.
  readonly cutFacts: (index: number) => readonly Fact[];
  readonly draw: (frame: Frame, rect: Rect, props: Pick<TableProps, 'id' | 'label' | 'highlighted' | 'onHighlight' | 'onValueChange'>) => void;
  // One record under the header, in the columns it has in the whole table. It takes no keys.
  readonly drawOne: (frame: Frame, rect: Rect, id: string, index: number) => void;
}

// Every column is as wide as its longest value. Measured once, because a store can hold every payment the account ever made.
function recordTable<T>(records: readonly T[], columns: readonly RecordColumn<T>[]): RecordTable<T> {
  const cells = records.map(record => columns.map(({ cell }) => cell(record)));
  const measured = columns.map((column, at) => ({
    ...column, at, width: cells.reduce((width, row) => Math.max(width, widthOf(row[at]!)), widthOf(column.label)),
  }));
  let fitted: FittedTable | undefined;

  function fit(room: number): FittedTable {
    let kept = measured;
    const spare = () => room - kept.reduce((sum, { width }) => sum + width + GAP, -GAP);
    for (const leaving of measured.filter(({ leaves }) => leaves).sort((a, b) => a.leaves! - b.leaves!)) {
      if (spare() < 0) kept = kept.filter(column => column !== leaving);
    }
    // IDs made around the same time differ only at the end, so that is the part a narrow screen keeps.
    const id = Math.max(1, kept[0]!.width + Math.min(0, spare()));
    return {
      room,
      columns: kept.map(({ label, short = label, align, width }, i) => {
        // tui leaves one cell between columns. The second one goes on the side where the text ends.
        const gap = align === 'right' || (kept[i + 1] && kept[i + 1]!.align !== 'right') ? GAP - 1 : 0;
        return { label: i || id >= widthOf(label) ? label : short, align, width: (i ? width : id) + gap };
      }),
      cut: measured.filter((column, at) => at ? !kept.includes(column) : id < column.width).map(({ at }) => at),
      rows: cells.map((row, value) => ({ value: String(value), cells: kept.map(({ at }, i) => i ? row[at]! : keepEnd(row[at]!, id)) })),
    };
  }

  const fittedTo = (room: number) => {
    if (fitted?.room !== room) fitted = fit(room);
    return fitted;
  };

  return {
    records, rows: records.length + 1,
    cutFacts: index => (fitted?.cut ?? []).map(at => ({ label: columns[at]!.factLabel ?? columns[at]!.label, text: cells[index]![at]! })),
    draw(frame, rect, props) {
      const { columns: shown, rows } = fittedTo(rect.columns);
      StraddleTable(frame, rect, { value: '', ...props, columns: shown, rows });
    },
    drawOne(frame, rect, id, index) {
      const { columns: shown, rows } = fittedTo(rect.columns);
      StraddleTable(frame, { ...rect, rows: 2 }, { id, value: '', focusable: false, columns: shown, rows: rows.slice(index, index + 1) });
    },
  };
}

// ---------- Funding events, and the payments of the one that is open ----------

const GROUPS = 'reconcile-groups';
const PAYMENTS = 'reconcile-payments';

interface OpenGroup {
  readonly payments: RecordTable<ReconcilePayment>;
  index: number;
}

export interface RecordBrowser {
  // What takes the keys. Nothing does in a group without payments.
  readonly focusTarget: () => string | undefined;
  // The fewest rows that still show a record, and the rows that show all of them.
  readonly rows: () => { readonly least: number; readonly all: number };
  readonly position: () => { readonly index: number; readonly count: number };
  readonly canOpen: () => boolean;
  readonly canClose: () => boolean;
  readonly close: () => void;
  readonly payment: () => ReconcilePayment | undefined;
  readonly cutFacts: () => readonly Fact[];
  readonly draw: (frame: Frame, rect: Rect) => void;
}

// One group asked for by itself opens on its payments. `onMove` runs when another table takes the place of the one that had the focus.
export function createRecordBrowser(groups: readonly ReconcileGroup[], definitive: boolean, single: boolean, onMove: () => void): RecordBrowser {
  const list = recordTable(groups, groupColumns(definitive));
  const openGroup = ({ payments }: ReconcileGroup): OpenGroup => ({ payments: recordTable(payments, paymentColumns(payments)), index: 0 });
  let index = 0;
  let open = single ? openGroup(groups[0]!) : undefined;

  // The group's own row stays above its payments, so both totals stay in sight.
  function drawOpen(frame: Frame, rect: Rect, { payments, index: at }: OpenGroup) {
    list.drawOne(frame, rect, `${GROUPS}-open`, index);
    if (!payments.records.length) return;
    const top = rect.rows >= payments.rows + 3 || rect.rows >= 10 ? 3 : 2;
    payments.draw(frame, { ...rect, y: rect.y + top, rows: Math.min(payments.rows, rect.rows - top) }, {
      id: PAYMENTS, label: 'Payments', highlighted: String(at), onHighlight: value => { open!.index = Number(value); },
    });
  }

  return {
    focusTarget() {
      if (!open) return `${GROUPS}/content`;
      return open.payments.records.length ? `${PAYMENTS}/content` : undefined;
    },
    rows() {
      if (!open) return { least: 2, all: list.rows };
      return open.payments.records.length ? { least: 4, all: open.payments.rows + 3 } : { least: 2, all: 2 };
    },
    position: () => open ? { index: open.index, count: open.payments.records.length } : { index, count: groups.length },
    canOpen: () => !open,
    canClose: () => open !== undefined && !single,
    close() {
      open = undefined;
      onMove();
    },
    payment: () => open?.payments.records[open.index],
    cutFacts() {
      const group = list.cutFacts(index);
      return open?.payments.records.length ? [...group, ...open.payments.cutFacts(open.index)] : group;
    },
    draw(frame, rect) {
      if (open) {
        drawOpen(frame, rect, open);
        return;
      }
      list.draw(frame, rect, {
        id: GROUPS, label: 'Funding events', highlighted: String(index), onHighlight: value => { index = Number(value); },
        // A click only selects, as it does on the playbooks.
        onValueChange(value, { key }) {
          index = Number(value);
          if (!key || key.mouse) return;
          open = openGroup(groups[index]!);
          onMove();
        },
      });
    },
  };
}
