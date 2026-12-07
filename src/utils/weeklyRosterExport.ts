import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import type {
  WeeklyRosterEmployeeRow,
  WeeklyRosterWeekSlice,
} from '../types/weeklyRoster';
import { getRosterBadgeDisplay } from './weeklyRosterEngine';
import { exportStyledSheetToXlsx, type Cell, type Row, type SheetData } from './excelWorkbook';

const HOSPITAL_FONT = 'Times New Roman';
const BORDER_THIN = {
  borderColor: '#1E293B',
  borderStyle: 'thin' as const,
};

function sanitizeCsvCell(raw: unknown): string {
  let str = String(raw ?? '').replace(/\r?\n/g, ' ');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function makeSparseRow(totalCols: number, placements: Array<{ col: number; cell: Cell }>): Row {
  const row: Row = Array.from({ length: totalCols }, () => null);
  for (const item of placements) {
    if (item.col >= 0 && item.col < totalCols) {
      row[item.col] = item.cell;
    }
  }
  return row;
}

export async function exportWeeklyRosterToXlsx(params: {
  sheetName: string;
  week: WeeklyRosterWeekSlice;
  employees: WeeklyRosterEmployeeRow[];
  departmentFilterLabel?: string;
}): Promise<void> {
  const { sheetName, week, employees, departmentFilterLabel } = params;
  // Columns: STT(0), Khoa/phong(1), Ho va Ten(2), Chuyen nganh(3), T2..CN(4..10), Ghi chu(11)
  const TOTAL_COLS = 12;

  const today = new Date();
  const dateLine = `Bắc Giang, ngày ${String(today.getDate()).padStart(2, '0')} tháng ${String(
    today.getMonth() + 1
  ).padStart(2, '0')} năm ${today.getFullYear()}`;

  const weekTitle = `LỊCH ĐĂNG KÝ LÀM VIỆC ${week.label.toUpperCase()} (${week.rangeLabel})`;
  const deptSubtitle =
    departmentFilterLabel && departmentFilterLabel !== 'ALL'
      ? `Khoa/Phòng: ${departmentFilterLabel} · Dữ liệu: ${sheetName}`
      : `Tổng hợp toàn viện · Dữ liệu: ${sheetName}`;

  const sheetData: SheetData = [
    // Row 0: Hospital header left & National motto right
    makeSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: 'BỆNH VIỆN SÔNG THƯƠNG BẮC GIANG',
          type: String,
          columnSpan: 5,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10.5,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 18,
        },
      },
      {
        col: 6,
        cell: {
          value: 'CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM',
          type: String,
          columnSpan: 6,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10.5,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
        },
      },
    ]),
    // Row 1: Nursing Dept left & National sub-motto right
    makeSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: 'PHÒNG ĐIỀU DƯỠNG - KIỂM SOÁT NHIỄM KHUẨN',
          type: String,
          columnSpan: 5,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 18,
        },
      },
      {
        col: 6,
        cell: {
          value: 'Độc lập - Tự do - Hạnh phúc',
          type: String,
          columnSpan: 6,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
        },
      },
    ]),
    // Row 2: Blank spacer
    makeSparseRow(TOTAL_COLS, []),
    // Row 3: Document Title
    makeSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: weekTitle,
          type: String,
          columnSpan: TOTAL_COLS,
          fontFamily: HOSPITAL_FONT,
          fontSize: 13,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 22,
        },
      },
    ]),
    // Row 4: Subtitle
    makeSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: deptSubtitle,
          type: String,
          columnSpan: TOTAL_COLS,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10,
          fontStyle: 'italic',
          align: 'center',
          alignVertical: 'center',
          height: 18,
        },
      },
    ]),
    // Row 5: Table Header
    [
      {
        value: 'STT',
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        fontWeight: 'bold',
        align: 'center',
        alignVertical: 'center',
        backgroundColor: '#D9E1F2',
        height: 28,
        ...BORDER_THIN,
      },
      {
        value: 'Khoa/ phòng',
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        fontWeight: 'bold',
        align: 'center',
        alignVertical: 'center',
        backgroundColor: '#D9E1F2',
        ...BORDER_THIN,
      },
      {
        value: 'Họ và Tên',
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        fontWeight: 'bold',
        align: 'center',
        alignVertical: 'center',
        backgroundColor: '#D9E1F2',
        ...BORDER_THIN,
      },
      {
        value: 'Chuyên ngành',
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        fontWeight: 'bold',
        align: 'center',
        alignVertical: 'center',
        backgroundColor: '#D9E1F2',
        ...BORDER_THIN,
      },
      ...week.slots.map((slot) => ({
        value: slot.dayInfo
          ? `${slot.weekdayLabel}\n(${slot.dayInfo.dateShort})`
          : `${slot.weekdayLabel}\n(Ngoài tháng)`,
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 9.5,
        fontWeight: 'bold' as const,
        align: 'center' as const,
        alignVertical: 'center' as const,
        wrap: true,
        backgroundColor: slot.weekdayIndex >= 6 ? '#FCE4D6' : '#D9E1F2',
        ...BORDER_THIN,
      })),
      {
        value: 'Ghi chú',
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        fontWeight: 'bold',
        align: 'center',
        alignVertical: 'center',
        backgroundColor: '#D9E1F2',
        ...BORDER_THIN,
      },
    ],
  ];

  // Employee rows
  employees.forEach((emp, idx) => {
    const row: Row = [
      {
        value: idx + 1,
        type: Number,
        format: '0',
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        align: 'center',
        alignVertical: 'center',
        height: 20,
        ...BORDER_THIN,
      },
      {
        value: emp.department,
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        align: 'left',
        alignVertical: 'center',
        wrap: true,
        ...BORDER_THIN,
      },
      {
        value: emp.fullName,
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        fontWeight: 'bold',
        align: 'left',
        alignVertical: 'center',
        ...BORDER_THIN,
      },
      {
        value: emp.specialty || '',
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        align: 'center',
        alignVertical: 'center',
        ...BORDER_THIN,
      },
      ...week.slots.map((slot) => {
        if (!slot.dayInfo) {
          return {
            value: '',
            type: String,
            fontFamily: HOSPITAL_FONT,
            fontSize: 10,
            align: 'center' as const,
            alignVertical: 'center' as const,
            backgroundColor: '#F8FAFC',
            ...BORDER_THIN,
          };
        }
        const rawCode = emp.days[slot.dayInfo.day] || '';
        const badge = getRosterBadgeDisplay(rawCode);
        return {
          value: badge.code || '',
          type: String,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10,
          fontWeight: badge.code ? ('bold' as const) : undefined,
          align: 'center' as const,
          alignVertical: 'center' as const,
          backgroundColor: badge.printFillHex || '#FFFFFF',
          ...BORDER_THIN,
        };
      }),
      {
        value: emp.note || '',
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 9.5,
        align: 'left',
        alignVertical: 'center',
        wrap: true,
        ...BORDER_THIN,
      },
    ];
    sheetData.push(row);
  });

  // Footer summary + signature blocks
  sheetData.push(makeSparseRow(TOTAL_COLS, []));
  sheetData.push(
    makeSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: `Tổng số nhân sự hiển thị: ${employees.length} người`,
          type: String,
          columnSpan: 6,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10,
          fontWeight: 'bold',
          align: 'left',
          alignVertical: 'center',
        },
      },
      {
        col: 6,
        cell: {
          value: dateLine,
          type: String,
          columnSpan: 6,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10,
          fontStyle: 'italic',
          align: 'center',
          alignVertical: 'center',
        },
      },
    ])
  );
  sheetData.push(
    makeSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: 'TRƯỞNG KHOA / PHỤ TRÁCH BỘ PHẬN',
          type: String,
          columnSpan: 5,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10.5,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 20,
        },
      },
      {
        col: 6,
        cell: {
          value: 'PHÒNG ĐIỀU DƯỠNG - KSNK',
          type: String,
          columnSpan: 6,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10.5,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
        },
      },
    ])
  );
  sheetData.push(
    makeSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: '(Ký, ghi rõ họ tên)',
          type: String,
          columnSpan: 5,
          fontFamily: HOSPITAL_FONT,
          fontSize: 9.5,
          fontStyle: 'italic',
          align: 'center',
        },
      },
      {
        col: 6,
        cell: {
          value: '(Ký, xác nhận)',
          type: String,
          columnSpan: 6,
          fontFamily: HOSPITAL_FONT,
          fontSize: 9.5,
          fontStyle: 'italic',
          align: 'center',
        },
      },
    ])
  );

  const safeRange = week.rangeLabel.replace(/[^0-9A-Za-z_-]+/g, '_');
  await exportStyledSheetToXlsx({
    sheetData,
    fileName: `Lich_Lam_Viec_Tuan_${week.weekNumber}_${safeRange}.xlsx`,
    sheetName: `Tuan ${week.weekNumber}`,
    columns: [
      { width: 6 },
      { width: 18 },
      { width: 25 },
      { width: 12 },
      { width: 11 },
      { width: 11 },
      { width: 11 },
      { width: 11 },
      { width: 11 },
      { width: 11 },
      { width: 11 },
      { width: 26 },
    ],
    orientation: 'landscape',
    stickyRowsCount: 6,
    stickyColumnsCount: 3,
    fontFamily: HOSPITAL_FONT,
    fontSize: 10,
  });
}

export function exportWeeklyRosterToCsv(params: {
  week: WeeklyRosterWeekSlice;
  employees: WeeklyRosterEmployeeRow[];
}): void {
  const { week, employees } = params;
  const headers = [
    'STT',
    'Khoa/ phòng',
    'Họ và Tên',
    'Chuyên ngành',
    ...week.slots.map((slot) =>
      slot.dayInfo ? `${slot.weekdayLabel} (${slot.dayInfo.dateShort})` : slot.weekdayLabel
    ),
    'Ghi chú',
  ];

  const lines: string[] = [headers.map(sanitizeCsvCell).join(',')];
  employees.forEach((emp, idx) => {
    const row = [
      idx + 1,
      emp.department,
      emp.fullName,
      emp.specialty || '',
      ...week.slots.map((slot) => (slot.dayInfo ? emp.days[slot.dayInfo.day] || '' : '')),
      emp.note || '',
    ];
    lines.push(row.map(sanitizeCsvCell).join(','));
  });

  const csvContent = `\uFEFF${lines.join('\r\n')}`;
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const safeRange = week.rangeLabel.replace(/[^0-9A-Za-z_-]+/g, '_');
  triggerBlobDownload(blob, `Lich_Lam_Viec_Tuan_${week.weekNumber}_${safeRange}.csv`);
}

function toPdfAsciiSafe(text: string): string {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

export function exportWeeklyRosterToPdf(params: {
  sheetName: string;
  week: WeeklyRosterWeekSlice;
  employees: WeeklyRosterEmployeeRow[];
  departmentFilterLabel?: string;
}): void {
  const { sheetName, week, employees, departmentFilterLabel } = params;
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });

  doc.setFontSize(10);
  doc.text('BENH VIEN SONG THUONG BAC GIANG', 14, 12);
  doc.text('PHONG DIEU DUONG - KIEM SOAT NHIEM KHUAN', 14, 17);
  doc.text('CONG HOA XA HOI CHU NGHIA VIET NAM', 283, 12, { align: 'right' });
  doc.text('Doc lap - Tu do - Hanh phuc', 268, 17, { align: 'right' });

  doc.setFontSize(13);
  doc.text(
    toPdfAsciiSafe(`LICH DANG KY LAM VIEC ${week.label.toUpperCase()} (${week.rangeLabel})`),
    148.5,
    25,
    { align: 'center' }
  );

  doc.setFontSize(9.5);
  const sub =
    departmentFilterLabel && departmentFilterLabel !== 'ALL'
      ? `Khoa/Phong: ${departmentFilterLabel} | Bang du lieu: ${sheetName} | Tong nhan su: ${employees.length}`
      : `Toan vien | Bang du lieu: ${sheetName} | Tong nhan su: ${employees.length}`;
  doc.text(toPdfAsciiSafe(sub), 148.5, 31, { align: 'center' });

  const head = [
    [
      'STT',
      'Khoa/ phong',
      'Ho va Ten',
      'Chuyen nganh',
      ...week.slots.map((slot) =>
        slot.dayInfo
          ? `${toPdfAsciiSafe(slot.weekdayShort)} (${slot.dayInfo.dateShort})`
          : toPdfAsciiSafe(slot.weekdayShort)
      ),
      'Ghi chu',
    ],
  ];

  const body = employees.map((emp, idx) => [
    String(idx + 1),
    toPdfAsciiSafe(emp.department),
    toPdfAsciiSafe(emp.fullName),
    toPdfAsciiSafe(emp.specialty || ''),
    ...week.slots.map((slot) =>
      slot.dayInfo ? toPdfAsciiSafe(emp.days[slot.dayInfo.day] || '') : ''
    ),
    toPdfAsciiSafe(emp.note || ''),
  ]);

  autoTable(doc, {
    head,
    body,
    startY: 35,
    styles: { fontSize: 7.5, cellPadding: 1.6, halign: 'center', valign: 'middle' },
    columnStyles: {
      1: { halign: 'left', cellWidth: 26 },
      2: { halign: 'left', cellWidth: 38 },
      11: { halign: 'left', cellWidth: 34 },
    },
    headStyles: { fillColor: [25, 118, 210] },
  });

  const finalY = (doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable?.finalY || 175;
  const sigY = Math.min(182, finalY + 12);
  doc.setFontSize(9.5);
  doc.text('TRUONG KHOA / PHU TRACH', 60, sigY, { align: 'center' });
  doc.text('PHONG DIEU DUONG - KSNK', 230, sigY, { align: 'center' });
  doc.setFontSize(8.5);
  doc.text('(Ky, ghi ro ho ten)', 60, sigY + 5, { align: 'center' });
  doc.text('(Ky, xac nhan)', 230, sigY + 5, { align: 'center' });

  const safeRange = week.rangeLabel.replace(/[^0-9A-Za-z_-]+/g, '_');
  doc.save(`Lich_Lam_Viec_Tuan_${week.weekNumber}_${safeRange}.pdf`);
}
