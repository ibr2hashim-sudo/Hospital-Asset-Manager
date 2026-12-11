import { Asset, AssetAccessory } from '../types';

export function createAccessoryRowId(): string {
  return `acc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export function normalizeInstalledDate(raw?: string): string {
  const value = (raw || '').trim();
  if (!value) return '';

  // Convert Eastern Arabic digits if any
  const ascii = value.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));

  // YYYY-MM-DD or YYYY/MM/DD or ISO timestamp starting with YYYY-MM-DD
  const isoMatch = ascii.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (isoMatch) {
    const year = parseInt(isoMatch[1], 10);
    const month = parseInt(isoMatch[2], 10);
    const day = parseInt(isoMatch[3], 10);
    if (isValidCalendarDate(year, month, day)) {
      return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return '';
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = ascii.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    const month = parseInt(dmyMatch[2], 10);
    const year = parseInt(dmyMatch[3], 10);
    if (isValidCalendarDate(year, month, day)) {
      return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  return '';
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1950 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(year, month - 1, day);
  return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day;
}

export function formatAccessoryServiceAge(
  installedDate?: string,
  referenceDate: Date = new Date()
): string | null {
  const cleanDate = normalizeInstalledDate(installedDate);
  if (!cleanDate) return null;

  const [y, m, d] = cleanDate.split('-').map((n) => parseInt(n, 10));
  const start = new Date(y, m - 1, d);
  const today = new Date(
    referenceDate.getFullYear(),
    referenceDate.getMonth(),
    referenceDate.getDate()
  );

  const diffMs = today.getTime() - start.getTime();
  const diffDays = Math.round(diffMs / 86400000);

  if (diffDays < 0) return 'لم يبدأ بعد';
  if (diffDays === 0) return 'اليوم';

  // Exact calendar months difference
  let totalMonths =
    (today.getFullYear() - start.getFullYear()) * 12 +
    (today.getMonth() - start.getMonth());
  if (today.getDate() < start.getDate()) {
    totalMonths -= 1;
  }

  if (totalMonths < 1) {
    if (diffDays === 1) return 'منذ يوم';
    if (diffDays === 2) return 'منذ يومين';
    if (diffDays <= 10) return `منذ ${diffDays} أيام`;
    return `منذ ${diffDays} يوم`;
  }

  if (totalMonths === 1) return 'منذ شهر';
  if (totalMonths === 2) return 'منذ شهرين';
  if (totalMonths <= 10) return `منذ ${totalMonths} أشهر`;
  return `منذ ${totalMonths} شهر`;
}

export function formatAccessoryInstallAgeLabel(
  installedDate?: string,
  referenceDate: Date = new Date()
): string | null {
  const cleanDate = normalizeInstalledDate(installedDate);
  if (!cleanDate) return null;
  const age = formatAccessoryServiceAge(cleanDate, referenceDate);
  return age ? `${cleanDate} / ${age}` : cleanDate;
}

export function sanitizeAccessoryItem(acc: AssetAccessory): AssetAccessory {
  const cleanName = (acc.name || '').trim();
  const parsedQty = Number(acc.quantity);
  const quantity = Number.isFinite(parsedQty) && parsedQty >= 1 ? Math.floor(parsedQty) : 1;
  const serialNumber = (acc.serialNumber || '').trim();
  const installedDate = normalizeInstalledDate(acc.installedDate);
  const notes = (acc.notes || '').trim();

  const result: AssetAccessory = {
    name: cleanName,
    quantity,
  };

  if (acc.id) result.id = acc.id;
  if (serialNumber) result.serialNumber = serialNumber;
  if (installedDate) result.installedDate = installedDate;
  if (notes) result.notes = notes;

  return result;
}

export function normalizeAssetAccessories(
  asset?: Pick<Asset, 'accessories' | 'accessoryDetails'> | null
): AssetAccessory[] {
  if (!asset) return [];

  if (Array.isArray(asset.accessoryDetails) && asset.accessoryDetails.length > 0) {
    return asset.accessoryDetails
      .map((item) => sanitizeAccessoryItem(item))
      .filter((item) => item.name.length > 0);
  }

  if (Array.isArray(asset.accessories) && asset.accessories.length > 0) {
    return asset.accessories
      .map((name) => String(name || '').trim())
      .filter(Boolean)
      .map((name) => ({
        name,
        quantity: 1,
      }));
  }

  return [];
}

export function extractAccessoryNames(details: AssetAccessory[]): string[] {
  return details
    .map((item) => (item.name || '').trim())
    .filter(Boolean);
}

export function formatAccessoryLabel(acc: AssetAccessory): string {
  const name = (acc.name || '').trim();
  if (!name) return '';

  const parts: string[] = [];
  const qty = Number(acc.quantity);
  if (Number.isFinite(qty) && qty > 1) {
    parts.push(`كمية: ${Math.floor(qty)}`);
  }
  if (acc.serialNumber && acc.serialNumber.trim()) {
    parts.push(`S.N: ${acc.serialNumber.trim()}`);
  }
  const cleanInstalledDate = normalizeInstalledDate(acc.installedDate);
  if (cleanInstalledDate) {
    parts.push(`تاريخ التركيب: ${cleanInstalledDate}`);
  }
  if (acc.notes && acc.notes.trim()) {
    parts.push(`ملاحظة: ${acc.notes.trim()}`);
  }

  return parts.length > 0 ? `${name} (${parts.join(' | ')})` : name;
}

export function formatAccessoriesForExcel(
  asset?: Pick<Asset, 'accessories' | 'accessoryDetails'> | null
): string {
  const normalized = normalizeAssetAccessories(asset);
  return normalized.map(formatAccessoryLabel).filter(Boolean).join(' + ');
}

function splitOutsideParentheses(input: string): string[] {
  const segments: string[] = [];
  let current = '';
  let depth = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '(') {
      depth++;
      current += ch;
    } else if (ch === ')') {
      if (depth > 0) depth--;
      current += ch;
    } else if (depth === 0 && (ch === '+' || ch === ',' || ch === '/' || ch === '؛' || ch === ';')) {
      const trimmed = current.trim();
      if (trimmed) segments.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }

  const last = current.trim();
  if (last) segments.push(last);
  return segments;
}

export function parseAccessoriesCell(raw: string): {
  accessories: string[];
  accessoryDetails: AssetAccessory[];
} {
  const trimmedRaw = (raw || '').trim();
  if (!trimmedRaw) {
    return { accessories: [], accessoryDetails: [] };
  }

  const rawSegments = splitOutsideParentheses(trimmedRaw);
  const details: AssetAccessory[] = [];

  for (const segment of rawSegments) {
    let working = segment.trim();
    if (!working) continue;

    let quantity = 1;
    let serialNumber = '';
    let installedDate = '';
    let notes = '';

    // Check trailing parentheses details: Name (كمية: 2 | S.N: 123 | تاريخ التركيب: 2026-07-11 | ملاحظة: ...)
    const parenMatch = working.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
    if (parenMatch && parenMatch[1].trim()) {
      working = parenMatch[1].trim();
      const inner = parenMatch[2].trim();
      const innerParts = inner.includes('|')
        ? inner.split('|')
        : inner.split(/[؛;]/);

      for (const part of innerParts) {
        const cleanPart = part.trim();
        if (!cleanPart) continue;

        const qtyMatch = cleanPart.match(/^(?:كمية|الكمية|عدد|qty|quantity)\s*[:=]\s*(\d+)\s*$/i);
        if (qtyMatch) {
          quantity = Math.max(1, parseInt(qtyMatch[1], 10) || 1);
          continue;
        }

        const snMatch = cleanPart.match(/^(?:s\.?n\.?|serial(?:\s*number)?|الرقم\s*التسلسلي|سيريال)\s*[:=]\s*(.+)$/i);
        if (snMatch) {
          serialNumber = snMatch[1].trim();
          continue;
        }

        const dateMatch = cleanPart.match(
          /^(?:تاريخ\s*التركيب|تاريخ\s*الاستلام|دخول\s*الخدمة|التركيب|installed(?:\s*date)?|install(?:\s*date)?|date)\s*[:=]\s*(.+)$/i
        );
        if (dateMatch) {
          const normalizedDate = normalizeInstalledDate(dateMatch[1]);
          if (normalizedDate) {
            installedDate = normalizedDate;
            continue;
          }
        }

        const noteMatch = cleanPart.match(/^(?:ملاحظة|ملاحظات|note|notes)\s*[:=]\s*(.+)$/i);
        if (noteMatch) {
          notes = notes ? `${notes} - ${noteMatch[1].trim()}` : noteMatch[1].trim();
          continue;
        }

        // Fallback unlabeled content inside parentheses -> preserve in notes
        notes = notes ? `${notes} - ${cleanPart}` : cleanPart;
      }
    }

    // Optional quantity prefix like "2x ECG Cable" or "2 × ECG Cable" when qty is still default
    const prefixQtyMatch = working.match(/^(\d+)\s*[x×]\s+(.+)$/i);
    if (prefixQtyMatch) {
      if (quantity === 1) {
        quantity = Math.max(1, parseInt(prefixQtyMatch[1], 10) || 1);
      }
      working = prefixQtyMatch[2].trim();
    }

    const sanitized = sanitizeAccessoryItem({
      name: working,
      quantity,
      serialNumber,
      installedDate,
      notes,
    });

    if (sanitized.name) {
      details.push(sanitized);
    }
  }

  return {
    accessories: extractAccessoryNames(details),
    accessoryDetails: details,
  };
}
