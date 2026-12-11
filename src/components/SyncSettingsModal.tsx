import React, { useState, useRef, useEffect } from 'react';
import {
  Download,
  Upload,
  X,
  FileSpreadsheet,
  Database,
  CheckCircle2,
  AlertCircle,
  ShieldCheck,
  FileJson,
  RefreshCw,
  Cloud,
  Image as ImageIcon,
  Sparkles,
  StopCircle,
} from 'lucide-react';
import { FirestoreSyncService } from '../services/firestoreSync';
import { StorageService } from '../services/storage';
import { SurgicalStorageService } from '../services/surgicalStorage';
import { ExcelUtils } from '../utils/excelImportExport';
import { isOperationsDepartment } from '../utils/permissions';
import { User } from '../types';

interface SyncSettingsModalProps {
  currentUser?: User | null;
  onClose: () => void;
  onRefresh: () => void;
}

export const SyncSettingsModal: React.FC<SyncSettingsModalProps> = ({
  currentUser,
  onClose,
  onRefresh,
}) => {
  const isAdmin = currentUser?.role === 'admin';
  const isSupervisor = currentUser?.role === 'supervisor';
  const supervisorDepartment = (currentUser?.assignedDepartment || '').trim();
  const isOpsSupervisor = isSupervisor && isOperationsDepartment(supervisorDepartment);

  // Cloud sync states
  const [isPushingCloud, setIsPushingCloud] = useState(false);
  const [isPullingCloud, setIsPullingCloud] = useState(false);
  const [isUploadingImages, setIsUploadingImages] = useState(false);
  const [isDownloadingImages, setIsDownloadingImages] = useState(false);
  const [isCleaningImages, setIsCleaningImages] = useState(false);
  const [localImagesCount, setLocalImagesCount] = useState<number | null>(null);
  const [imageProgress, setImageProgress] = useState<{ current: number; total: number; key: string } | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<{
    current: number;
    total: number;
    key: string;
    downloaded?: number;
    skipped?: number;
  } | null>(null);

  // Cancellation controllers for image operations
  const uploadAbortControllerRef = useRef<AbortController | null>(null);
  const downloadAbortControllerRef = useRef<AbortController | null>(null);

  // Backup states
  const [isExportingBackup, setIsExportingBackup] = useState(false);
  const [isImportingBackup, setIsImportingBackup] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null);

  // File Inputs
  const excelComprehensiveInputRef = useRef<HTMLInputElement>(null);
  const fullBackupInputRef = useRef<HTMLInputElement>(null);

  // Load actual local images count
  const updateLocalImagesCount = async () => {
    try {
      const count = await StorageService.getImagesCountFromDB();
      setLocalImagesCount(count);
    } catch {}
  };

  useEffect(() => {
    updateLocalImagesCount();
    return () => {
      uploadAbortControllerRef.current?.abort();
      downloadAbortControllerRef.current?.abort();
    };
  }, []);

  // 1. Push all local DATA only to User's Firebase (Blue Button)
  const handlePushDataOnlyToCloud = async () => {
    setIsPushingCloud(true);
    setStatusMsg({ text: 'جاري رفع ومزامنة البيانات النصية فقط إلى قاعدة بياناتك السحابية...', type: 'info' });
    try {
      const res = await FirestoreSyncService.pushAllLocalDataToFirestore();
      setStatusMsg({
        text: res.message,
        type: res.success ? 'success' : 'error',
      });
      if (res.success) {
        onRefresh();
      }
    } catch (err: any) {
      setStatusMsg({
        text: `فشل رفع البيانات: ${err?.message || 'خطأ غير متوقع'}`,
        type: 'error',
      });
    } finally {
      setIsPushingCloud(false);
    }
  };

  // 2. Pull all cloud DATA only (or supervisor's assigned department only)
  const handlePullDataOnlyFromCloud = async () => {
    if (isSupervisor && !supervisorDepartment) {
      setStatusMsg({
        text: 'لم يتم تحديد قسم مخصص لحسابك. يرجى مراجعة مسؤول النظام لتعيين القسم.',
        type: 'error',
      });
      return;
    }
    setIsPullingCloud(true);
    setStatusMsg({
      text: isSupervisor
        ? `جاري جلب وتحديث بيانات قسم (${supervisorDepartment}) فقط من السحابة...`
        : 'جاري تنزيل وتحديث كافة البيانات النصية بسرعة فائقة من سحابتك...',
      type: 'info',
    });
    try {
      const res = isSupervisor
        ? await FirestoreSyncService.pullDepartmentCloudDataToLocal(supervisorDepartment)
        : await FirestoreSyncService.pullAllCloudDataToLocal();
      setStatusMsg({
        text: res.message,
        type: res.success ? 'success' : 'error',
      });
      if (res.success) {
        onRefresh();
      }
    } catch (err: any) {
      setStatusMsg({
        text: `فشل جلب البيانات: ${err?.message || 'خطأ غير متوقع'}`,
        type: 'error',
      });
    } finally {
      setIsPullingCloud(false);
    }
  };

  // 3. Upload IMAGES only to Cloud (Orange Button) with AbortController
  const handleUploadImagesOnly = async () => {
    const controller = new AbortController();
    uploadAbortControllerRef.current = controller;
    setIsUploadingImages(true);
    setImageProgress(null);
    setStatusMsg({ text: 'جاري فحص وتصفية ورفع صور الأجهزة إلى السحابة...', type: 'info' });
    try {
      const res = await FirestoreSyncService.uploadAllImagesToCloud(
        (current, total, key) => {
          setImageProgress({ current, total, key });
        },
        controller.signal
      );
      setStatusMsg({
        text: res.message,
        type: res.cancelled ? 'info' : res.success ? 'success' : 'error',
      });
      if (res.success) {
        onRefresh();
      }
    } catch (err: any) {
      setStatusMsg({
        text: `فشل رفع الصور: ${err?.message || 'خطأ غير متوقع'}`,
        type: 'error',
      });
    } finally {
      setIsUploadingImages(false);
      setImageProgress(null);
      uploadAbortControllerRef.current = null;
      updateLocalImagesCount();
    }
  };

  // Cancel Image Upload Handler
  const handleCancelImageUpload = () => {
    if (uploadAbortControllerRef.current) {
      uploadAbortControllerRef.current.abort();
      setStatusMsg({
        text: 'جاري إيقاف عملية الرفع وحفظ ما تم إنجازه إلى السحابة...',
        type: 'info',
      });
    }
  };

  // 3b. Download all images (or supervisor's department images only) from Cloud to Local IndexedDB
  const handleDownloadImagesOnly = async () => {
    if (isSupervisor && !supervisorDepartment) {
      setStatusMsg({
        text: 'لم يتم تحديد قسم مخصص لحسابك. يرجى مراجعة مسؤول النظام لتعيين القسم.',
        type: 'error',
      });
      return;
    }
    setIsDownloadingImages(true);
    setDownloadProgress({
      current: 0,
      total: 0,
      key: isSupervisor
        ? `جاري فحص صور قسم (${supervisorDepartment}) في السحابة...`
        : 'جاري الاتصال بالسحابة وفحص سجلات الصور...',
      downloaded: 0,
      skipped: 0,
    });
    setStatusMsg({
      text: isSupervisor
        ? isOpsSupervisor
          ? `جاري فحص وتنزيل صور أجهزة قسم (${supervisorDepartment}) والأدوات الجراحية لهذا الجهاز...`
          : `جاري فحص وتنزيل صور أجهزة قسم (${supervisorDepartment}) فقط لهذا الجهاز...`
        : 'جاري الاتصال بالسحابة وفحص ومقارنة صور الأجهزة مع ذاكرة هذا الجهاز...',
      type: 'info',
    });

    const abortController = new AbortController();
    downloadAbortControllerRef.current = abortController;

    try {
      const progressCb = (
        current: number,
        total: number,
        key: string,
        stats?: { downloaded: number; skipped: number }
      ) => {
        setDownloadProgress({
          current,
          total,
          key,
          downloaded: stats?.downloaded,
          skipped: stats?.skipped,
        });
      };

      const res = isSupervisor
        ? await FirestoreSyncService.downloadDepartmentImagesFromCloud(
            supervisorDepartment,
            progressCb,
            abortController.signal
          )
        : await FirestoreSyncService.downloadAllImagesFromCloud(
            progressCb,
            abortController.signal
          );

      setStatusMsg({
        text: res.message,
        type: res.success ? (res.cancelled ? 'info' : 'success') : 'error',
      });
      if (res.success && (!res.cancelled || res.count > 0)) {
        onRefresh();
      }
    } catch (err: any) {
      setStatusMsg({
        text: `فشل تنزيل الصور من السحابة: ${err?.message || 'خطأ غير متوقع'}`,
        type: 'error',
      });
    } finally {
      setIsDownloadingImages(false);
      setDownloadProgress(null);
      downloadAbortControllerRef.current = null;
      await updateLocalImagesCount();
    }
  };

  const handleCancelImageDownload = () => {
    if (downloadAbortControllerRef.current) {
      downloadAbortControllerRef.current.abort();
      setStatusMsg({
        text: 'جاري إيقاف عملية تنزيل الصور وحفظ ما تم تنزيله بنجاح...',
        type: 'info',
      });
    }
  };

  // Cleanup and Deduplicate Local Images (Purge serial entries, retain strictly customId)
  const handleCleanupImages = async () => {
    setIsCleaningImages(true);
    setStatusMsg({
      text: 'جاري تنظيف الذاكرة وحذف التكرارات وفلترة أرقام السيريال وحصر الصور على كود الجهاز (ID)...',
      type: 'info',
    });
    try {
      const res = await StorageService.cleanupAndDeduplicateImages();
      setStatusMsg({
        text: `تم تنظيف وتصفية الذاكرة بنجاح! تم حذف (${res.removedCount}) سجل مكرر وسيريال، وتثبيت (${res.afterCount}) صورة فعلية لأكواد أجهزتك فقط.`,
        type: 'success',
      });
      await updateLocalImagesCount();
      onRefresh();
    } catch (err: any) {
      setStatusMsg({
        text: `فشل تنظيف الصور: ${err?.message || 'خطأ'}`,
        type: 'error',
      });
    } finally {
      setIsCleaningImages(false);
    }
  };

  // 4. Export Complete Backup (Data + Images JSON)
  const handleExportFullBackup = async () => {
    setIsExportingBackup(true);
    setStatusMsg({ text: 'جاري جمع وضغط كافة البيانات وسجلات الأصول وجميع الصور من ذاكرة المتصفح...', type: 'info' });
    try {
      const backupJsonString = await StorageService.exportCompleteDatabaseBackup();
      const blob = new Blob([backupJsonString], { type: 'application/json;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const now = new Date().toISOString().split('T')[0];
      link.href = url;
      link.setAttribute('download', `AssetSync_Full_Backup_${now}.json`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);

      setStatusMsg({
        text: 'تم إنشاء وتنزيل النسخة الاحتياطية الشاملة بنجاح (تشمل كافة البيانات وجداول الصيانة وجميع الصور بدقة عالية).',
        type: 'success',
      });
    } catch (err: any) {
      setStatusMsg({
        text: `فشل تصدير النسخة الاحتياطية: ${err?.message || 'حدث خطأ غير متوقع'}`,
        type: 'error',
      });
    } finally {
      setIsExportingBackup(false);
    }
  };

  // 5. Import Complete Backup (Data + Images JSON)
  const handleImportFullBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!window.confirm('تحذير: استعادة النسخة الاحتياطية الشاملة ستعمل على تحديث وإدراج كافة البيانات والصور من الملف إلى المتصفح الحالي. هل تود المتابعة؟')) {
      if (fullBackupInputRef.current) fullBackupInputRef.current.value = '';
      return;
    }

    setIsImportingBackup(true);
    setStatusMsg({ text: 'جاري قراءة واستعادة ملف النسخة الاحتياطية والصور...', type: 'info' });

    try {
      const fileText = await file.text();
      const res = await StorageService.importCompleteDatabaseBackup(fileText);
      setStatusMsg({
        text: res.message,
        type: res.success ? 'success' : 'error',
      });
      if (res.success) {
        onRefresh();
      }
    } catch (err: any) {
      setStatusMsg({
        text: `فشل استعادة النسخة الاحتياطية: ${err?.message || 'ملف غير صالح'}`,
        type: 'error',
      });
    } finally {
      setIsImportingBackup(false);
      if (fullBackupInputRef.current) {
        fullBackupInputRef.current.value = '';
      }
    }
  };

  // 6. Export Comprehensive Excel
  const handleExportComprehensiveExcel = () => {
    try {
      const users = StorageService.getUsers();
      const assets = StorageService.getAssets();
      const tickets = StorageService.getTickets();
      const periodicRecords = StorageService.getPeriodicRecords();
      const history = StorageService.getHistory();
      const surgicalSets = SurgicalStorageService.getSets();
      const surgicalInstruments = SurgicalStorageService.getInstruments();

      ExcelUtils.exportComprehensiveDatabaseToXLSX({
        users,
        assets,
        tickets,
        periodicRecords,
        history,
        surgicalSets,
        surgicalInstruments,
      });

      setStatusMsg({
        text: 'تم إنشاء وتنزيل ملف Excel الشامل (يشمل الأصول، الصيانة، والسيتات الجراحية) بنجاح.',
        type: 'success',
      });
    } catch (err: any) {
      setStatusMsg({
        text: `فشل تصدير ملف Excel: ${err?.message || 'حدث خطأ'}`,
        type: 'error',
      });
    }
  };

  // 7. Import Comprehensive Excel
  const handleImportComprehensiveExcel = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setStatusMsg({ text: 'جاري قراءة ومعالجة ملف Excel الشامل...', type: 'info' });

    try {
      const existingAssets = StorageService.getAssets();
      const result = await ExcelUtils.parseExcelOrCSV(file, existingAssets);

      if (result.successCount > 0 || (result.importedAssets && result.importedAssets.length > 0)) {
        StorageService.batchImportComprehensiveData({
          assets: result.importedAssets,
          users: result.importedUsers,
          tickets: result.importedTickets,
          periodicRecords: result.importedPeriodic,
        });

        setStatusMsg({
          text: `تم استيراد بيانات ملف Excel بنجاح (${result.successCount} سجل).`,
          type: 'success',
        });
        onRefresh();
      } else {
        setStatusMsg({
          text: `لم يتم استيراد بيانات من الملف: ${result.errors.join(' - ') || 'الملف فارغ أو غير متطابق'}`,
          type: 'error',
        });
      }
    } catch (err: any) {
      setStatusMsg({
        text: `فشل استيراد ملف Excel: ${err?.message || 'حدث خطأ غير متوقع'}`,
        type: 'error',
      });
    } finally {
      if (excelComprehensiveInputRef.current) {
        excelComprehensiveInputRef.current.value = '';
      }
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-3xl max-w-lg w-full p-6 shadow-2xl space-y-5 text-right border border-slate-100 animate-in fade-in zoom-in-95 duration-200 max-h-[90vh] overflow-y-auto">
        
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 pb-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-gradient-to-tr from-blue-600 to-indigo-600 text-white flex items-center justify-center shadow-md shadow-blue-500/20">
              <Cloud className="w-5 h-5 text-white" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <span>المزامنة وإدارة البيانات</span>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-bold border border-emerald-200">
                  متصل بـ Firebase 🟢
                </span>
              </h3>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-500 flex items-center justify-center transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Status Alert */}
        {statusMsg && (
          <div
            className={`p-3.5 rounded-2xl text-xs font-bold flex items-center gap-2 border ${
              statusMsg.type === 'success'
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : statusMsg.type === 'error'
                ? 'bg-red-50 text-red-800 border-red-200'
                : 'bg-blue-50 text-blue-800 border-blue-200'
            }`}
          >
            {statusMsg.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : statusMsg.type === 'error' ? (
              <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
            ) : (
              <RefreshCw className="w-4 h-4 text-blue-600 animate-spin shrink-0" />
            )}
            <span>{statusMsg.text}</span>
          </div>
        )}

        {/* Upload Progress for Images with Cancel Button */}
        {isUploadingImages && imageProgress && (
          <div className="p-3.5 bg-orange-50/95 border border-orange-200 rounded-2xl space-y-2 text-xs text-orange-950 font-bold shadow-xs animate-in fade-in">
            <div className="flex items-center justify-between text-[11px]">
              <div className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-orange-500 animate-ping" />
                <span>جاري رفع الصور للسحابة:</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="font-mono text-orange-800 bg-orange-100 px-2 py-0.5 rounded-md">
                  {imageProgress.current} من {imageProgress.total} ({Math.round((imageProgress.current / imageProgress.total) * 100)}%)
                </span>
                <button
                  type="button"
                  onClick={handleCancelImageUpload}
                  className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 active:scale-95 text-white font-bold text-[11px] flex items-center gap-1 transition-all cursor-pointer shadow-xs"
                  title="إلغاء عملية الرفع فوراً مع حفظ ما تم رفعه بنجاح"
                >
                  <StopCircle className="w-3.5 h-3.5" />
                  <span>إلغاء الرفع</span>
                </button>
              </div>
            </div>
            <div className="w-full bg-orange-200/80 rounded-full h-2.5 overflow-hidden">
              <div
                className="bg-orange-600 h-full transition-all duration-200 rounded-full"
                style={{ width: `${Math.round((imageProgress.current / imageProgress.total) * 100)}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[10px] text-orange-700 font-medium">
              <span className="truncate font-mono">الصورة الحالية: {imageProgress.key}</span>
              <span className="shrink-0 text-slate-500">يمكنك الإلغاء في أي وقت دون فقدان ما تم رفعه</span>
            </div>
          </div>
        )}

        {/* Download Progress for Images with Cancel Button */}
        {isDownloadingImages && downloadProgress && (
          <div className="p-3.5 bg-teal-50/95 border border-teal-200 rounded-2xl space-y-2.5 text-xs text-teal-950 font-bold shadow-xs animate-in fade-in">
            <div className="flex items-center justify-between text-[11px] flex-wrap gap-2">
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-teal-500 animate-ping" />
                <span className="text-teal-900 font-bold">
                  {downloadProgress.total === 0
                    ? 'جاري الاتصال بالسحابة وفحص سجلات الصور...'
                    : 'جاري فحص وتنزيل الصور من السحابة لهذا الجهاز:'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {downloadProgress.total > 0 && (
                  <span className="font-mono text-teal-800 bg-teal-100 px-2.5 py-0.5 rounded-md font-bold">
                    {downloadProgress.current} من {downloadProgress.total} (
                    {Math.round((downloadProgress.current / downloadProgress.total) * 100)}%)
                  </span>
                )}
                <button
                  type="button"
                  onClick={handleCancelImageDownload}
                  className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 active:scale-95 text-white font-bold text-[11px] flex items-center gap-1 transition-all cursor-pointer shadow-xs"
                  title="إلغاء عملية التنزيل فوراً مع حفظ ما تم تنزيله بأمان"
                >
                  <StopCircle className="w-3.5 h-3.5" />
                  <span>إلغاء العملية</span>
                </button>
              </div>
            </div>

            <div className="w-full bg-teal-200/80 rounded-full h-2.5 overflow-hidden">
              <div
                className="bg-teal-600 h-full transition-all duration-200 rounded-full"
                style={{
                  width:
                    downloadProgress.total > 0
                      ? `${Math.round((downloadProgress.current / downloadProgress.total) * 100)}%`
                      : '15%',
                }}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-teal-800 font-medium pt-0.5">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-md font-bold">
                  📥 تم حفظ: {downloadProgress.downloaded || 0} جديدة
                </span>
                <span className="bg-slate-200 text-slate-700 px-2 py-0.5 rounded-md font-bold">
                  ⚡ تم تخطي: {downloadProgress.skipped || 0} موجودة مسبقاً
                </span>
              </div>
              <span className="truncate font-mono text-teal-700 max-w-[200px]" title={downloadProgress.key}>
                الصنف الحالي: {downloadProgress.key}
              </span>
            </div>
          </div>
        )}

        {/* Section 1: User's Private Firebase Cloud */}
        <div className="p-4 rounded-2xl bg-gradient-to-br from-blue-50/80 via-slate-50 to-indigo-50/40 border border-blue-100/90 space-y-3.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-blue-600 text-white flex items-center justify-center shadow-xs">
                <Database className="w-4 h-4" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-sm">
                  {isSupervisor
                    ? `مزامنة قسم (${supervisorDepartment || 'غير محدد'}) من السحابة`
                    : 'المزامنة السحابية الذكية (Firebase Firestore)'}
                </h4>
                <p className="text-[11px] text-slate-500">
                  {isSupervisor
                    ? isOpsSupervisor
                      ? 'جلب بيانات وصور أجهزة قسمك بالإضافة إلى السيتات والأدوات الجراحية لتعمل معك في أي وقت'
                      : 'جلب بيانات وصور أجهزة قسمك فقط بسرعة لتعمل معك في أي وقت'
                    : 'فصل رفع وتحديث البيانات النصية عن الصور لتسريع الأداء وتوفير الإنترنت'}
                </p>
              </div>
            </div>
          </div>

          {isSupervisor && !supervisorDepartment && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs font-bold">
              لم يتم تعيين قسم مخصص لهذا الحساب بعد. يرجى مراجعة مسؤول النظام.
            </div>
          )}

          {/* Buttons Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
            {/* 1. Blue Button: رفع ومزامنة البيانات (Admin & Technician only) */}
            {!isSupervisor && (
              <button
                type="button"
                onClick={handlePushDataOnlyToCloud}
                disabled={isPushingCloud || isPullingCloud || isUploadingImages || isDownloadingImages || isCleaningImages}
                className="flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold transition-all shadow-xs disabled:opacity-50 text-xs cursor-pointer active:scale-[0.98]"
                title="رفع ومزامنة كافة السجلات النصية فقط بدون الصور"
              >
                <RefreshCw className={`w-4 h-4 ${isPushingCloud ? 'animate-spin' : ''}`} />
                <span>{isPushingCloud ? 'جاري الرفع...' : 'رفع ومزامنة البيانات'}</span>
              </button>
            )}

            {/* 2. Green Button: جلب وتحديث البيانات */}
            <button
              type="button"
              onClick={handlePullDataOnlyFromCloud}
              disabled={
                isPushingCloud ||
                isPullingCloud ||
                isUploadingImages ||
                isDownloadingImages ||
                isCleaningImages ||
                (isSupervisor && !supervisorDepartment)
              }
              className="flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold transition-all shadow-xs disabled:opacity-50 text-xs cursor-pointer active:scale-[0.98]"
              title={
                isSupervisor
                  ? `جلب وتحديث بيانات وأجهزة قسم (${supervisorDepartment}) فقط من السحابة`
                  : 'جلب وتحديث كافة السجلات النصية من السحابة بدون الصور بسرعة فائقة'
              }
            >
              <Download className={`w-4 h-4 ${isPullingCloud ? 'animate-spin' : ''}`} />
              <span>
                {isPullingCloud
                  ? 'جاري التنزيل...'
                  : isSupervisor
                  ? `جلب البيانات لقسم (${supervisorDepartment || 'غير محدد'})`
                  : 'جلب وتحديث البيانات'}
              </span>
            </button>

            {/* 3. Orange Button: رفع الصور (Admin & Technician only) */}
            {!isSupervisor && (
              <button
                type="button"
                onClick={handleUploadImagesOnly}
                disabled={isPushingCloud || isPullingCloud || isUploadingImages || isDownloadingImages || isCleaningImages}
                className="flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-orange-600 hover:bg-orange-700 text-white font-bold transition-all shadow-xs disabled:opacity-50 text-xs cursor-pointer active:scale-[0.98]"
                title="رفع كافة صور الأجهزة المحفوظة محلياً إلى السحابة"
              >
                <ImageIcon className={`w-4 h-4 ${isUploadingImages ? 'animate-pulse' : ''}`} />
                <span>
                  {isUploadingImages
                    ? 'جاري رفع الصور...'
                    : `رفع الصور للسحابة ${localImagesCount !== null ? `(${localImagesCount} محلياً)` : ''}`}
                </span>
              </button>
            )}

            {/* 4. Teal Button: تحميل صور الأجهزة من السحابة */}
            <button
              type="button"
              onClick={handleDownloadImagesOnly}
              disabled={
                isPushingCloud ||
                isPullingCloud ||
                isUploadingImages ||
                isDownloadingImages ||
                isCleaningImages ||
                (isSupervisor && !supervisorDepartment)
              }
              className="flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-bold transition-all shadow-xs disabled:opacity-50 text-xs cursor-pointer active:scale-[0.98]"
              title={
                isSupervisor
                  ? `تنزيل صور أجهزة قسم (${supervisorDepartment}) فقط من السحابة`
                  : 'تنزيل وتثبيت كافة صور الأجهزة من السحابة إلى هذا الجهاز الجديد لتعمل فورياً وبدون إنترنت'
              }
            >
              <Download className={`w-4 h-4 ${isDownloadingImages ? 'animate-bounce' : ''}`} />
              <span>
                {isDownloadingImages
                  ? 'جاري تنزيل الصور...'
                  : isSupervisor
                  ? `تحميل الصور لقسم (${supervisorDepartment || 'غير محدد'})`
                  : 'تحميل الصور من السحابة لهذا الجهاز'}
              </span>
            </button>

            {/* 5. Amber Button: تنظيف الصور وحذف التكرار (Admin & Technician only) */}
            {!isSupervisor && (
              <button
                type="button"
                onClick={handleCleanupImages}
                disabled={isPushingCloud || isPullingCloud || isUploadingImages || isDownloadingImages || isCleaningImages}
                className="sm:col-span-2 flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200 font-bold transition-all shadow-xs disabled:opacity-50 text-xs cursor-pointer active:scale-[0.98]"
                title="تنظيف الذاكرة وحذف التكرارات وفلترة السيريال وحصر الصور على كود الجهاز (ID) فقط"
              >
                <Sparkles className={`w-4 h-4 text-amber-600 ${isCleaningImages ? 'animate-spin' : ''}`} />
                <span>{isCleaningImages ? 'جاري التنظيف...' : 'تنظيف الصور وحذف التكرار'}</span>
              </button>
            )}
          </div>

          <div className="text-[11px] text-slate-500 bg-white/80 p-2.5 rounded-xl border border-slate-200/80 leading-relaxed">
            {isSupervisor ? (
              <>
                💡 <strong>لمشرف القسم:</strong>{' '}
                {isOpsSupervisor ? (
                  <>
                    يمكنك جلب أحدث بيانات وبلاغات قسم (<strong>{supervisorDepartment || 'غير محدد'}</strong>) مع السيتات والأدوات الجراحية وتحميل صورها لتعمل معك فوراً وبدون إنترنت.
                  </>
                ) : (
                  <>
                    يمكنك جلب أحدث بيانات وبلاغات قسم (<strong>{supervisorDepartment || 'غير محدد'}</strong>) وتحميل صور أجهزته فقط لتعمل معك فوراً وبدون إنترنت.
                  </>
                )}
              </>
            ) : (
              <>
                💡 <strong>للأجهزة الجديدة:</strong> انقر على <em>تحميل الصور من السحابة لهذا الجهاز</em> لتنزيل كافة صور أجهزتك إلى المتصفح الحالي لتعمل فورياً وبدون إنترنت في الجداول والبطاقات. كما يتم جلب صورة أي جهاز تلقائياً عند فتح تفاصيله.
              </>
            )}
          </div>
        </div>

        {/* Section 2: Complete System Backup (Data + High-Res Images JSON) - Hidden from supervisors */}
        {!isSupervisor && (
          <div className="p-4 rounded-2xl bg-gradient-to-br from-indigo-50/70 via-blue-50/40 to-slate-50 border border-indigo-100/80 space-y-3.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-indigo-600 text-white flex items-center justify-center shadow-xs">
                  <FileJson className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="font-bold text-slate-900 text-sm">
                    النسخة الاحتياطية الشاملة (البيانات + الصور)
                  </h4>
                  <p className="text-[11px] text-slate-500">
                    تصدير حزمة كاملة بصيغة JSON تحتوي على جميع الأجهزة، الصيانة، والمستخدمين مع جميع الصور بدقة كاملة.
                  </p>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                onClick={handleExportFullBackup}
                disabled={isExportingBackup || isImportingBackup}
                className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold transition-all shadow-xs disabled:opacity-50 text-xs cursor-pointer"
              >
                <Download className={`w-4 h-4 ${isExportingBackup ? 'animate-spin' : ''}`} />
                <span>{isExportingBackup ? 'جاري التصدير...' : 'تصدير نسخة كاملة (JSON)'}</span>
              </button>

              <label className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-white hover:bg-slate-50 text-slate-800 border border-slate-200 font-bold cursor-pointer transition-all shadow-xs text-xs">
                <Upload className={`w-4 h-4 text-indigo-600 ${isImportingBackup ? 'animate-spin' : ''}`} />
                <span>{isImportingBackup ? 'جاري الاستعادة...' : 'استعادة نسخة كاملة (JSON)'}</span>
                <input
                  ref={fullBackupInputRef}
                  type="file"
                  accept=".json"
                  onChange={handleImportFullBackup}
                  disabled={isExportingBackup || isImportingBackup}
                  className="hidden"
                />
              </label>
            </div>
          </div>
        )}

        {/* Section 3: Excel Comprehensive File (Visible to Admin Only) */}
        {isAdmin && (
          <div className="p-4 rounded-2xl bg-gradient-to-br from-emerald-50/70 via-teal-50/40 to-slate-50 border border-emerald-100/80 space-y-3.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-emerald-600 text-white flex items-center justify-center shadow-xs">
                  <FileSpreadsheet className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h4 className="font-bold text-slate-900 text-sm">
                      النسخ الاحتياطي لملف Excel الشامل
                    </h4>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-900 text-white font-bold flex items-center gap-1">
                      <ShieldCheck className="w-3 h-3 text-amber-400" /> للآدمن فقط
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    ملف إكسل متكامل يشمل الأصول، الصيانة، المستخدمين، والسيتات والأدوات الجراحية
                  </p>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                onClick={handleExportComprehensiveExcel}
                className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold transition-all shadow-xs text-xs cursor-pointer"
              >
                <Download className="w-4 h-4" />
                <span>تصدير ملف Excel الشامل</span>
              </button>

              <label className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-white hover:bg-slate-50 text-slate-800 border border-slate-200 font-bold cursor-pointer transition-all shadow-xs text-xs">
                <Upload className="w-4 h-4 text-emerald-600" />
                <span>استيراد ملف Excel شامل</span>
                <input
                  ref={excelComprehensiveInputRef}
                  type="file"
                  accept=".xlsx, .xls"
                  onChange={handleImportComprehensiveExcel}
                  className="hidden"
                />
              </label>
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="pt-2 border-t border-slate-100 flex justify-end">
          <button
            onClick={onClose}
            className="px-5 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold hover:bg-slate-200 text-xs transition-colors cursor-pointer"
          >
            إغلاق
          </button>
        </div>

      </div>
    </div>
  );
};
