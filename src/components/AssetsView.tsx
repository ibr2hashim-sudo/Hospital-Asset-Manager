import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Package,
  Plus,
  Search,
  Filter,
  FileSpreadsheet,
  Upload,
  Download,
  Image as ImageIcon,
  Edit2,
  Trash2,
  Eye,
  ChevronLeft,
  Building2,
  FolderTree,
  AlertTriangle,
  CheckCircle2,
  X,
  Camera,
  Layers,
  Sparkles,
  Info,
  Wrench,
  RefreshCw,
  FolderArchive,
  LayoutGrid,
  List,
  Loader2,
  Maximize2,
  Calendar,
  Clock,
  ArrowUpDown,
} from 'lucide-react';
import {
  Asset,
  AssetAccessory,
  DeviceStatus,
  ImageImportReport,
  PeriodicMaintenanceRecord,
  User,
} from '../types';
import { StorageService, getImageFromDB, getAllImageMetadataFromDB } from '../services/storage';
import { ExcelUtils } from '../utils/excelImportExport';
import {
  createAccessoryRowId,
  extractAccessoryNames,
  formatAccessoryInstallAgeLabel,
  formatAccessoryServiceAge,
  normalizeAssetAccessories,
  sanitizeAccessoryItem,
} from '../utils/accessories';
import {
  AssetImage,
  getFromMemoryImageCache,
  setMemoryImageCache,
  normalizeImageUrl,
} from './AssetImage';
import { BarcodeCameraScanner } from './BarcodeCameraScanner';
import { SyncStatusBadge } from './SyncStatusBadge';
import { FirestoreSyncService } from '../services/firestoreSync';
import { formatSyncTimestamp } from '../utils/syncUtils';
import { compressImageForCloud } from '../utils/cloudImageCompressor';
import { AddPeriodicRecordModal } from './PeriodicMaintenanceView';

interface AssetsViewProps {
  currentUser: User | null;
  assets: Asset[];
  periodicRecords?: PeriodicMaintenanceRecord[];
  onRefresh: () => void;
  onOpenNewTicketForAsset: (asset: Asset) => void;
  openAddModalTrigger?: boolean;
  onResetAddTrigger?: () => void;
}

const DEFAULT_ACCESSORIES_PRESETS = [
  'ECG Cable',
  'SPO2 Sensor',
  'BP Cuff',
  'Bottle',
  '2 Bottle',
  'Power Cable',
  'NIBP Hose',
  'Ground Cable',
  'Sensor Probe',
];

function normalizeArabicForSort(str: string): string {
  return (str || '')
    .trim()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
}

function compareArabicKeepAl(a: string, b: string): number {
  return normalizeArabicForSort(a).localeCompare(normalizeArabicForSort(b), 'ar', {
    numeric: true,
    sensitivity: 'base',
  });
}

type DeptSortMode = 'alpha' | 'assets_desc' | 'faulty_desc';

export const AssetsView: React.FC<AssetsViewProps> = ({
  currentUser,
  assets = [],
  periodicRecords,
  onRefresh,
  onOpenNewTicketForAsset,
}) => {
  const canManagePeriodic = currentUser?.role === 'admin' || currentUser?.role === 'technician';
  const [periodicTargetAsset, setPeriodicTargetAsset] = useState<Asset | null>(null);
  const [periodicSavedBanner, setPeriodicSavedBanner] = useState<string | null>(null);
  // Navigation Hierarchy States
  // null = Main Departments View
  // selectedDept = selected main department string
  // selectedSubDept = selected sub department string
  const [selectedDept, setSelectedDept] = useState<string | null>(null);
  const [selectedSubDept, setSelectedSubDept] = useState<string | null>(null);

  // Search & Filter
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [deptSortMode, setDeptSortMode] = useState<DeptSortMode>('alpha');
  const [assetViewMode, setAssetViewMode] = useState<'cards' | 'table'>('cards');

  // Modals
  const [showAddEditModal, setShowAddEditModal] = useState(false);
  const [editingAsset, setEditingAsset] = useState<Asset | null>(null);

  const [showDetailModal, setShowDetailModal] = useState(false);
  const [selectedAssetDetail, setSelectedAssetDetail] = useState<Asset | null>(null);

  const [showDeptEditModal, setShowDeptEditModal] = useState(false);
  const [editingDeptData, setEditingDeptData] = useState<{ main: string; sub?: string; newName: string } | null>(null);

  const [deleteDeptConfirm, setDeleteDeptConfirm] = useState<{ main: string; sub?: string; count: number } | null>(null);
  const [deleteDeptPassword, setDeleteDeptPassword] = useState('');
  const [deleteDeptConfirmText, setDeleteDeptConfirmText] = useState('');
  const [deleteDeptError, setDeleteDeptError] = useState('');
  const [isDeletingDept, setIsDeletingDept] = useState(false);
  const [deleteAssetConfirm, setDeleteAssetConfirm] = useState<Asset | null>(null);

  // Bulk Image Import Modal & Progress
  const [showBulkImageModal, setShowBulkImageModal] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<{ percent: number; currentFile: string } | null>(null);
  const [bulkReport, setBulkReport] = useState<ImageImportReport | null>(null);
  const [isExportingImagesZip, setIsExportingImagesZip] = useState(false);

  // Excel Import Status
  const [importNotice, setImportNotice] = useState<{ type: 'success' | 'error'; message: string; errors?: string[] } | null>(null);

  // Camera Scanner Modal State
  const [showCameraScanner, setShowCameraScanner] = useState(false);

  // Track local IndexedDB image keys to compute accurate image counts per department
  const [localImageKeys, setLocalImageKeys] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    let active = true;
    const loadKeys = async () => {
      try {
        const meta = await getAllImageMetadataFromDB();
        if (!active) return;
        const keys = new Set<string>();
        meta.forEach((m) => {
          const clean = m.customId.trim().toLowerCase();
          if (clean) {
            keys.add(clean);
            const stripped = clean.replace(/[\s\-_.:/()#]/g, '');
            if (stripped) keys.add(stripped);
          }
        });
        setLocalImageKeys(keys);
      } catch {}
    };
    loadKeys();
    const handleImageUpdate = () => loadKeys();
    window.addEventListener('asset-image-loaded', handleImageUpdate);
    window.addEventListener('asset-all-images-downloaded', handleImageUpdate);
    return () => {
      active = false;
      window.removeEventListener('asset-image-loaded', handleImageUpdate);
      window.removeEventListener('asset-all-images-downloaded', handleImageUpdate);
    };
  }, [assets]);

  const countAssetsWithImages = (list: Asset[]) => {
    let count = 0;
    for (const a of list) {
      const cid = (a.customId || '').trim().toLowerCase();
      const cidNorm = cid.replace(/[\s\-_.:/()#]/g, '');
      if (
        a.hasCloudImage ||
        (a.imageUrl && a.imageUrl.trim() !== '') ||
        (cid && (localImageKeys.has(cid) || (cidNorm && localImageKeys.has(cidNorm))))
      ) {
        count++;
      }
    }
    return count;
  };

  // Safe list
  const safeAssets = useMemo(() => (Array.isArray(assets) ? assets : []), [assets]);

  // Filter accessible assets for Supervisor (can only see assigned department)
  const accessibleAssets = useMemo(() => {
    if (currentUser?.role === 'supervisor' && currentUser?.assignedDepartment) {
      return safeAssets.filter((a) => a.mainDepartment && a.mainDepartment.trim() === currentUser.assignedDepartment?.trim());
    }
    return safeAssets;
  }, [safeAssets, currentUser]);

  // Group departments & sub-departments
  const departmentsHierarchy = useMemo(() => {
    const map: Record<string, Set<string>> = {};
    accessibleAssets.forEach((a) => {
      const main = a.mainDepartment.trim();
      const sub = a.subDepartment ? a.subDepartment.trim() : main;
      if (!map[main]) {
        map[main] = new Set();
      }
      map[main].add(sub);
    });
    return map;
  }, [accessibleAssets]);

  const mainDepartmentList = useMemo(() => {
    const depts = Object.keys(departmentsHierarchy);
    const statsMap = new Map<string, { total: number; faulty: number }>();

    if (deptSortMode !== 'alpha') {
      accessibleAssets.forEach((a) => {
        const key = a.mainDepartment.trim();
        const cur = statsMap.get(key) || { total: 0, faulty: 0 };
        cur.total += 1;
        if (a.status === 'عاطل') cur.faulty += 1;
        statsMap.set(key, cur);
      });
    }

    return depts.sort((a, b) => {
      if (deptSortMode === 'assets_desc') {
        const diff = (statsMap.get(b)?.total || 0) - (statsMap.get(a)?.total || 0);
        if (diff !== 0) return diff;
      } else if (deptSortMode === 'faulty_desc') {
        const diff = (statsMap.get(b)?.faulty || 0) - (statsMap.get(a)?.faulty || 0);
        if (diff !== 0) return diff;
      }
      return compareArabicKeepAl(a, b);
    });
  }, [departmentsHierarchy, accessibleAssets, deptSortMode]);

  // Browser History Integration for Back Button (Department -> SubDept -> Asset Detail)
  const isPoppingHistoryRef = useRef(false);
  const lastHistoryDepthRef = useRef(0);

  useEffect(() => {
    const currentDepth =
      showDetailModal && selectedAssetDetail ? 3 : selectedSubDept ? 2 : selectedDept ? 1 : 0;

    if (isPoppingHistoryRef.current) {
      isPoppingHistoryRef.current = false;
      lastHistoryDepthRef.current = currentDepth;
      return;
    }

    if (currentDepth > lastHistoryDepthRef.current) {
      window.history.pushState(
        {
          appManaged: true,
          view: 'assets',
          sub: {
            dept: selectedDept,
            subDept: selectedSubDept,
            detailId: showDetailModal ? selectedAssetDetail?.id || null : null,
          },
        },
        '',
        '#assets'
      );
    }
    lastHistoryDepthRef.current = currentDepth;
  }, [selectedDept, selectedSubDept, showDetailModal, selectedAssetDetail]);

  useEffect(() => {
    const handlePopState = (e: PopStateEvent) => {
      const st = e.state as any;
      if (st?.appManaged && st.view === 'assets') {
        isPoppingHistoryRef.current = true;
        const sub = st.sub || {};
        setSelectedDept(sub.dept || null);
        setSelectedSubDept(sub.subDept || null);
        if (sub.detailId) {
          const found = accessibleAssets.find((a) => a.id === sub.detailId) || null;
          setSelectedAssetDetail(found);
          setShowDetailModal(Boolean(found));
        } else {
          setShowDetailModal(false);
          setSelectedAssetDetail(null);
        }
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [accessibleAssets]);

  // Handle Clicking on a Main Department
  const handleSelectDepartment = (deptName: string) => {
    const subs = Array.from(departmentsHierarchy[deptName] || []);
    // Smart Hierarchy Logic:
    // If sub-department equals main department name or only 1 sub identical to main, go directly to devices
    if (subs.length === 0 || (subs.length === 1 && (subs[0] === deptName || subs[0] === ''))) {
      setSelectedDept(deptName);
      setSelectedSubDept(subs[0] || deptName);
    } else {
      setSelectedDept(deptName);
      setSelectedSubDept(null); // Show sub-departments view first
    }
  };

  // Filtered Assets for the active view
  const currentViewAssets = useMemo(() => {
    let list = accessibleAssets;

    // When there is an active search query, search across all accessible assets so that barcode or serial number scan locates the asset immediately!
    if (!searchTerm.trim()) {
      if (selectedDept) {
        list = list.filter((a) => a.mainDepartment.trim() === selectedDept.trim());
      }

      if (selectedSubDept && selectedSubDept !== selectedDept) {
        list = list.filter((a) => {
          const sub = a.subDepartment ? a.subDepartment.trim() : a.mainDepartment.trim();
          return sub === selectedSubDept.trim();
        });
      }
    } else {
      const q = searchTerm.toLowerCase();
      const candidates = StorageService.normalizeCodeCandidates(searchTerm);

      list = list.filter((a) => {
        // Direct text includes
        const normalizedAccs = normalizeAssetAccessories(a);
        if (
          a.deviceName.toLowerCase().includes(q) ||
          a.customId.toLowerCase().includes(q) ||
          a.model.toLowerCase().includes(q) ||
          a.serialNumber.toLowerCase().includes(q) ||
          a.manufacturer.toLowerCase().includes(q) ||
          a.custodian.toLowerCase().includes(q) ||
          a.mainDepartment.toLowerCase().includes(q) ||
          a.subDepartment.toLowerCase().includes(q) ||
          normalizedAccs.some(
            (acc) =>
              acc.name.toLowerCase().includes(q) ||
              (acc.serialNumber && acc.serialNumber.toLowerCase().includes(q)) ||
              (acc.installedDate && acc.installedDate.toLowerCase().includes(q)) ||
              (acc.notes && acc.notes.toLowerCase().includes(q))
          )
        ) {
          return true;
        }

        // Candidate matches for serial number and custom ID
        const customLower = a.customId.trim().toLowerCase();
        const snLower = (a.serialNumber || '').trim().toLowerCase();
        if (
          candidates.some(
            (c) =>
              c.toLowerCase() === customLower ||
              (snLower && c.toLowerCase() === snLower) ||
              customLower.includes(c.toLowerCase()) ||
              (snLower && snLower.includes(c.toLowerCase()))
          )
        ) {
          return true;
        }

        return false;
      });
    }

    // Apply Status Filter
    if (statusFilter !== 'all') {
      list = list.filter((a) => a.status === statusFilter);
    }

    // Sort Assets strictly by Code (customId)
    return [...list].sort((a, b) =>
      a.customId.localeCompare(b.customId, undefined, { numeric: true, sensitivity: 'base' })
    );
  }, [accessibleAssets, selectedDept, selectedSubDept, searchTerm, statusFilter]);

  // Handle Excel/CSV File Upload
  const excelFileInputRef = useRef<HTMLInputElement>(null);
  const [isImportingExcel, setIsImportingExcel] = useState(false);

  const handleExcelImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsImportingExcel(true);
    setImportNotice(null);

    // Allow UI to render loading state
    await new Promise((resolve) => setTimeout(resolve, 50));

    try {
      const result = await ExcelUtils.parseExcelOrCSV(file, assets);
      if (result.isComprehensive) {
        const importRes = StorageService.batchImportComprehensiveData({
          assets: result.importedAssets,
          users: result.importedUsers,
          tickets: result.importedTickets,
          periodicRecords: result.importedPeriodic,
        });
        onRefresh();

        setImportNotice({
          type: 'success',
          message: `تم استيراد ملف قاعدة البيانات الشامل (6 صفحات) بنجاح: ${importRes.assetsCount} أصل/جهاز، ${importRes.usersCount} مستخدم، ${importRes.ticketsCount} بلاغ صيانة، ${importRes.periodicCount} سجل صيانة دورية!`,
        });
      } else {
        if (result.importedAssets.length > 0) {
          // Fast atomic batch import (1 write instead of N writes to localStorage)
          StorageService.batchImportAssets(result.importedAssets);
          onRefresh();
        }

        if (result.errorCount === 0) {
          setImportNotice({
            type: 'success',
            message: `تم استيراد (${result.successCount}) جهاز بنجاح دون أي أخطاء!`,
          });
        } else {
          setImportNotice({
            type: result.successCount > 0 ? 'success' : 'error',
            message: `تم استيراد (${result.successCount}) جهاز بنجاح. تعذر استيراد (${result.errorCount}) جهاز لوجود مشاكل في البيانات.`,
            errors: result.errors,
          });
        }
      }
    } catch (err: any) {
      setImportNotice({
        type: 'error',
        message: `فشل استيراد الملف: ${err?.message || 'تأكد من تنسيق ملف Excel/CSV'}`,
      });
    } finally {
      setIsImportingExcel(false);
      if (excelFileInputRef.current) excelFileInputRef.current.value = '';
    }
  };

  // Handle Bulk Image Upload
  const bulkImageInputRef = useRef<HTMLInputElement>(null);
  const handleBulkImagesSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files: File[] = e.target.files ? Array.from(e.target.files) : [];
    if (files.length === 0) return;

    setBulkProgress({ percent: 0, currentFile: files[0].name });
    setShowBulkImageModal(true);

    try {
      const report = await StorageService.processBulkImages(files, (percent, currentFile) => {
        setBulkProgress({ percent, currentFile });
      });
      setBulkReport(report);
      onRefresh();
    } catch (err: any) {
      alert(`خطأ في معالجة الصور: ${err?.message}`);
    } finally {
      setBulkProgress(null);
      if (bulkImageInputRef.current) bulkImageInputRef.current.value = '';
    }
  };

  // Handle Export Images to ZIP
  const handleExportImagesZip = async () => {
    setIsExportingImagesZip(true);
    try {
      const result = await StorageService.exportAssetImagesToZip(accessibleAssets);
      const url = URL.createObjectURL(result.blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = result.filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      alert(`✅ تم تصدير ${result.count} صورة بنجاح في ملف مضغوط ZIP (${result.filename})`);
    } catch (err: any) {
      alert(err?.message || '❌ حدث خطأ أثناء تصدير الصور');
    } finally {
      setIsExportingImagesZip(false);
    }
  };

  // Department Deletion Check & Full Cloud/Local Purge Modal
  const handleAttemptDeleteDept = (mainDept: string, subDept?: string) => {
    const matched = StorageService.getDepartmentAssets(mainDept, subDept);
    setDeleteDeptPassword('');
    setDeleteDeptConfirmText('');
    setDeleteDeptError('');
    setIsDeletingDept(false);
    setDeleteDeptConfirm({ main: mainDept, sub: subDept, count: matched.length });
  };

  const handleExportDeptBackupBeforeDelete = () => {
    if (!deleteDeptConfirm) return;
    const matched = StorageService.getDepartmentAssets(deleteDeptConfirm.main, deleteDeptConfirm.sub);
    ExcelUtils.exportAssetsToCSV(matched);
  };

  const confirmDeleteDept = async () => {
    if (!deleteDeptConfirm || isDeletingDept) return;
    setDeleteDeptError('');

    if (deleteDeptConfirm.count > 0) {
      if (!deleteDeptPassword.trim()) {
        setDeleteDeptError('يرجى إدخال كلمة مرور الأدمن لتأكيد الحذف.');
        return;
      }
      if (deleteDeptConfirmText.trim() !== 'حذف القسم') {
        setDeleteDeptError('يرجى كتابة عبارة "حذف القسم" بدقة للمتابعة.');
        return;
      }
    }

    setIsDeletingDept(true);
    try {
      const res = await StorageService.deleteDepartmentWithAssets(
        deleteDeptConfirm.main,
        deleteDeptConfirm.sub,
        deleteDeptPassword.trim()
      );
      if (!res.success) {
        setDeleteDeptError(res.message);
        setIsDeletingDept(false);
        return;
      }

      if (selectedSubDept && deleteDeptConfirm.sub) {
        setSelectedSubDept(null);
      } else if (selectedDept && !deleteDeptConfirm.sub) {
        setSelectedDept(null);
        setSelectedSubDept(null);
      }
      setDeleteDeptConfirm(null);
      setIsDeletingDept(false);
      onRefresh();
    } catch (err: any) {
      setDeleteDeptError(err?.message || 'حدث خطأ أثناء حذف القسم');
      setIsDeletingDept(false);
    }
  };

  // Rename Department
  const handleSaveDeptRename = () => {
    if (!editingDeptData || !editingDeptData.newName.trim()) return;
    StorageService.renameDepartment(
      editingDeptData.main,
      editingDeptData.sub ? editingDeptData.main : editingDeptData.newName.trim(),
      editingDeptData.sub,
      editingDeptData.sub ? editingDeptData.newName.trim() : undefined
    );
    if (!editingDeptData.sub && selectedDept === editingDeptData.main) {
      setSelectedDept(editingDeptData.newName.trim());
    } else if (editingDeptData.sub && selectedSubDept === editingDeptData.sub) {
      setSelectedSubDept(editingDeptData.newName.trim());
    }
    setShowDeptEditModal(false);
    setEditingDeptData(null);
    onRefresh();
  };

  // Delete Asset
  const confirmDeleteAsset = () => {
    if (!deleteAssetConfirm) return;
    try {
      StorageService.deleteAsset(deleteAssetConfirm.id);
      setDeleteAssetConfirm(null);
      onRefresh();
    } catch (err: any) {
      alert(err.message || 'تعذر حذف الجهاز');
    }
  };

  const renderAssetCard = (asset: Asset, isSearchResult = false) => (
    <div
      key={asset.id}
      className="bg-white rounded-2xl border border-slate-200/80 shadow-sm hover:shadow-md transition-all overflow-hidden flex flex-col justify-between group"
    >
      {/* Top Image & Status Banner */}
      <div className="relative h-48 bg-slate-100 flex items-center justify-center overflow-hidden">
        <AssetImage
          src={asset.imageUrl}
          hasCloudImage={asset.hasCloudImage}
          customId={asset.customId}
          serialNumber={asset.serialNumber}
          deviceName={asset.deviceName}
          alt={asset.deviceName}
          className="w-full h-full object-contain p-1"
          containerClassName="w-full h-full flex items-center justify-center relative bg-slate-100"
        />

        {/* Status Badge */}
        <div className="absolute top-3 right-3">
          <span
            className={`px-2.5 py-1 rounded-full text-xs font-bold shadow-sm ${
              asset.status === 'شغال'
                ? 'bg-emerald-500 text-white'
                : asset.status === 'عاطل'
                ? 'bg-red-500 text-white'
                : 'bg-slate-700 text-white'
            }`}
          >
            {asset.status}
          </span>
        </div>

        {/* Custom ID & Sync Status Badge */}
        <div className="absolute top-3 left-3 flex items-center gap-1.5">
          <span className="px-2 py-0.5 rounded-lg bg-slate-900/80 text-white text-[11px] font-mono font-bold backdrop-blur-xs shadow-xs">
            ID: {asset.customId}
          </span>
          <SyncStatusBadge
            item={asset}
            size="xs"
            onSyncNow={async () => {
              await FirestoreSyncService.syncAsset(asset);
              onRefresh();
            }}
          />
        </div>
      </div>

      {/* Device Info Body */}
      <div className="p-4 space-y-2.5 flex-1">
        <div>
          <h4 className="text-sm font-bold text-slate-900 leading-snug">
            {asset.deviceName}
          </h4>
          <div className="flex items-center justify-between gap-2 mt-1">
            <p className="text-xs text-slate-500">
              {asset.mainDepartment} • {asset.subDepartment}
            </p>
            {isSearchResult && (
              <button
                type="button"
                onClick={() => {
                  setSelectedDept(asset.mainDepartment);
                  setSelectedSubDept(asset.subDepartment);
                  setSearchTerm('');
                }}
                className="text-[10px] text-blue-600 hover:text-blue-800 font-bold hover:underline cursor-pointer"
                title="الانتقال إلى موقع هذا القسم مباشرة"
              >
                الانتقال للقسم ↲
              </button>
            )}
          </div>
        </div>

        {/* Model & Manufacturer & Serial Number */}
        <div className="grid grid-cols-2 gap-2 text-[11px] bg-slate-50 p-2.5 rounded-xl border border-slate-100">
          <div>
            <span className="text-slate-400 block">الموديل:</span>
            <span className="font-semibold text-slate-800 truncate block">
              {asset.model || '—'}
            </span>
          </div>
          <div>
            <span className="text-slate-400 block">السيريال (S.N):</span>
            <span className="font-mono font-bold text-blue-700 truncate block">
              {asset.serialNumber || '—'}
            </span>
          </div>
          <div>
            <span className="text-slate-400 block">الشركة:</span>
            <span className="font-semibold text-slate-800 truncate block">
              {asset.manufacturer || '—'}
            </span>
          </div>
          <div>
            <span className="text-slate-400 block">مستلم العهدة:</span>
            <span className="font-semibold text-slate-800 truncate block">
              {asset.custodian || '—'}
            </span>
          </div>
        </div>

        {/* Quantities & Difference */}
        <div className="flex items-center justify-between text-xs px-2 py-1.5 rounded-lg bg-blue-50/60 border border-blue-100">
          <div>
            <span className="text-slate-500">حالية: </span>
            <span className="font-bold text-slate-800">{asset.currentQuantity}</span>
          </div>
          <div>
            <span className="text-slate-500">دفترية: </span>
            <span className="font-bold text-slate-800">{asset.bookQuantity}</span>
          </div>
          <div>
            <span className="text-slate-500">الفارق: </span>
            <span
              className={`font-black ${
                asset.difference < 0
                  ? 'text-red-600'
                  : asset.difference > 0
                  ? 'text-emerald-600'
                  : 'text-slate-700'
              }`}
            >
              {asset.difference > 0 ? `+${asset.difference}` : asset.difference}
            </span>
          </div>
        </div>

        {/* Accessories badges */}
        {(() => {
          const cardAccessories = normalizeAssetAccessories(asset);
          if (cardAccessories.length === 0) return null;
          return (
            <div className="flex flex-wrap gap-1 pt-1">
              {cardAccessories.map((acc, i) => {
                const installAgeLabel = formatAccessoryInstallAgeLabel(acc.installedDate);
                return (
                  <span
                    key={acc.id || `${acc.name}-${i}`}
                    title={acc.notes || undefined}
                    className="inline-flex flex-wrap items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 text-[10px] font-medium border border-slate-200/70"
                  >
                    <span>{acc.name}</span>
                    {(acc.quantity ?? 1) > 1 && (
                      <span className="font-bold text-blue-700">×{acc.quantity}</span>
                    )}
                    {acc.serialNumber && (
                      <span className="font-mono text-[9px] text-slate-500">({acc.serialNumber})</span>
                    )}
                    {installAgeLabel && (
                      <span className="text-[9px] font-bold text-emerald-700">
                        [{installAgeLabel}]
                      </span>
                    )}
                  </span>
                );
              })}
            </div>
          );
        })()}
      </div>

      {/* Actions Footer */}
      <div className="p-3 border-t border-slate-100 bg-slate-50/50 flex items-center justify-between gap-2">
        {/* View Details */}
        <button
          onClick={() => {
            setSelectedAssetDetail(asset);
            setShowDetailModal(true);
          }}
          className="p-2 rounded-lg bg-white border border-slate-200 text-slate-700 hover:text-blue-600 text-xs font-semibold flex items-center gap-1 transition-colors cursor-pointer"
          title="عرض كامل الـ 15 بنداً"
        >
          <Eye className="w-3.5 h-3.5" />
          التفاصيل
        </button>

        {/* Submit Maintenance Ticket */}
        <button
          onClick={() => onOpenNewTicketForAsset(asset)}
          className="px-2.5 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 text-xs font-bold flex items-center gap-1 transition-colors cursor-pointer"
          title="تقديم بلاغ صيانة لهذا الجهاز"
        >
          <Wrench className="w-3.5 h-3.5" />
          بلاغ صيانة
        </button>

        {/* Admin Edit & Delete */}
        {currentUser?.role === 'admin' && (
          <div className="flex items-center gap-1">
            <button
              onClick={() => {
                setEditingAsset(asset);
                setShowAddEditModal(true);
              }}
              className="p-1.5 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-blue-50 transition-colors cursor-pointer"
              title="تعديل بيانات الجهاز"
            >
              <Edit2 className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setDeleteAssetConfirm(asset)}
              className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors cursor-pointer"
              title="مسح الجهاز"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>
    </div>
  );

  const renderAssetsTable = (assetsList: Asset[], isSearchResult = false) => (
    <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-right text-xs divide-y divide-slate-200">
          <thead className="bg-slate-50 text-slate-700 font-bold">
            <tr>
              <th className="p-3 w-16 text-center">الصورة</th>
              <th className="p-3 w-28">كود الجهاز (ID)</th>
              <th className="p-3">اسم الجهاز</th>
              <th className="p-3 w-36">القسم والموقع</th>
              <th className="p-3 w-32">الموديل والمُصنّع</th>
              <th className="p-3 w-28">السيريال (S.N)</th>
              <th className="p-3 w-28 text-center">الكمية (حالية / دفترية)</th>
              <th className="p-3 w-20 text-center">الفارق</th>
              <th className="p-3 w-24 text-center">الحالة</th>
              <th className="p-3 w-36 text-center">إجراءات</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {assetsList.map((asset) => (
              <tr key={asset.id} className="hover:bg-slate-50/80 transition-colors">
                {/* Image */}
                <td className="p-2 text-center">
                  <div
                    onClick={() => {
                      setSelectedAssetDetail(asset);
                      setShowDetailModal(true);
                    }}
                    className="inline-block w-12 h-12 rounded-xl overflow-hidden border border-slate-200 shadow-2xs align-middle cursor-pointer hover:scale-105 transition-transform bg-slate-50"
                    title="انقر لعرض تفاصيل وصورة الجهاز"
                  >
                    <AssetImage
                      src={asset.imageUrl}
                      hasCloudImage={asset.hasCloudImage}
                      customId={asset.customId}
                      serialNumber={asset.serialNumber}
                      deviceName={asset.deviceName}
                      alt={asset.deviceName}
                      className="w-full h-full object-contain pointer-events-none"
                      containerClassName="w-full h-full flex items-center justify-center bg-slate-100"
                    />
                  </div>
                </td>

                {/* Custom ID */}
                <td className="p-3 whitespace-nowrap">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono font-bold text-blue-700 bg-blue-50 px-2 py-1 rounded-lg border border-blue-200">
                      {asset.customId}
                    </span>
                    <SyncStatusBadge
                      item={asset}
                      size="xs"
                      variant="icon-only"
                      onSyncNow={async () => {
                        await FirestoreSyncService.syncAsset(asset);
                        onRefresh();
                      }}
                    />
                  </div>
                </td>

                {/* Device Name */}
                <td className="p-3 whitespace-nowrap">
                  <div className="font-bold text-slate-900 leading-snug">
                    {asset.deviceName}
                  </div>
                  {asset.custodian && (
                    <span className="text-[10px] text-slate-400 block mt-0.5">
                      المستلم: {asset.custodian}
                    </span>
                  )}
                </td>

                {/* Department */}
                <td className="p-3 whitespace-nowrap text-slate-600">
                  <span className="font-medium text-slate-800">{asset.mainDepartment}</span>
                  {asset.subDepartment && (
                    <span className="text-[10px] text-slate-400 block">
                      {asset.subDepartment}
                    </span>
                  )}
                  {isSearchResult && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedDept(asset.mainDepartment);
                        setSelectedSubDept(asset.subDepartment);
                        setSearchTerm('');
                      }}
                      className="text-[10px] text-blue-600 hover:text-blue-800 font-bold hover:underline block mt-0.5 cursor-pointer"
                    >
                      الانتقال للقسم ↲
                    </button>
                  )}
                </td>

                {/* Model & Manufacturer */}
                <td className="p-3 whitespace-nowrap text-slate-600">
                  <span className="block font-medium text-slate-800">{asset.model || '—'}</span>
                  <span className="text-[10px] text-slate-400 block">{asset.manufacturer || '—'}</span>
                </td>

                {/* Serial Number */}
                <td className="p-3 whitespace-nowrap font-mono text-slate-700 font-bold">
                  {asset.serialNumber || '—'}
                </td>

                {/* Quantities */}
                <td className="p-3 whitespace-nowrap text-center font-mono font-bold text-slate-900">
                  <span>{asset.currentQuantity}</span>
                  <span className="text-slate-400 mx-1">/</span>
                  <span className="text-slate-600">{asset.bookQuantity}</span>
                </td>

                {/* Difference */}
                <td className="p-3 whitespace-nowrap text-center font-mono font-bold">
                  {asset.difference === 0 ? (
                    <span className="px-2 py-0.5 rounded-full text-[10px] bg-slate-100 text-slate-700">0</span>
                  ) : asset.difference > 0 ? (
                    <span className="px-2 py-0.5 rounded-full text-[10px] bg-emerald-50 text-emerald-700 border border-emerald-200">
                      +{asset.difference}
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded-full text-[10px] bg-red-50 text-red-700 border border-red-200">
                      {asset.difference}
                    </span>
                  )}
                </td>

                {/* Status */}
                <td className="p-3 whitespace-nowrap text-center">
                  <span
                    className={`inline-block px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
                      asset.status === 'شغال'
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : asset.status === 'عاطل'
                        ? 'bg-red-50 text-red-700 border border-red-200'
                        : 'bg-slate-100 text-slate-700'
                    }`}
                  >
                    {asset.status}
                  </span>
                </td>

                {/* Actions */}
                <td className="p-3 whitespace-nowrap text-center">
                  <div className="flex items-center justify-center gap-1">
                    <button
                      onClick={() => {
                        setSelectedAssetDetail(asset);
                        setShowDetailModal(true);
                      }}
                      className="p-1.5 rounded-lg bg-slate-100 hover:bg-blue-50 text-slate-700 hover:text-blue-600 transition-colors cursor-pointer"
                      title="عرض التفاصيل الكاملة"
                    >
                      <Eye className="w-3.5 h-3.5" />
                    </button>

                    <button
                      onClick={() => onOpenNewTicketForAsset(asset)}
                      className="p-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 transition-colors cursor-pointer"
                      title="تقديم بلاغ صيانة"
                    >
                      <Wrench className="w-3.5 h-3.5" />
                    </button>

                    {currentUser?.role === 'admin' && (
                      <>
                        <button
                          onClick={() => {
                            setEditingAsset(asset);
                            setShowAddEditModal(true);
                          }}
                          className="p-1.5 rounded-lg hover:bg-blue-50 text-slate-500 hover:text-blue-600 transition-colors cursor-pointer"
                          title="تعديل الجهاز"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          onClick={() => setDeleteAssetConfirm(asset)}
                          className="p-1.5 rounded-lg hover:bg-red-50 text-slate-500 hover:text-red-600 transition-colors cursor-pointer"
                          title="حذف الجهاز"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );

  return (
    <div className="space-y-6">
      {/* Hidden file inputs */}
      <input
        type="file"
        ref={excelFileInputRef}
        onChange={handleExcelImport}
        accept=".csv, .xlsx, .xls"
        className="hidden"
      />
      <input
        type="file"
        ref={bulkImageInputRef}
        onChange={handleBulkImagesSelect}
        accept="image/*"
        multiple
        className="hidden"
      />

      {/* Header & Main Actions */}
      <div className="bg-white rounded-2xl p-5 border border-slate-200/80 shadow-sm flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 rounded-xl bg-blue-100 text-blue-600 flex items-center justify-center">
              <Package className="w-5 h-5" />
            </div>
            <h2 className="text-lg sm:text-xl font-black text-slate-900">
              إدارة العهد والأصول 📦
            </h2>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            سجل شامل لبيانات الأجهزة والعهد الطبية والمكتبية بـ 15 بنداً تفصيلياً مع المطابقة الذكية.
          </p>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-2 w-full md:w-auto">
          {/* Admin Management Actions: Add Asset & Import Excel */}
          {currentUser?.role === 'admin' && (
            <>
              <button
                onClick={() => {
                  setEditingAsset(null);
                  setShowAddEditModal(true);
                }}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold shadow-md shadow-blue-600/20 transition-all hover:scale-105 active:scale-95"
              >
                <Plus className="w-4 h-4" />
                إضافة أصل يدوي
              </button>

              <button
                onClick={() => excelFileInputRef.current?.click()}
                disabled={isImportingExcel}
                title="استيراد أجهزة من ملف Excel / CSV"
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition-colors disabled:opacity-50"
              >
                {isImportingExcel ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 text-blue-600 animate-spin" />
                    جاري المعالجة...
                  </>
                ) : (
                  <>
                    <Upload className="w-3.5 h-3.5 text-blue-600" />
                    استيراد Excel
                  </>
                )}
              </button>
            </>
          )}

          {/* Report Issuance / Exports: Admin Only */}
          {currentUser?.role === 'admin' && (
            <>
              <button
                onClick={() => ExcelUtils.exportComprehensiveDatabaseToXLSX(StorageService.getFullDataBackup())}
                title="تصدير قاعدة بيانات نظام الأصول والصيانة كاملة (6 صفحات Excel)"
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-xs font-bold transition-colors"
              >
                <Download className="w-3.5 h-3.5 text-emerald-600" />
                تصدير قاعدة البيانات (6 صفحات Excel)
              </button>

              <button
                onClick={() => ExcelUtils.exportAssetsToCSV(accessibleAssets)}
                title="تصدير الأصول إلى ملف CSV UTF-8"
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition-colors"
              >
                <Download className="w-3.5 h-3.5 text-slate-600" />
                تصدير CSV
              </button>

              <button
                onClick={handleExportImagesZip}
                disabled={isExportingImagesZip}
                title="تصدير جميع صور الأجهزة والعهد الطبية في ملف مضغوط ZIP"
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 text-xs font-bold transition-colors disabled:opacity-50"
              >
                {isExportingImagesZip ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 text-purple-600 animate-spin" />
                    جارِ الضغط...
                  </>
                ) : (
                  <>
                    <FolderArchive className="w-3.5 h-3.5 text-purple-600" />
                    تصدير الصور (ZIP)
                  </>
                )}
              </button>
            </>
          )}

          {/* Admin Bulk Image Import */}
          {currentUser?.role === 'admin' && (
            <button
              onClick={() => bulkImageInputRef.current?.click()}
              title="استيراد الصور المجمعة وربطها تلقائياً بالـ ID"
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 text-xs font-bold transition-colors"
            >
              <ImageIcon className="w-3.5 h-3.5 text-purple-600" />
              استيراد الصور المجمعة
            </button>
          )}
        </div>
      </div>

      {/* Import Notification Banner */}
      {importNotice && (
        <div
          className={`p-4 rounded-xl border flex items-start justify-between gap-3 text-xs ${
            importNotice.type === 'success'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
              : 'bg-red-50 border-red-300 text-red-900'
          }`}
        >
          <div className="space-y-1">
            <div className="flex items-center gap-2 font-bold text-sm">
              {importNotice.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-red-600" />
              )}
              {importNotice.message}
            </div>
            {importNotice.errors && importNotice.errors.length > 0 && (
              <div className="max-h-28 overflow-y-auto mt-2 p-2 bg-white/60 rounded border text-[11px] space-y-1 font-mono">
                {importNotice.errors.map((err, i) => (
                  <p key={i} className="text-red-700">
                    • {err}
                  </p>
                ))}
              </div>
            )}
          </div>
          <button
            onClick={() => setImportNotice(null)}
            className="text-slate-400 hover:text-slate-600"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Smart Hierarchy Breadcrumb Navigation */}
      <div className="bg-slate-100/80 p-3 rounded-xl border border-slate-200/60 flex items-center justify-between gap-2 overflow-x-auto text-xs">
        <div className="flex items-center gap-1.5 font-medium whitespace-nowrap">
          <button
            onClick={() => {
              setSelectedDept(null);
              setSelectedSubDept(null);
            }}
            className={`px-2 py-1 rounded-lg transition-colors flex items-center gap-1 ${
              !selectedDept
                ? 'bg-white text-blue-600 font-bold shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Building2 className="w-3.5 h-3.5" />
            الأقسام الرئيسية
          </button>

          {selectedDept && (
            <>
              <ChevronLeft className="w-3.5 h-3.5 text-slate-400" />
              <button
                onClick={() => setSelectedSubDept(null)}
                className={`px-2 py-1 rounded-lg transition-colors flex items-center gap-1 ${
                  selectedDept && !selectedSubDept
                    ? 'bg-white text-blue-600 font-bold shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <FolderTree className="w-3.5 h-3.5" />
                {selectedDept}
              </button>
            </>
          )}

          {selectedSubDept && selectedSubDept !== selectedDept && (
            <>
              <ChevronLeft className="w-3.5 h-3.5 text-slate-400" />
              <span className="px-2 py-1 rounded-lg bg-white text-blue-600 font-bold shadow-sm">
                {selectedSubDept}
              </span>
            </>
          )}
        </div>

        {/* Current Active Location Info */}
        <div className="text-[11px] text-slate-500 hidden sm:block">
          {selectedSubDept
            ? `عرض أجهزة: ${selectedDept} / ${selectedSubDept}`
            : selectedDept
            ? `عرض أقسام ${selectedDept} الفرعية`
            : 'اختر قسماً للدخول إلى أجهزته'}
        </div>
      </div>

      {/* Search & Filter Bar */}
      <div className="bg-white p-4 rounded-xl border border-slate-200/80 shadow-sm flex flex-col sm:flex-row items-center justify-between gap-3">
        <div className="flex items-center gap-2 w-full sm:w-auto flex-1 max-w-xl">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="بحث بالاسم، كود الجهاز (ID)، السيريال (S.N)، الموديل..."
              className="w-full pl-8 pr-9 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 font-medium"
            />
            {searchTerm && (
              <button
                onClick={() => setSearchTerm('')}
                className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setShowCameraScanner(true)}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-xs font-bold transition-all shrink-0 shadow-xs"
            title="مسح باركود أو QR Code للجهاز بالكاميرا للبحث المباشر"
          >
            <Camera className="w-4 h-4" />
            <span className="hidden sm:inline">مسح بالكاميرا</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
          {!searchTerm.trim() && !selectedSubDept && (
            <div className="flex items-center gap-1.5">
              <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
              <span className="text-xs text-slate-500 font-medium">الترتيب:</span>
              <select
                value={deptSortMode}
                onChange={(e) => setDeptSortMode(e.target.value as DeptSortMode)}
                className="px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-700 focus:outline-none focus:border-blue-500"
              >
                <option value="alpha">أبجدي (أ–ي)</option>
                <option value="assets_desc">الأكثر أجهزة</option>
                <option value="faulty_desc">الأكثر أعطالاً</option>
              </select>
            </div>
          )}

          <div className="flex items-center gap-1.5">
            <Filter className="w-3.5 h-3.5 text-slate-400" />
            <span className="text-xs text-slate-500 font-medium">الحالة:</span>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-700 focus:outline-none focus:border-blue-500"
            >
              <option value="all">جميع الحالات ({accessibleAssets.length})</option>
              <option value="شغال">شغال</option>
              <option value="عاطل">عاطل</option>
              <option value="تالف">تالف</option>
            </select>
          </div>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* DIRECT SEARCH RESULTS ON THE PAGE */}
      {/* ========================================================================= */}
      {searchTerm.trim() !== '' ? (
        <div className="space-y-4">
          <div className="bg-gradient-to-r from-blue-50 via-indigo-50 to-blue-50 border border-blue-200/90 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3 shadow-xs">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-blue-600 text-white flex items-center justify-center font-bold shadow-xs">
                <Search className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-bold text-slate-900">نتائج البحث المباشرة</h3>
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-blue-100 text-blue-800 border border-blue-200">
                    {currentViewAssets.length} أصل / جهاز مطابق
                  </span>
                </div>
                <p className="text-xs text-slate-600 mt-0.5">
                  عرض نتائج البحث لكلمة أو كود: <strong className="font-mono text-blue-700 font-bold">«{searchTerm}»</strong>
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {/* View Mode Toggle */}
              <div className="flex items-center gap-1 bg-white p-1 rounded-xl border border-slate-200 shadow-2xs">
                <button
                  type="button"
                  onClick={() => setAssetViewMode('cards')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                    assetViewMode === 'cards' ? 'bg-blue-50 text-blue-800 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                  title="عرض الأجهزة كصور وكروت مرئية"
                >
                  <LayoutGrid className="w-3.5 h-3.5 text-blue-600" />
                  <span>عرض صور وكروت</span>
                </button>
                <button
                  type="button"
                  onClick={() => setAssetViewMode('table')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                    assetViewMode === 'table' ? 'bg-blue-50 text-blue-800 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                  title="عرض الأجهزة كجدول بيانات تفصيلي"
                >
                  <List className="w-3.5 h-3.5 text-slate-600" />
                  <span>عرض جدول</span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="px-3.5 py-1.5 rounded-xl bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 text-xs font-bold transition-all shadow-xs flex items-center gap-1.5 cursor-pointer"
              >
                <X className="w-3.5 h-3.5 text-slate-500" />
                <span>إلغاء البحث والعودة لتصفح الأقسام</span>
              </button>
            </div>
          </div>

          {currentViewAssets.length === 0 ? (
            <div className="bg-white rounded-2xl p-12 text-center border border-slate-200/80 shadow-sm space-y-3">
              <div className="w-16 h-16 rounded-2xl bg-amber-50 text-amber-500 flex items-center justify-center mx-auto">
                <AlertTriangle className="w-8 h-8" />
              </div>
              <h3 className="text-base font-bold text-slate-800">لم يتم العثور على أجهزة مطابقة</h3>
              <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
                لم نتمكن من إيجاد أي جهاز يطابق «<span className="font-mono font-bold text-slate-700">{searchTerm}</span>».
                يرجى التأكد من كتابة الرقم التسلسلي (S.N) أو كود الجهاز (ID) بشكل صحيح، أو مسح الباركود / السيريال مجدداً بالكاميرا.
              </p>
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition-colors cursor-pointer"
              >
                مسح البحث وعرض كافة الأقسام
              </button>
            </div>
          ) : assetViewMode === 'table' ? (
            renderAssetsTable(currentViewAssets, true)
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {currentViewAssets.map((asset) => renderAssetCard(asset, true))}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* ========================================================================= */}
          {/* LEVEL 1: MAIN DEPARTMENTS LIST (When no department selected) */}
          {/* ========================================================================= */}
          {!selectedDept && (
        <div>
          {mainDepartmentList.length === 0 ? (
            <div className="bg-white rounded-2xl p-12 text-center border border-slate-200/80 shadow-sm">
              <div className="w-16 h-16 rounded-2xl bg-blue-50 text-blue-500 flex items-center justify-center mx-auto mb-3">
                <Package className="w-8 h-8" />
              </div>
              <h3 className="text-base font-bold text-slate-800">قاعدة بيانات الأصول فارغة</h3>
              <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
                يبدأ النظام بدون أي بيانات تجريبية. يمكنك البدء بإضافة أجهزة وأقسام يدوياً أو استيراد ملف Excel/CSV مباشرة.
              </p>
              {currentUser?.role === 'admin' && (
                <div className="mt-5 flex items-center justify-center gap-3">
                  <button
                    onClick={() => {
                      setEditingAsset(null);
                      setShowAddEditModal(true);
                    }}
                    className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold shadow-md transition-colors"
                  >
                    + إضافة أول أصل
                  </button>
                  <button
                    onClick={() => excelFileInputRef.current?.click()}
                    className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition-colors"
                  >
                    استيراد ملف Excel
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {mainDepartmentList.map((deptName) => {
                const deptAssets = accessibleAssets.filter(
                  (a) => a.mainDepartment.trim() === deptName.trim()
                );
                const subs = Array.from(departmentsHierarchy[deptName] || []);
                const faultyCount = deptAssets.filter((a) => a.status === 'عاطل').length;
                const deptImagesCount = countAssetsWithImages(deptAssets);

                return (
                  <div
                    key={deptName}
                    className="bg-white rounded-2xl p-5 border border-slate-200/80 shadow-sm hover:shadow-md transition-all flex flex-col justify-between group"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2 mb-3">
                        <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center group-hover:bg-blue-600 group-hover:text-white transition-colors">
                          <Building2 className="w-5 h-5" />
                        </div>

                        {/* Admin Action buttons for department: Edit / Delete */}
                        {currentUser?.role === 'admin' && (
                          <div className="flex items-center gap-1">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setEditingDeptData({ main: deptName, newName: deptName });
                                setShowDeptEditModal(true);
                              }}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-blue-50 transition-colors"
                              title="تعديل اسم القسم"
                            >
                              <Edit2 className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleAttemptDeleteDept(deptName);
                              }}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                              title="مسح القسم"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                      </div>

                      <h4
                        onClick={() => handleSelectDepartment(deptName)}
                        className="text-base font-bold text-slate-900 group-hover:text-blue-600 transition-colors cursor-pointer"
                      >
                        {deptName}
                      </h4>

                      <div className="mt-3 flex items-center flex-wrap gap-x-2.5 gap-y-1 text-xs text-slate-500">
                        <span>{deptAssets.length} جهاز</span>
                        <span>•</span>
                        <span>{subs.length} أقسام فرعية</span>
                        <span>•</span>
                        <span className="text-teal-700 font-semibold">{deptImagesCount} صورة</span>
                        {faultyCount > 0 && (
                          <>
                            <span>•</span>
                            <span className="text-red-600 font-bold">{faultyCount} عاطل</span>
                          </>
                        )}
                      </div>
                    </div>

                    <button
                      onClick={() => handleSelectDepartment(deptName)}
                      className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between text-xs font-bold text-blue-600 hover:text-blue-700 transition-colors w-full text-right"
                    >
                      <span>تصفح أجهزة القسم</span>
                      <ChevronLeft className="w-4 h-4" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ========================================================================= */}
      {/* LEVEL 1.5: SUB-DEPARTMENTS LIST (When main dept is selected but has multiple subs) */}
      {/* ========================================================================= */}
      {selectedDept && !selectedSubDept && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
              <FolderTree className="w-4 h-4 text-blue-600" />
              الأقسام الفرعية التابعة لـ: <span className="text-blue-600">{selectedDept}</span>
            </h3>
            <button
              onClick={() => {
                // Show all devices of this main department
                setSelectedSubDept(selectedDept);
              }}
              className="text-xs font-bold text-blue-600 hover:underline"
            >
              عرض كافة أجهزة القسم دفعة واحدة
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {(Array.from(departmentsHierarchy[selectedDept] || []) as string[])
              .sort((a, b) => {
                if (deptSortMode !== 'alpha') {
                  const aList = accessibleAssets.filter(
                    (x) =>
                      x.mainDepartment.trim() === selectedDept.trim() &&
                      (x.subDepartment ? x.subDepartment.trim() : x.mainDepartment.trim()) === a.trim()
                  );
                  const bList = accessibleAssets.filter(
                    (x) =>
                      x.mainDepartment.trim() === selectedDept.trim() &&
                      (x.subDepartment ? x.subDepartment.trim() : x.mainDepartment.trim()) === b.trim()
                  );
                  if (deptSortMode === 'assets_desc') {
                    const diff = bList.length - aList.length;
                    if (diff !== 0) return diff;
                  } else if (deptSortMode === 'faulty_desc') {
                    const diff =
                      bList.filter((x) => x.status === 'عاطل').length -
                      aList.filter((x) => x.status === 'عاطل').length;
                    if (diff !== 0) return diff;
                  }
                }
                return compareArabicKeepAl(a, b);
              })
              .map((subName: string) => {
              const subAssets = accessibleAssets.filter(
                (a) =>
                  a.mainDepartment.trim() === selectedDept.trim() &&
                  (a.subDepartment ? a.subDepartment.trim() : a.mainDepartment.trim()) === subName.trim()
              );
              const subImagesCount = countAssetsWithImages(subAssets);

              return (
                <div
                  key={subName}
                  className="bg-white rounded-2xl p-5 border border-slate-200/80 shadow-sm hover:shadow-md transition-all flex flex-col justify-between group"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2 mb-3">
                      <div className="w-9 h-9 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center">
                        <FolderTree className="w-4 h-4" />
                      </div>

                      {/* Admin buttons for sub-dept: Edit / Delete */}
                      {currentUser?.role === 'admin' && (
                        <div className="flex items-center gap-1">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingDeptData({ main: selectedDept, sub: subName, newName: subName });
                              setShowDeptEditModal(true);
                            }}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-blue-50 transition-colors"
                            title="تعديل اسم القسم الفرعي"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              handleAttemptDeleteDept(selectedDept, subName);
                            }}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                            title="مسح القسم الفرعي"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </div>

                    <h4
                      onClick={() => setSelectedSubDept(subName)}
                      className="text-base font-bold text-slate-900 group-hover:text-blue-600 transition-colors cursor-pointer"
                    >
                      {subName}
                    </h4>

                    <p className="text-xs text-slate-500 mt-2 flex items-center flex-wrap gap-2">
                      <span>
                        يحتوي على <span className="font-bold text-slate-800">{subAssets.length}</span> جهاز
                      </span>
                      <span>•</span>
                      <span className="text-teal-700 font-semibold">{subImagesCount} صورة</span>
                    </p>
                  </div>

                  <button
                    onClick={() => setSelectedSubDept(subName)}
                    className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between text-xs font-bold text-blue-600 hover:text-blue-700 transition-colors w-full text-right"
                  >
                    <span>الدخول لأجهزة القسم الفرعي</span>
                    <ChevronLeft className="w-4 h-4" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* LEVEL 2: DEVICE LIST (Full Table & Cards with 15 fields) */}
      {/* ========================================================================= */}
      {selectedSubDept && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
                <Package className="w-4 h-4 text-blue-600" />
                قائمة الأجهزة ({currentViewAssets.length} جهاز)
              </h3>

              {/* View Mode Toggle */}
              <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl">
                <button
                  type="button"
                  onClick={() => setAssetViewMode('cards')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                    assetViewMode === 'cards' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                  title="عرض الأجهزة كصور وكروت مرئية"
                >
                  <LayoutGrid className="w-3.5 h-3.5 text-blue-600" />
                  <span>عرض صور وكروت</span>
                </button>
                <button
                  type="button"
                  onClick={() => setAssetViewMode('table')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                    assetViewMode === 'table' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                  title="عرض الأجهزة كجدول بيانات تفصيلي"
                >
                  <List className="w-3.5 h-3.5 text-slate-600" />
                  <span>عرض جدول</span>
                </button>
              </div>
            </div>

            {currentUser?.role === 'admin' && (
              <button
                onClick={() => {
                  setEditingAsset(null);
                  setShowAddEditModal(true);
                }}
                className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-bold hover:bg-blue-500 transition-colors cursor-pointer shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                إضافة جهاز بهذا القسم
              </button>
            )}
          </div>

          {currentViewAssets.length === 0 ? (
            <div className="bg-white rounded-2xl p-10 text-center border border-slate-200/80 shadow-sm text-slate-500 text-xs">
              <Package className="w-8 h-8 mx-auto mb-2 opacity-40 text-slate-400" />
              لا توجد أجهزة مسجلة تطابق التصفية الحالية
            </div>
          ) : assetViewMode === 'table' ? (
            renderAssetsTable(currentViewAssets, false)
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {currentViewAssets.map((asset) => renderAssetCard(asset, false))}
            </div>
          )}
        </div>
      )}
        </>
      )}

      {/* ========================================================================= */}
      {/* MODAL: ADD / EDIT ASSET (All 15 Items) */}
      {/* ========================================================================= */}
      {showAddEditModal && (
        <AddEditAssetModal
          asset={editingAsset}
          initialDepartment={selectedDept || ''}
          initialSubDepartment={selectedSubDept || ''}
          existingAssets={assets}
          onClose={() => {
            setShowAddEditModal(false);
            setEditingAsset(null);
          }}
          onSaved={() => {
            setShowAddEditModal(false);
            setEditingAsset(null);
            onRefresh();
          }}
        />
      )}

      {/* ========================================================================= */}
      {/* MODAL: ASSET FULL 15-ITEM DETAIL VIEW */}
      {/* ========================================================================= */}
      {showDetailModal && selectedAssetDetail && (
        <AssetDetailModal
          asset={selectedAssetDetail}
          currentUser={currentUser}
          periodicRecords={(periodicRecords ?? StorageService.getPeriodicRecords()).filter(
            (r) =>
              r.assetId === selectedAssetDetail.id ||
              (r.customId &&
                selectedAssetDetail.customId &&
                r.customId.trim().toLowerCase() === selectedAssetDetail.customId.trim().toLowerCase())
          )}
          periodicSavedNotice={periodicSavedBanner}
          onClearPeriodicNotice={() => setPeriodicSavedBanner(null)}
          onClose={() => {
            setShowDetailModal(false);
            setSelectedAssetDetail(null);
            setPeriodicSavedBanner(null);
          }}
          onOpenTicket={() => {
            const a = selectedAssetDetail;
            setShowDetailModal(false);
            setSelectedAssetDetail(null);
            setPeriodicSavedBanner(null);
            onOpenNewTicketForAsset(a);
          }}
          onOpenPeriodicMaintenance={
            canManagePeriodic
              ? () => {
                  setPeriodicSavedBanner(null);
                  setPeriodicTargetAsset(selectedAssetDetail);
                }
              : undefined
          }
        />
      )}

      {/* ========================================================================= */}
      {/* MODAL: DIRECT PERIODIC MAINTENANCE ENTRY FOR ASSET (Admin & Technician) */}
      {/* ========================================================================= */}
      {canManagePeriodic && periodicTargetAsset && (
        <AddPeriodicRecordModal
          categories={StorageService.getPeriodicCategories()}
          assets={safeAssets}
          initialCategory={StorageService.getPeriodicCategories()[0] || 'التكييف'}
          initialDepartment={periodicTargetAsset.mainDepartment}
          initialAssetId={periodicTargetAsset.id}
          lockAssetSelection={true}
          currentUser={currentUser}
          onClose={() => setPeriodicTargetAsset(null)}
          onSaved={() => {
            setPeriodicTargetAsset(null);
            setPeriodicSavedBanner('تم تسجيل وأرشفة سجل الصيانة الدورية لهذا الجهاز بنجاح ومزامنته مع صفحة الصيانة الدورية.');
            onRefresh();
          }}
        />
      )}

      {/* ========================================================================= */}
      {/* MODAL: EDIT DEPARTMENT NAME */}
      {/* ========================================================================= */}
      {showDeptEditModal && editingDeptData && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-slate-900">
              {editingDeptData.sub ? 'تعديل اسم القسم الفرعي' : 'تعديل اسم القسم الرئيسي'}
            </h3>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">الاسم الجديد:</label>
              <input
                type="text"
                value={editingDeptData.newName}
                onChange={(e) => setEditingDeptData({ ...editingDeptData, newName: e.target.value })}
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                onClick={() => {
                  setShowDeptEditModal(false);
                  setEditingDeptData(null);
                }}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100"
              >
                إلغاء
              </button>
              <button
                onClick={handleSaveDeptRename}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-blue-600 hover:bg-blue-500 text-white shadow"
              >
                حفظ التعديل
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: CONFIRM DELETE DEPARTMENT (Supports empty or bulk assets purge)    */}
      {/* ========================================================================= */}
      {deleteDeptConfirm && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4 text-right">
            <div className="w-12 h-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto">
              <Trash2 className="w-6 h-6" />
            </div>
            <div className="text-center">
              <h3 className="text-base font-bold text-slate-900">
                {deleteDeptConfirm.count > 0 ? 'تأكيد حذف القسم وكافة أصنافه' : 'تأكيد مسح القسم'}
              </h3>
              <p className="text-xs text-slate-500 mt-1">
                هل أنت متأكد من حذف القسم (
                <span className="font-bold text-slate-800">
                  {deleteDeptConfirm.main}
                  {deleteDeptConfirm.sub ? ` / ${deleteDeptConfirm.sub}` : ''}
                </span>
                )؟
              </p>
            </div>

            {deleteDeptConfirm.count > 0 && (
              <div className="space-y-3 text-xs">
                <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-red-800 space-y-1">
                  <span className="font-bold block">⚠️ تنبيه هام جداً:</span>
                  <p className="leading-relaxed">
                    يحتوي هذا القسم حالياً على{' '}
                    <strong className="font-mono text-sm">{deleteDeptConfirm.count}</strong> صنف/جهاز.
                    عند المتابعة سيتم حذف القسم وكافة هذه الأصناف نهائياً من هذا الجهاز ومن السحابة وجميع الأجهزة المتصلة.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={handleExportDeptBackupBeforeDelete}
                  disabled={isDeletingDept}
                  className="w-full py-2 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold flex items-center justify-center gap-2 transition-colors"
                >
                  <Download className="w-4 h-4 text-slate-600" />
                  تصدير أصناف القسم (CSV) كنسخة احتياطية قبل الحذف
                </button>

                {deleteDeptError && (
                  <div className="p-2.5 rounded-xl bg-red-100 border border-red-200 text-red-700 font-bold">
                    {deleteDeptError}
                  </div>
                )}

                <div>
                  <label className="block font-bold text-slate-700 mb-1">
                    كلمة مرور الأدمن للتأكيد <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="password"
                    disabled={isDeletingDept}
                    value={deleteDeptPassword}
                    onChange={(e) => setDeleteDeptPassword(e.target.value)}
                    placeholder="أدخل كلمة مرور حساب الأدمن"
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono focus:ring-2 focus:ring-red-500/20 focus:border-red-500"
                  />
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">
                    اكتب عبارة التأكيد{' '}
                    <span className="text-red-600 font-mono font-bold">"حذف القسم"</span>:
                  </label>
                  <input
                    type="text"
                    disabled={isDeletingDept}
                    value={deleteDeptConfirmText}
                    onChange={(e) => setDeleteDeptConfirmText(e.target.value)}
                    placeholder="حذف القسم"
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 focus:ring-2 focus:ring-red-500/20 focus:border-red-500"
                  />
                </div>
              </div>
            )}

            <div className="flex items-center justify-center gap-3 pt-2">
              <button
                type="button"
                disabled={isDeletingDept}
                onClick={() => setDeleteDeptConfirm(null)}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-50"
              >
                إلغاء
              </button>
              <button
                type="button"
                disabled={isDeletingDept}
                onClick={confirmDeleteDept}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-red-600 hover:bg-red-700 text-white shadow flex items-center gap-1.5 disabled:opacity-50"
              >
                {isDeletingDept && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {isDeletingDept
                  ? 'جاري الحذف من الجهاز والسحابة...'
                  : deleteDeptConfirm.count > 0
                  ? `حذف القسم و (${deleteDeptConfirm.count}) صنف نهائياً`
                  : 'تأكيد المسح'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: CONFIRM DELETE ASSET */}
      {/* ========================================================================= */}
      {deleteAssetConfirm && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="w-12 h-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div className="text-center">
              <h3 className="text-base font-bold text-slate-900">تأكيد مسح الجهاز</h3>
              <p className="text-xs text-slate-500 mt-1">
                هل أنت متأكد من رغبتك في حذف الجهاز (
                <span className="font-bold text-slate-800">{deleteAssetConfirm.deviceName}</span>) ذو الـ ID المخصص (
                <span className="font-mono font-bold text-slate-800">{deleteAssetConfirm.customId}</span>)؟
              </p>
            </div>
            <div className="flex items-center justify-center gap-3 pt-2">
              <button
                onClick={() => setDeleteAssetConfirm(null)}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100"
              >
                إلغاء
              </button>
              <button
                onClick={confirmDeleteAsset}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-red-600 hover:bg-red-700 text-white shadow"
              >
                تأكيد الحذف
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: BULK IMAGE IMPORT PROGRESS & FINAL REPORT (Only closes on "موافق") */}
      {/* ========================================================================= */}
      {showBulkImageModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-5">
            <div className="flex items-center justify-between border-b pb-3">
              <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <ImageIcon className="w-5 h-5 text-purple-600" />
                استيراد الصور المجمعة ومطابقة الـ ID
              </h3>
            </div>

            {/* In Progress */}
            {bulkProgress && (
              <div className="space-y-3 py-4">
                <div className="flex items-center justify-between text-xs font-semibold">
                  <span className="text-slate-600">جاري المعالجة: {bulkProgress.currentFile}</span>
                  <span className="text-purple-600 font-bold">{bulkProgress.percent}%</span>
                </div>
                <div className="w-full h-3 rounded-full bg-slate-100 overflow-hidden">
                  <div
                    className="h-full bg-purple-600 transition-all duration-200"
                    style={{ width: `${bulkProgress.percent}%` }}
                  />
                </div>
              </div>
            )}

            {/* Final Comprehensive Report Modal */}
            {bulkReport && (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-3 text-center">
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-100">
                    <span className="text-xs text-slate-500 block">إجمالي الصور</span>
                    <span className="text-xl font-black text-slate-800">{bulkReport.total}</span>
                  </div>
                  <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-100">
                    <span className="text-xs text-emerald-700 font-bold block">ناجحة</span>
                    <span className="text-xl font-black text-emerald-600">{bulkReport.successful}</span>
                  </div>
                  <div className="p-3 rounded-xl bg-red-50 border border-red-100">
                    <span className="text-xs text-red-700 font-bold block">فاشلة</span>
                    <span className="text-xl font-black text-red-600">{bulkReport.failed}</span>
                  </div>
                </div>

                {/* Details Table */}
                <div className="max-h-56 overflow-y-auto rounded-xl border border-slate-200 divide-y text-xs">
                  {bulkReport.items.map((item, idx) => (
                    <div key={idx} className="p-2.5 flex items-center justify-between gap-2">
                      <div className="truncate">
                        <span className="font-bold text-slate-800">{item.fileName}</span>
                        <span className="text-[10px] text-slate-400 font-mono block">ID: {item.customId}</span>
                        {item.reason && (
                          <span className="text-[10px] text-red-600 block mt-0.5">{item.reason}</span>
                        )}
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                          item.status === 'نجاح' ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'
                        }`}
                      >
                        {item.status}
                      </span>
                    </div>
                  ))}
                </div>

                {/* Notice: Only closes on clicking "موافق" */}
                <p className="text-[11px] text-slate-400 text-center">
                  تم حفظ كافة الصور المطابقة بنجاح. اضغط موافق لإغلاق هذا التقرير.
                </p>

                <div className="pt-2 flex justify-center">
                  <button
                    onClick={() => {
                      setShowBulkImageModal(false);
                      setBulkReport(null);
                      onRefresh();
                    }}
                    className="w-full py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 text-white text-xs font-bold shadow-md transition-colors"
                  >
                    موافق
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Camera Barcode Scanner for Asset Search */}
      <BarcodeCameraScanner
        isOpen={showCameraScanner}
        onClose={() => setShowCameraScanner(false)}
        onScan={(scannedText) => {
          setSearchTerm(scannedText);
          setShowCameraScanner(false);
        }}
        title="مسح باركود / سيريال الجهاز للبحث الفوري"
      />
    </div>
  );
};

// =========================================================================
// SUB-COMPONENT: ADD / EDIT ASSET MODAL (15 Items)
// =========================================================================
interface AddEditAssetModalProps {
  asset: Asset | null;
  initialDepartment?: string;
  initialSubDepartment?: string;
  existingAssets: Asset[];
  onClose: () => void;
  onSaved: () => void;
}

const AddEditAssetModal: React.FC<AddEditAssetModalProps> = ({
  asset,
  initialDepartment,
  initialSubDepartment,
  existingAssets,
  onClose,
  onSaved,
}) => {
  const [mainDepartment, setMainDepartment] = useState(asset?.mainDepartment || initialDepartment || '');
  const [subDepartment, setSubDepartment] = useState(asset?.subDepartment || initialSubDepartment || initialDepartment || '');
  const [deviceName, setDeviceName] = useState(asset?.deviceName || '');
  const [customId, setCustomId] = useState(asset?.customId || '');
  const [currentQuantity, setCurrentQuantity] = useState(asset?.currentQuantity ?? 1);
  const [bookQuantity, setBookQuantity] = useState(asset?.bookQuantity ?? 1);
  const [model, setModel] = useState(asset?.model || '');
  const [serialNumber, setSerialNumber] = useState(asset?.serialNumber || '');
  const [manufacturer, setManufacturer] = useState(asset?.manufacturer || '');
  const [accessoryDetails, setAccessoryDetails] = useState<AssetAccessory[]>(() =>
    normalizeAssetAccessories(asset).map((item) => ({
      ...item,
      id: item.id || createAccessoryRowId(),
    }))
  );
  const [newAccInput, setNewAccInput] = useState('');
  const [status, setStatus] = useState<DeviceStatus>(asset?.status || 'شغال');
  const [custodian, setCustodian] = useState(asset?.custodian || '');
  const [notes, setNotes] = useState(asset?.notes || '');
  const [imageUrl, setImageUrl] = useState<string>(asset?.imageUrl || '');

  const [errorMessage, setErrorMessage] = useState('');

  // Camera & Image handling
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);

  const handleImageFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImageForCloud(file);
      setImageUrl(compressed);
    } catch {
      const reader = new FileReader();
      reader.onload = () => {
        setImageUrl(reader.result as string);
      };
      reader.readAsDataURL(file);
    }
  };

  const toggleAccessory = (accName: string) => {
    const targetLower = accName.trim().toLowerCase();
    const exists = accessoryDetails.some((item) => item.name.trim().toLowerCase() === targetLower);
    if (exists) {
      setAccessoryDetails(accessoryDetails.filter((item) => item.name.trim().toLowerCase() !== targetLower));
    } else {
      setAccessoryDetails([
        ...accessoryDetails,
        { id: createAccessoryRowId(), name: accName.trim(), quantity: 1 },
      ]);
    }
  };

  const handleAddCustomAccessory = () => {
    const trimmed = newAccInput.trim();
    if (!trimmed) return;
    setAccessoryDetails([
      ...accessoryDetails,
      { id: createAccessoryRowId(), name: trimmed, quantity: 1 },
    ]);
    setNewAccInput('');
  };

  const handleUpdateAccessoryRow = (index: number, patch: Partial<AssetAccessory>) => {
    setAccessoryDetails((prev) =>
      prev.map((item, i) => (i === index ? { ...item, ...patch } : item))
    );
  };

  const handleDuplicateAccessoryRow = (index: number) => {
    setAccessoryDetails((prev) => {
      const target = prev[index];
      if (!target) return prev;
      const copy: AssetAccessory = {
        id: createAccessoryRowId(),
        name: target.name,
        quantity: 1,
        serialNumber: '',
        notes: target.notes || '',
      };
      const next = [...prev];
      next.splice(index + 1, 0, copy);
      return next;
    });
  };

  const handleRemoveAccessoryRow = (index: number) => {
    setAccessoryDetails((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage('');

    if (!customId.trim()) {
      setErrorMessage('يجب إدخال ID مخصص للجهاز (فريد لا يتكرر)');
      return;
    }

    if (!deviceName.trim()) {
      setErrorMessage('اسم الجهاز مطلوب');
      return;
    }

    if (!mainDepartment.trim()) {
      setErrorMessage('القسم الرئيسي مطلوب');
      return;
    }

    const cleanedAccessoryDetails = accessoryDetails
      .map((item) => sanitizeAccessoryItem(item))
      .filter((item) => item.name.length > 0);
    const syncedAccessoryNames = extractAccessoryNames(cleanedAccessoryDetails);

    try {
      StorageService.saveAsset({
        id: asset?.id,
        mainDepartment: mainDepartment.trim(),
        subDepartment: (subDepartment.trim() || mainDepartment.trim()),
        deviceName: deviceName.trim(),
        customId: customId.trim(),
        currentQuantity: Number(currentQuantity),
        bookQuantity: Number(bookQuantity),
        model: model.trim(),
        serialNumber: serialNumber.trim(),
        manufacturer: manufacturer.trim(),
        accessories: syncedAccessoryNames,
        accessoryDetails: cleanedAccessoryDetails,
        status,
        custodian: custodian.trim(),
        notes: notes.trim(),
        imageUrl,
      });

      onSaved();
    } catch (err: any) {
      setErrorMessage(err.message || 'حدث خطأ أثناء حفظ الجهاز');
    }
  };

  const calculatedDifference = Number(currentQuantity || 0) - Number(bookQuantity || 0);

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-start justify-center p-4 overflow-y-auto">
      <div className="bg-white rounded-2xl max-w-3xl w-full p-6 shadow-2xl my-auto space-y-5">
        <div className="flex items-center justify-between border-b pb-3">
          <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <Package className="w-5 h-5 text-blue-600" />
            {asset ? 'تعديل بيانات الجهاز' : 'إضافة أصل / جهاز جديد (15 بنداً)'}
          </h3>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600">
            <X className="w-5 h-5" />
          </button>
        </div>

        {errorMessage && (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-bold flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            {errorMessage}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5">
            {/* 1. القسم الرئيسي */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                1. القسم الرئيسي <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                required
                value={mainDepartment}
                onChange={(e) => setMainDepartment(e.target.value)}
                placeholder="مثال: العناية المركزة، العمليات، المعمل..."
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              />
            </div>

            {/* 2. القسم الفرعي */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                2. القسم الفرعي / الداخلي
              </label>
              <input
                type="text"
                value={subDepartment}
                onChange={(e) => setSubDepartment(e.target.value)}
                placeholder="إذا تطابق مع الرئيسي يتم الدخول مباشرة"
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              />
            </div>

            {/* 4. ID مخصص للجهاز (إدخال يدوي فريد) */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                4. ID مخصص للجهاز (فريد لا يتكرر) <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                required
                value={customId}
                onChange={(e) => setCustomId(e.target.value)}
                placeholder="مثال: DEV-101، MED-004..."
                className="w-full px-3 py-2 rounded-xl border border-blue-300 bg-blue-50/40 text-xs font-mono font-bold focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              />
            </div>

            {/* 3. اسم الجهاز */}
            <div className="sm:col-span-2 md:col-span-3">
              <label className="block text-xs font-bold text-slate-700 mb-1">
                3. اسم الجهاز <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                required
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                placeholder="مثال: جهاز تنفس صناعي Hamilton، شاشة مراقبة مريض Mindray..."
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              />
            </div>

            {/* 5. الكمية الحالية */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">5. الكمية الحالية</label>
              <input
                type="number"
                min="0"
                value={currentQuantity}
                onChange={(e) => setCurrentQuantity(Number(e.target.value))}
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs"
              />
            </div>

            {/* 6. الكمية الدفترية */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">6. الكمية الدفترية</label>
              <input
                type="number"
                min="0"
                value={bookQuantity}
                onChange={(e) => setBookQuantity(Number(e.target.value))}
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs"
              />
            </div>

            {/* 7. الفارق (محسوب تلقائياً) */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">7. الفارق (تلقائي)</label>
              <div className="px-3 py-2 rounded-xl bg-slate-100 border border-slate-200 text-xs font-black text-slate-800">
                {calculatedDifference > 0 ? `+${calculatedDifference}` : calculatedDifference}
              </div>
            </div>

            {/* 8. موديل الجهاز */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">8. موديل الجهاز</label>
              <input
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="Model / النوع"
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs"
              />
            </div>

            {/* 9. الرقم التسلسلي */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">9. الرقم التسلسلي (S.N)</label>
              <input
                type="text"
                value={serialNumber}
                onChange={(e) => setSerialNumber(e.target.value)}
                placeholder="Serial Number"
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs font-mono"
              />
            </div>

            {/* 10. اسم الشركة المصنعة */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">10. الشركة المصنعة</label>
              <input
                type="text"
                value={manufacturer}
                onChange={(e) => setManufacturer(e.target.value)}
                placeholder="Manufacturer"
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs"
              />
            </div>

            {/* 12. حالة الجهاز */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">12. حالة الجهاز</label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as DeviceStatus)}
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs font-bold"
              >
                <option value="شغال">شغال (يعمل بكفاءة)</option>
                <option value="عاطل">عاطل (بحاجة لصيانة)</option>
                <option value="تالف">تالف (خارج الخدمة)</option>
              </select>
            </div>

            {/* 13. مستلم العهدة */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">13. مستلم العهدة</label>
              <input
                type="text"
                value={custodian}
                onChange={(e) => setCustodian(e.target.value)}
                placeholder="اسم الموظف أو رئيس القسم"
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs"
              />
            </div>

            {/* 14. ملاحظات */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">14. ملاحظات</label>
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="أي ملاحظات إضافية"
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs"
              />
            </div>
          </div>

          {/* 11. التوابع (Accessories) */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label className="block text-xs font-bold text-slate-700">
                11. التوابع الملحقة بالجهاز
              </label>
              {accessoryDetails.length > 0 && (
                <span className="text-[11px] font-bold text-blue-700">
                  {accessoryDetails.length} تابع مضاف
                </span>
              )}
            </div>

            <div className="flex flex-wrap gap-1.5">
              {DEFAULT_ACCESSORIES_PRESETS.map((acc) => {
                const isSelected = accessoryDetails.some(
                  (item) => item.name.trim().toLowerCase() === acc.toLowerCase()
                );
                return (
                  <button
                    key={acc}
                    type="button"
                    onClick={() => toggleAccessory(acc)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-blue-600 text-white shadow-xs'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {acc} {isSelected ? '✓' : '+'}
                  </button>
                );
              })}
            </div>

            {/* Custom Accessories Add */}
            <div className="flex items-center gap-2 max-w-md">
              <input
                type="text"
                value={newAccInput}
                onChange={(e) => setNewAccInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddCustomAccessory();
                  }
                }}
                placeholder="إضافة تابع آخر مخصص (أو تكرار تابع)..."
                className="flex-1 px-3 py-1.5 rounded-lg border border-slate-300 text-xs"
              />
              <button
                type="button"
                onClick={handleAddCustomAccessory}
                className="px-3 py-1.5 rounded-lg bg-slate-800 text-white text-xs font-bold hover:bg-slate-700 cursor-pointer"
              >
                إضافة
              </button>
            </div>

            {/* Per-accessory structured fields (الكمية + الرقم التسلسلي + تاريخ التركيب + ملاحظة) */}
            {accessoryDetails.length > 0 && (
              <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                <p className="text-[11px] text-slate-500">
                  يمكنك تحديد الكمية أو إضافة الرقم التسلسلي وتاريخ التركيب والملاحظات لكل تابع (اختياري):
                </p>
                <div className="space-y-2 max-h-72 overflow-y-auto pr-0.5">
                  {accessoryDetails.map((accItem, idx) => {
                    const liveAge = formatAccessoryServiceAge(accItem.installedDate);
                    return (
                      <div
                        key={accItem.id || idx}
                        className="bg-white p-2.5 rounded-xl border border-slate-200/80 shadow-2xs space-y-2"
                      >
                        <div className="grid grid-cols-12 gap-2 items-center">
                          <div className="col-span-9 sm:col-span-5">
                            <input
                              type="text"
                              value={accItem.name}
                              onChange={(e) =>
                                handleUpdateAccessoryRow(idx, { name: e.target.value })
                              }
                              placeholder="اسم التابع"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs font-bold text-slate-800 focus:border-blue-500 focus:outline-none"
                            />
                          </div>

                          <div className="col-span-3 sm:col-span-1 sm:order-last flex items-center justify-end gap-1">
                            <button
                              type="button"
                              onClick={() => handleDuplicateAccessoryRow(idx)}
                              title="إضافة نسخة أخرى بنفس الاسم (مثلاً برقم تسلسلي أو تاريخ تركيب مختلف)"
                              className="p-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 transition-colors cursor-pointer"
                            >
                              <Plus className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveAccessoryRow(idx)}
                              title="حذف التابع"
                              className="p-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 transition-colors cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>

                          <div className="col-span-5 sm:col-span-2">
                            <div className="flex items-center gap-1">
                              <span className="text-[10px] text-slate-400 shrink-0">كمية:</span>
                              <input
                                type="number"
                                min={1}
                                value={accItem.quantity === 0 ? '' : (accItem.quantity ?? 1)}
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  if (raw === '') {
                                    handleUpdateAccessoryRow(idx, { quantity: 0 });
                                    return;
                                  }
                                  const parsed = parseInt(raw, 10);
                                  if (!Number.isNaN(parsed)) {
                                    handleUpdateAccessoryRow(idx, { quantity: Math.max(1, parsed) });
                                  }
                                }}
                                onBlur={() => {
                                  if (!accItem.quantity || accItem.quantity < 1) {
                                    handleUpdateAccessoryRow(idx, { quantity: 1 });
                                  }
                                }}
                                className="w-full px-2 py-1.5 rounded-lg border border-slate-200 text-xs font-bold text-center font-mono focus:border-blue-500 focus:outline-none"
                              />
                            </div>
                          </div>

                          <div className="col-span-7 sm:col-span-4">
                            <input
                              type="text"
                              value={accItem.serialNumber || ''}
                              onChange={(e) =>
                                handleUpdateAccessoryRow(idx, { serialNumber: e.target.value })
                              }
                              placeholder="S.N (اختياري)"
                              dir="ltr"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs font-mono text-left focus:border-blue-500 focus:outline-none"
                            />
                          </div>
                        </div>

                        <div className="grid grid-cols-12 gap-2 items-center">
                          <div className="col-span-12 sm:col-span-7 flex flex-wrap items-center gap-1.5">
                            <span className="text-[10px] text-slate-500 shrink-0">تاريخ التركيب:</span>
                            <input
                              type="date"
                              value={accItem.installedDate || ''}
                              onChange={(e) =>
                                handleUpdateAccessoryRow(idx, { installedDate: e.target.value })
                              }
                              title="تاريخ تركيب أو دخول التابع للخدمة (اختياري)"
                              className="flex-1 min-w-[130px] px-2.5 py-1 rounded-lg border border-slate-200 text-xs font-mono text-slate-700 focus:border-blue-500 focus:outline-none"
                            />
                            {liveAge && (
                              <span className="px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold shrink-0">
                                {liveAge}
                              </span>
                            )}
                          </div>

                          <div className="col-span-12 sm:col-span-5">
                            <input
                              type="text"
                              value={accItem.notes || ''}
                              onChange={(e) =>
                                handleUpdateAccessoryRow(idx, { notes: e.target.value })
                              }
                              placeholder="ملاحظة (اختياري)"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs focus:border-blue-500 focus:outline-none"
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* 15. صورة الجهاز (كاميرا أو ملف) */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1.5">
              15. صورة الجهاز (التقاط بالكاميرا أو رفع من الهاتف/الكمبيوتر)
            </label>
            <input
              type="file"
              ref={fileInputRef}
              onChange={handleImageFile}
              accept="image/*"
              className="hidden"
            />
            <input
              type="file"
              ref={cameraInputRef}
              onChange={handleImageFile}
              accept="image/*"
              capture="environment"
              className="hidden"
            />

            <div className="flex items-center gap-3">
              {imageUrl ? (
                <div className="relative w-24 h-24 rounded-xl overflow-hidden border border-slate-200 shadow-sm">
                  <img
                    src={imageUrl}
                    alt="معاينة"
                    className="w-full h-full object-cover"
                    referrerPolicy="no-referrer"
                  />
                  <button
                    type="button"
                    onClick={() => setImageUrl('')}
                    className="absolute top-1 right-1 p-1 rounded-full bg-red-600 text-white text-[10px]"
                    title="حذف الصورة"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ) : null}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => cameraInputRef.current?.click()}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold transition-colors"
                >
                  <Camera className="w-4 h-4 text-blue-600" />
                  التقاط بالكاميرا
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold transition-colors"
                >
                  <Upload className="w-4 h-4 text-purple-600" />
                  رفع صورة من الجهاز
                </button>
              </div>
            </div>
          </div>

          {/* Form Actions */}
          <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100"
            >
              إلغاء
            </button>
            <button
              type="submit"
              className="px-5 py-2.5 rounded-xl text-xs font-bold bg-blue-600 hover:bg-blue-500 text-white shadow-md shadow-blue-600/20"
            >
              {asset ? 'حفظ التعديلات' : 'إضافة الأصل الآن'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

// =========================================================================
// SUB-COMPONENT: ASSET FULL 15-ITEM DETAIL VIEW MODAL
// =========================================================================
interface AssetDetailModalProps {
  asset: Asset;
  currentUser: User | null;
  periodicRecords: PeriodicMaintenanceRecord[];
  periodicSavedNotice?: string | null;
  onClearPeriodicNotice?: () => void;
  onClose: () => void;
  onOpenTicket: () => void;
  onOpenPeriodicMaintenance?: () => void;
}

const AssetDetailModal: React.FC<AssetDetailModalProps> = ({
  asset,
  currentUser,
  periodicRecords,
  periodicSavedNotice,
  onClearPeriodicNotice,
  onClose,
  onOpenTicket,
  onOpenPeriodicMaintenance,
}) => {
  const canManagePeriodic = currentUser?.role === 'admin' || currentUser?.role === 'technician';
  const sortedPeriodicRecords = useMemo(() => {
    return [...periodicRecords].sort(
      (a, b) => new Date(b.maintenanceDate || b.createdAt).getTime() - new Date(a.maintenanceDate || a.createdAt).getTime()
    );
  }, [periodicRecords]);
  const [loadedImage, setLoadedImage] = useState<string | null>(() => {
    if (asset.customId) {
      const cached = getFromMemoryImageCache(asset.customId);
      if (cached) return cached;
    }
    if (asset.imageUrl && !asset.imageUrl.startsWith('idb://')) {
      return normalizeImageUrl(asset.imageUrl);
    }
    return null;
  });
  const [isLoadingCloudImage, setIsLoadingCloudImage] = useState<boolean>(false);
  const [isDownloading, setIsDownloading] = useState<boolean>(false);
  const [showModalLightbox, setShowModalLightbox] = useState<boolean>(false);

  useEffect(() => {
    let isMounted = true;

    const fetchDetailImage = async () => {
      // 1. If already have in-memory loaded image, do nothing
      if (loadedImage) return;

      // 2. Check IndexedDB
      if (asset.customId) {
        try {
          const dbData = await getImageFromDB(asset.customId);
          if (dbData && isMounted) {
            setLoadedImage(dbData);
            setMemoryImageCache(asset.customId, dbData);
            return;
          }
        } catch {}
      }

      // 3. If not in DB, attempt on-demand Cloud Fetch for this specific viewed item
      if (asset.customId) {
        setIsLoadingCloudImage(true);
        try {
          const cloudData = await FirestoreSyncService.fetchImageFromCloud(asset.customId);
          if (cloudData && isMounted) {
            setLoadedImage(cloudData);
            setMemoryImageCache(asset.customId, cloudData);
          }
        } catch (e) {
          console.warn('Could not fetch cloud image in detail view:', e);
        } finally {
          if (isMounted) setIsLoadingCloudImage(false);
        }
      }
    };

    fetchDetailImage();

    // Listen for image loaded event from other components or downloads
    const handleImageLoaded = (e: Event) => {
      const customEvent = e as CustomEvent<{ customId: string; dataUrl: string }>;
      if (
        customEvent.detail?.customId?.trim().toLowerCase() ===
          asset.customId?.trim().toLowerCase() &&
        customEvent.detail?.dataUrl
      ) {
        if (isMounted) {
          setLoadedImage(customEvent.detail.dataUrl);
          setIsLoadingCloudImage(false);
        }
      }
    };
    window.addEventListener('asset-image-loaded', handleImageLoaded);

    return () => {
      isMounted = false;
      window.removeEventListener('asset-image-loaded', handleImageLoaded);
    };
  }, [asset.customId]);

  const handleSaveImageToFile = async () => {
    setIsDownloading(true);
    try {
      let dataUrl = loadedImage;
      if (!dataUrl && asset.customId) {
        dataUrl = await getImageFromDB(asset.customId);
      }
      if (!dataUrl && asset.customId) {
        dataUrl = await FirestoreSyncService.fetchImageFromCloud(asset.customId);
      }
      if (!dataUrl && asset.imageUrl && !asset.imageUrl.startsWith('idb://')) {
        dataUrl = asset.imageUrl;
      }

      if (!dataUrl) {
        alert('لا توجد صورة متوفرة لهذا الجهاز لتنزيلها.');
        return;
      }

      // Update state and memory cache immediately so image shows on screen
      setLoadedImage(dataUrl);
      if (asset.customId) {
        setMemoryImageCache(asset.customId, dataUrl);
      }

      const link = document.createElement('a');
      link.href = dataUrl;
      link.download = `${asset.customId || 'device-image'}.jpg`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (err: any) {
      alert(`حدث خطأ أثناء تنزيل الصورة: ${err?.message || 'خطأ غير متوقع'}`);
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-start justify-center p-4 overflow-y-auto">
      <div className="bg-white rounded-2xl max-w-2xl w-full p-6 shadow-2xl my-auto space-y-5 text-right">
        <div className="flex items-center justify-between border-b pb-3">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="px-2.5 py-0.5 rounded-lg bg-blue-600 text-white text-xs font-mono font-bold">
              ID: {asset.customId}
            </span>
            <h3 className="text-base font-bold text-slate-900">{asset.deviceName}</h3>
            <SyncStatusBadge
              item={asset}
              size="sm"
              onSyncNow={async () => {
                await FirestoreSyncService.syncAsset(asset);
                onClose();
              }}
            />
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Image Display & Save Button */}
        <div className="space-y-2">
          <div className="w-full min-h-56 max-h-[60vh] rounded-xl overflow-hidden border border-slate-200 bg-slate-100 flex items-center justify-center relative">
            {isLoadingCloudImage && !loadedImage ? (
              <div className="flex flex-col items-center justify-center gap-2 text-slate-500 py-10">
                <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
                <span className="text-xs font-semibold text-slate-600">
                  جاري جلب صورة الجهاز من السحابة...
                </span>
              </div>
            ) : loadedImage ? (
              <div
                className="w-full relative group cursor-pointer flex items-center justify-center bg-slate-900/5 p-2"
                onClick={() => setShowModalLightbox(true)}
                title="انقر لتكبير ومعاينة الصورة"
              >
                <img
                  src={normalizeImageUrl(loadedImage) || loadedImage}
                  alt={asset.deviceName || asset.customId}
                  className="max-w-full max-h-[56vh] w-auto h-auto object-contain rounded-lg"
                />
                <div className="absolute inset-0 bg-slate-950/20 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
                  <span className="p-2 rounded-full bg-white/90 text-slate-800 shadow-md">
                    <Maximize2 className="w-4 h-4" />
                  </span>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 text-slate-400 py-10">
                <ImageIcon className="w-10 h-10 text-slate-300" />
                <span className="text-xs font-semibold">لا توجد صورة متوفرة لهذا الجهاز</span>
              </div>
            )}
          </div>
          <div className="flex items-center justify-between px-1 flex-wrap gap-2">
            <button
              type="button"
              onClick={handleSaveImageToFile}
              disabled={isDownloading}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs transition-colors border border-slate-200 shadow-2xs cursor-pointer disabled:opacity-50"
              title={`حفظ وتنزيل الصورة باسم ${asset.customId}`}
            >
              {isDownloading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
              ) : (
                <Download className="w-3.5 h-3.5 text-blue-600" />
              )}
              <span>حفظ وتنزيل الصورة باسم ({asset.customId})</span>
            </button>
            <span className="text-[11px] text-slate-400">
              {loadedImage
                ? 'الصورة متوفرة ومحفوظة محلياً'
                : 'يتم جلب الصورة تلقائياً من السحابة عند الدخول للصنف'}
            </span>
          </div>
        </div>

        {/* Full Image Lightbox */}
        {showModalLightbox && loadedImage && (
          <div
            className="fixed inset-0 z-[999] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-4"
            onClick={() => setShowModalLightbox(false)}
          >
            <div
              className="relative max-w-4xl max-h-[90vh] bg-slate-900 rounded-2xl overflow-hidden shadow-2xl p-2 border border-slate-700 flex flex-col"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between p-3 border-b border-slate-800 text-white">
                <span className="text-sm font-bold truncate max-w-md">
                  {asset.deviceName} ({asset.customId})
                </span>
                <button
                  onClick={() => setShowModalLightbox(false)}
                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors cursor-pointer"
                  title="إغلاق"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <div className="p-4 flex items-center justify-center overflow-auto max-h-[75vh]">
                <img
                  src={normalizeImageUrl(loadedImage) || loadedImage}
                  alt={asset.deviceName || asset.customId}
                  className="max-w-full max-h-[70vh] object-contain rounded-lg"
                />
              </div>
            </div>
          </div>
        )}

        {/* 15 Attributes Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-slate-400 block text-[11px]">1. القسم الرئيسي:</span>
            <span className="font-bold text-slate-800">{asset.mainDepartment}</span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-slate-400 block text-[11px]">2. القسم الفرعي:</span>
            <span className="font-bold text-slate-800">{asset.subDepartment}</span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-slate-400 block text-[11px]">4. ID المخصص:</span>
            <span className="font-mono font-bold text-blue-600">{asset.customId}</span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-slate-400 block text-[11px]">5. الكمية الحالية:</span>
            <span className="font-bold text-slate-800">{asset.currentQuantity}</span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-slate-400 block text-[11px]">6. الكمية الدفترية:</span>
            <span className="font-bold text-slate-800">{asset.bookQuantity}</span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-slate-400 block text-[11px]">7. الفارق المحسوب:</span>
            <span
              className={`font-black ${
                asset.difference < 0
                  ? 'text-red-600'
                  : asset.difference > 0
                  ? 'text-emerald-600'
                  : 'text-slate-800'
              }`}
            >
              {asset.difference > 0 ? `+${asset.difference}` : asset.difference}
            </span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-slate-400 block text-[11px]">8. موديل الجهاز:</span>
            <span className="font-bold text-slate-800">{asset.model || '—'}</span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-slate-400 block text-[11px]">9. الرقم التسلسلي (S.N):</span>
            <span className="font-mono font-bold text-slate-800">{asset.serialNumber || '—'}</span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-slate-400 block text-[11px]">10. الشركة المصنعة:</span>
            <span className="font-bold text-slate-800">{asset.manufacturer || '—'}</span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-slate-400 block text-[11px]">12. حالة الجهاز:</span>
            <span
              className={`font-bold ${
                asset.status === 'شغال'
                  ? 'text-emerald-600'
                  : asset.status === 'عاطل'
                  ? 'text-red-600'
                  : 'text-slate-700'
              }`}
            >
              {asset.status}
            </span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-slate-400 block text-[11px]">13. مستلم العهدة:</span>
            <span className="font-bold text-slate-800">{asset.custodian || '—'}</span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-slate-400 block text-[11px]">14. ملاحظات:</span>
            <span className="font-bold text-slate-800">{asset.notes || 'لا يوجد'}</span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100 flex items-center justify-between col-span-2 sm:col-span-3">
            <div>
              <span className="text-slate-400 block text-[11px]">15. حالة المزامنة السحابية (Cloud Sync):</span>
              <span className="text-xs font-bold text-slate-800 font-mono">
                {asset.syncedAt ? `تمت المزامنة: ${formatSyncTimestamp(asset.syncedAt)}` : 'بانتظار الرفع السحابي'}
              </span>
            </div>
            <SyncStatusBadge
              item={asset}
              size="sm"
              onSyncNow={async () => {
                await FirestoreSyncService.syncAsset(asset);
              }}
            />
          </div>
        </div>

        {/* 11. Accessories list */}
        <div className="p-3 rounded-xl bg-slate-50 border border-slate-100">
          <span className="text-slate-500 block text-xs font-bold mb-2">11. التوابع المسجلة:</span>
          {(() => {
            const detailAccessories = normalizeAssetAccessories(asset);
            if (detailAccessories.length === 0) {
              return <p className="text-xs text-slate-400">لا توجد توابع مسجلة</p>;
            }
            return (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {detailAccessories.map((acc, i) => {
                  const installAge = formatAccessoryServiceAge(acc.installedDate);
                  return (
                    <div
                      key={acc.id || `${acc.name}-${i}`}
                      className="p-2.5 rounded-xl bg-white border border-blue-100 shadow-2xs flex flex-col gap-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-blue-900">{acc.name}</span>
                        <span
                          className={`px-2 py-0.5 rounded-md text-[10px] font-black font-mono ${
                            (acc.quantity ?? 1) > 1
                              ? 'bg-blue-100 text-blue-800'
                              : 'bg-slate-100 text-slate-700'
                          }`}
                        >
                          الكمية: {acc.quantity ?? 1}
                        </span>
                      </div>
                      {(acc.serialNumber || acc.installedDate || acc.notes) && (
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-slate-600">
                          {acc.serialNumber && (
                            <span className="font-mono bg-slate-100 px-1.5 py-0.5 rounded text-slate-700">
                              S.N: {acc.serialNumber}
                            </span>
                          )}
                          {acc.installedDate && (
                            <span className="inline-flex items-center gap-1 bg-emerald-50 text-emerald-800 border border-emerald-200/80 px-2 py-0.5 rounded-md font-medium">
                              <span>تاريخ التركيب:</span>
                              <span className="font-mono">{acc.installedDate}</span>
                              {installAge && (
                                <>
                                  <span className="text-emerald-600">/</span>
                                  <span className="font-bold">{installAge}</span>
                                </>
                              )}
                            </span>
                          )}
                          {acc.notes && (
                            <span className="text-slate-600">ملاحظة: {acc.notes}</span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })()}
        </div>

        {/* Previous Periodic Maintenance Summary (Admin & Technician only) */}
        {canManagePeriodic && (
          <div className="p-3.5 rounded-xl bg-amber-50/60 border border-amber-200/80 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-black text-amber-900">
                <Calendar className="w-4 h-4 text-amber-600 shrink-0" />
                <span>سجل الصيانة الدورية السابق لهذا الجهاز ({sortedPeriodicRecords.length})</span>
              </div>
              {onOpenPeriodicMaintenance && (
                <button
                  type="button"
                  onClick={onOpenPeriodicMaintenance}
                  className="text-[11px] font-bold text-amber-800 hover:text-amber-950 bg-amber-100 hover:bg-amber-200/80 px-2.5 py-1 rounded-lg transition-colors cursor-pointer"
                >
                  + تسجيل جديد
                </button>
              )}
            </div>

            {periodicSavedNotice && (
              <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-bold flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>{periodicSavedNotice}</span>
                </div>
                {onClearPeriodicNotice && (
                  <button
                    type="button"
                    onClick={onClearPeriodicNotice}
                    className="text-emerald-600 hover:text-emerald-800"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            )}

            {sortedPeriodicRecords.length === 0 ? (
              <p className="text-[11px] text-amber-800/75">
                لا توجد سجلات صيانة دورية مسجلة لهذا الجهاز بعد.
              </p>
            ) : (
              <div className="space-y-2 max-h-48 overflow-y-auto pr-0.5">
                {sortedPeriodicRecords.slice(0, 5).map((rec) => (
                  <div
                    key={rec.id}
                    className="p-2.5 rounded-lg bg-white border border-amber-200/70 text-[11px] space-y-1 shadow-2xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="px-2 py-0.5 rounded-md bg-amber-100 text-amber-900 font-bold">
                        {rec.category}
                      </span>
                      <div className="flex items-center gap-2 text-slate-500 font-mono">
                        <span className="flex items-center gap-1">
                          <Clock className="w-3 h-3 text-slate-400" />
                          {rec.maintenanceDate}
                        </span>
                        {rec.performedBy && (
                          <span className="font-sans text-slate-600 font-semibold">
                            • {rec.performedBy}
                          </span>
                        )}
                      </div>
                    </div>

                    {rec.workDone && (
                      <p className="text-slate-700 leading-relaxed">{rec.workDone}</p>
                    )}

                    <div className="flex flex-wrap gap-2 text-[10px]">
                      {rec.batteryChangeDate && (
                        <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 font-semibold">
                          تغيير البطارية: <span className="font-mono">{rec.batteryChangeDate}</span>
                        </span>
                      )}
                      {rec.nextExpectedChangeDate && (
                        <span className="px-2 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200 font-semibold">
                          التغيير القادم: <span className="font-mono">{rec.nextExpectedChangeDate}</span>
                        </span>
                      )}
                      {rec.currentMeterReading !== undefined && (
                        <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold">
                          العداد: <span className="font-mono">{rec.currentMeterReading}</span>
                          {rec.nextMeterReading !== undefined && (
                            <> ← القادم: <span className="font-mono">{rec.nextMeterReading}</span></>
                          )}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
                {sortedPeriodicRecords.length > 5 && (
                  <p className="text-[10px] text-amber-800 font-semibold text-center pt-0.5">
                    يتم عرض أحدث 5 سجلات من أصل {sortedPeriodicRecords.length} سجل في الصيانة الدورية
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* Modal Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100">
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={onOpenTicket}
              className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-bold shadow-md shadow-red-600/20 cursor-pointer"
            >
              <Wrench className="w-4 h-4" />
              تقديم بلاغ صيانة لهذا الجهاز
            </button>

            {canManagePeriodic && onOpenPeriodicMaintenance && (
              <button
                type="button"
                onClick={onOpenPeriodicMaintenance}
                className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-black shadow-md shadow-amber-500/20 transition-colors cursor-pointer"
              >
                <Calendar className="w-4 h-4" />
                تسجيل صيانة دورية
              </button>
            )}
          </div>

          <button
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100 cursor-pointer"
          >
            إغلاق
          </button>
        </div>
      </div>
    </div>
  );
};
