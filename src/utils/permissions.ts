import { User } from '../types';

function normalizeArabicDepartment(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ');
}

/**
 * Checks whether a department name corresponds to the Operations / OR department.
 */
export function isOperationsDepartment(department?: string | null): boolean {
  const normalized = normalizeArabicDepartment(department || '');
  if (!normalized) return false;

  if (
    normalized.includes('عمليات') ||
    normalized.includes('operation') ||
    normalized.includes('operating') ||
    normalized.includes('theatre') ||
    normalized.includes('theater')
  ) {
    return true;
  }

  return /\bor\b/i.test(normalized);
}

/**
 * Surgical sets & instruments module is accessible to:
 * - Admin & Maintenance Technician
 * - Department Supervisor ONLY when assigned to the Operations department
 */
export function canAccessSurgicalSets(user?: User | null): boolean {
  if (!user) return false;
  if (user.role === 'admin' || user.role === 'technician') return true;
  if (user.role === 'supervisor') {
    return isOperationsDepartment(user.assignedDepartment);
  }
  return false;
}
