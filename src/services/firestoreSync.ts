import {
  collection,
  doc,
  setDoc,
  getDoc,
  deleteDoc,
  onSnapshot,
  getDocs,
  getCountFromServer,
  writeBatch,
  query,
  where,
  limit,
  orderBy,
  startAfter,
  documentId,
  QueryDocumentSnapshot,
  DocumentData,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  Asset,
  MaintenanceTicket,
  PeriodicMaintenanceRecord,
  User,
  AuditSession,
  SurgicalSet,
  SurgicalInstrument,
  SystemSettings,
} from '../types';
import {
  saveImageToDB,
  getAllImagesFromDB,
  getAllImageRecordsFromDB,
  getAllImageMetadataFromDB,
  StorageService,
} from './storage';
import { SystemSettingsService } from './systemSettings';
import { isOperationsDepartment } from '../utils/permissions';

function cleanForFirestore<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj, (_, v) => (v === undefined ? null : v)));
}

/**
 * Converts any customId into a valid Firestore single-segment document ID.
 * Firestore document IDs cannot contain forward slashes ('/'), as slashes split paths into subcollections.
 * Replacing slashes with '__slash__' ensures valid Firestore doc path while preserving reversibility.
 */
function toImageDocId(customId: string): string {
  return customId.trim().toLowerCase().replace(/\//g, '__slash__');
}

interface RecentChange {
  col:
    | 'assets'
    | 'tickets'
    | 'periodic_records'
    | 'audit_sessions'
    | 'users'
    | 'settings'
    | 'surgical_sets'
    | 'surgical_instruments';
  id: string;
  action: 'set' | 'delete';
  timestamp: number;
}

export interface CloudWipeProgress {
  stageLabel: string;
  stepIndex: number;
  totalSteps: number;
  deletedSoFar: number;
}

function withTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(timeoutMessage)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

class DownloadAbortedError extends Error {
  constructor() {
    super('Operation aborted');
    this.name = 'DownloadAbortedError';
  }
}

function raceWithAbortAndTimeout<T>(
  promise: Promise<T>,
  ms: number,
  timeoutMessage: string,
  abortSignal?: AbortSignal
): Promise<T> {
  if (abortSignal?.aborted) {
    return Promise.reject(new DownloadAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
    };
    const onAbort = () => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new DownloadAbortedError());
      }
    };
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(timeoutMessage));
      }
    }, ms);
    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }
    promise.then(
      (val) => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve(val);
        }
      },
      (err) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      }
    );
  });
}

interface SyncMetaDoc {
  version: number;
  lastUpdated: string;
  recentChanges?: RecentChange[];
  assetsCount?: number;
  ticketsCount?: number;
  fullResetAt?: number;
  resyncAssetsAt?: number;
}

const LOCAL_SYNC_STORAGE = {
  LAST_PROCESSED_TS: 'eco_sync_last_processed_ts',
  INITIALIZED_FLAG: 'eco_sync_initialized_user_db',
};

export class FirestoreSyncService {
  private static isSyncing = false;
  private static quotaExceeded = false;
  private static quotaErrorMessage: string | null = null;
  private static backendUnavailable = false;
  private static metaUnsubscriber: (() => void) | null = null;
  private static currentUserUnsubscriber: (() => void) | null = null;
  private static onDataChangedCallback: (() => void) | null = null;
  private static statusListeners: Array<(status: { isQuota: boolean; isUnavailable: boolean; message: string | null; isConnected: boolean }) => void> = [];

  static getProjectId(): string {
    return firebaseConfig.projectId || 'hospital-asset-manager-76452';
  }

  static isQuotaLimitReached(): boolean {
    return this.quotaExceeded;
  }

  static isBackendUnavailable(): boolean {
    return this.backendUnavailable;
  }

  static getQuotaErrorMessage(): string | null {
    return this.quotaErrorMessage;
  }

  static onStatusChange(callback: (status: { isQuota: boolean; isUnavailable: boolean; message: string | null; isConnected: boolean }) => void): () => void {
    this.statusListeners.push(callback);
    callback({
      isQuota: this.quotaExceeded,
      isUnavailable: this.backendUnavailable,
      message: this.quotaErrorMessage,
      isConnected: !this.backendUnavailable && !this.quotaExceeded,
    });
    return () => {
      this.statusListeners = this.statusListeners.filter((cb) => cb !== callback);
    };
  }

  private static notifyStatusChange() {
    this.statusListeners.forEach((cb) => {
      try {
        cb({
          isQuota: this.quotaExceeded,
          isUnavailable: this.backendUnavailable,
          message: this.quotaErrorMessage,
          isConnected: !this.backendUnavailable && !this.quotaExceeded,
        });
      } catch {}
    });
  }

  private static handleSyncError(context: string, error: any) {
    const errorStr = error?.message || String(error || '');
    if (
      errorStr.includes('Quota exceeded') ||
      errorStr.includes('quota metric') ||
      errorStr.includes('resource-exhausted') ||
      error?.code === 'resource-exhausted'
    ) {
      this.quotaExceeded = true;
      this.quotaErrorMessage = errorStr;
      console.warn(`[Firestore Quota]: ${context} - Working in local mode.`);
      this.notifyStatusChange();
    } else if (
      errorStr.includes('unavailable') ||
      errorStr.includes('the client is offline') ||
      errorStr.includes('Could not reach Cloud Firestore') ||
      error?.code === 'unavailable'
    ) {
      this.backendUnavailable = true;
      console.warn(`[Firestore Offline]: ${context} - Working in local mode.`);
      this.notifyStatusChange();
    } else {
      console.error(`Firestore ${context} error:`, error);
    }
  }

  /**
   * Initializes real-time listener for multi-device sync
   */
  static initRealtimeListeners(onDataChanged?: () => void) {
    if (onDataChanged) {
      this.onDataChangedCallback = onDataChanged;
    }

    if (this.metaUnsubscriber) {
      this.metaUnsubscriber();
      this.metaUnsubscriber = null;
    }

    try {
      const metaDocRef = doc(db, 'settings', 'sync_meta');

      this.metaUnsubscriber = onSnapshot(
        metaDocRef,
        async (snapshot) => {
          this.backendUnavailable = false;
          this.quotaExceeded = false;
          this.notifyStatusChange();

          if (!snapshot.exists()) {
            await this.bootstrapCloudData();
            return;
          }

          const meta = snapshot.data() as SyncMetaDoc;
          await this.processIncomingDeltaChanges(meta);
        },
        (error) => {
          this.handleSyncError('sync_meta listener', error);
        }
      );

      this.checkAndPerformInitialLoad();
    } catch (err) {
      this.handleSyncError('starting real-time listener', err);
    }
  }

  private static async checkAndPerformInitialLoad(): Promise<void> {
    // Always sync users and branding quickly on startup across devices
    await Promise.all([
      this.syncUsersFromCloud(),
      this.syncSystemSettingsFromCloud(),
    ]);

    const isInitialized = localStorage.getItem(LOCAL_SYNC_STORAGE.INITIALIZED_FLAG);
    const localAssets = localStorage.getItem('asset_mgmt_assets');

    if (!isInitialized || !localAssets || localAssets === '[]') {
      console.log('[Firestore]: First-time device load detected. Syncing from cloud...');
      const res = await this.pullAllCloudDataToLocal();
      if (res.success) {
        localStorage.setItem(LOCAL_SYNC_STORAGE.INITIALIZED_FLAG, 'true');
      }
    }
  }

  private static async processIncomingDeltaChanges(meta: SyncMetaDoc): Promise<void> {
    try {
      const lastProcessedTs = parseInt(
        localStorage.getItem(LOCAL_SYNC_STORAGE.LAST_PROCESSED_TS) || '0',
        10
      );

      // Handle remote Full Factory Reset propagated from another admin device
      if (meta.fullResetAt && meta.fullResetAt > lastProcessedTs) {
        console.log('[Firestore]: Remote full factory reset detected. Clearing local device data while keeping appearance...');
        await StorageService.clearLocalOperationalData({
          resetUsersToDefault: true,
          clearSyncFlags: false,
        });
        await this.syncUsersFromCloud();
        await this.syncSystemSettingsFromCloud();
        localStorage.setItem(LOCAL_SYNC_STORAGE.LAST_PROCESSED_TS, String(meta.fullResetAt));
        localStorage.setItem(LOCAL_SYNC_STORAGE.INITIALIZED_FLAG, 'true');
        if (this.onDataChangedCallback) {
          this.onDataChangedCallback();
        }
        return;
      }

      // Handle bulk asset purge (e.g., deleting an entire department with its assets)
      if (meta.resyncAssetsAt && meta.resyncAssetsAt > lastProcessedTs) {
        console.log('[Firestore]: Bulk asset update/purge detected. Refreshing assets list from cloud...');
        const assetsSnap = await getDocs(collection(db, 'assets'));
        const cloudAssets: Asset[] = [];
        const pullNow = new Date().toISOString();
        assetsSnap.forEach((d) => {
          const remote = d.data() as Asset;
          if (!remote.syncedAt) remote.syncedAt = remote.updatedAt || pullNow;
          cloudAssets.push(remote);
        });
        localStorage.setItem('asset_mgmt_assets', JSON.stringify(cloudAssets));
        localStorage.setItem(LOCAL_SYNC_STORAGE.LAST_PROCESSED_TS, String(meta.resyncAssetsAt));
        if (this.onDataChangedCallback) {
          this.onDataChangedCallback();
        }
        return;
      }

      const recentChanges = Array.isArray(meta.recentChanges) ? meta.recentChanges : [];
      if (recentChanges.length === 0) return;

      const pendingChanges = recentChanges.filter((c) => c.timestamp > lastProcessedTs);
      if (pendingChanges.length === 0) return;

      const oldestBufferedTs = recentChanges[0]?.timestamp || 0;
      if (lastProcessedTs > 0 && lastProcessedTs < oldestBufferedTs) {
        await this.pullAllCloudDataToLocal();
        return;
      }

      let dataModified = false;
      let highestTs = lastProcessedTs;

      for (const change of pendingChanges) {
        highestTs = Math.max(highestTs, change.timestamp);

        if (change.col === 'assets') {
          dataModified = (await this.applyAssetDelta(change)) || dataModified;
        } else if (change.col === 'tickets') {
          dataModified = (await this.applyTicketDelta(change)) || dataModified;
        } else if (change.col === 'periodic_records') {
          dataModified = (await this.applyPeriodicDelta(change)) || dataModified;
        } else if (change.col === 'audit_sessions') {
          dataModified = (await this.applyAuditDelta(change)) || dataModified;
        } else if (change.col === 'users') {
          dataModified = (await this.applyUserDelta(change)) || dataModified;
        } else if (change.col === 'settings' && change.id === 'categories') {
          dataModified = (await this.applyCategoriesDelta()) || dataModified;
        } else if (change.col === 'settings' && change.id === 'branding') {
          dataModified = (await this.applyBrandingDelta()) || dataModified;
        } else if (change.col === 'surgical_sets') {
          dataModified = (await this.applySurgicalSetDelta(change)) || dataModified;
        } else if (change.col === 'surgical_instruments') {
          dataModified = (await this.applySurgicalInstrumentDelta(change)) || dataModified;
        }
      }

      localStorage.setItem(LOCAL_SYNC_STORAGE.LAST_PROCESSED_TS, String(highestTs || Date.now()));

      if (dataModified && this.onDataChangedCallback) {
        this.onDataChangedCallback();
      }
    } catch (err) {
      this.handleSyncError('delta processing', err);
    }
  }

  private static async applyAssetDelta(change: RecentChange): Promise<boolean> {
    try {
      const assetsStr = localStorage.getItem('asset_mgmt_assets');
      const assets: Asset[] = assetsStr ? JSON.parse(assetsStr) : [];

      if (change.action === 'delete') {
        const filtered = assets.filter((a) => a.id !== change.id && a.customId !== change.id);
        localStorage.setItem('asset_mgmt_assets', JSON.stringify(filtered));
        return true;
      } else {
        const snap = await getDoc(doc(db, 'assets', change.id));
        if (snap.exists()) {
          const remoteAsset = snap.data() as Asset;
          const idx = assets.findIndex((a) => a.id === change.id || a.customId === remoteAsset.customId);
          if (idx !== -1) {
            assets[idx] = remoteAsset;
          } else {
            assets.unshift(remoteAsset);
          }
          localStorage.setItem('asset_mgmt_assets', JSON.stringify(assets));
          return true;
        }
      }
    } catch (err) {
      this.handleSyncError('applyAssetDelta', err);
    }
    return false;
  }

  private static async applyTicketDelta(change: RecentChange): Promise<boolean> {
    try {
      const ticketsStr = localStorage.getItem('asset_mgmt_tickets');
      const tickets: MaintenanceTicket[] = ticketsStr ? JSON.parse(ticketsStr) : [];

      if (change.action === 'delete') {
        const filtered = tickets.filter((t) => t.id !== change.id && t.ticketNumber !== change.id);
        localStorage.setItem('asset_mgmt_tickets', JSON.stringify(filtered));
        return true;
      } else {
        const snap = await getDoc(doc(db, 'tickets', change.id));
        if (snap.exists()) {
          const remoteTicket = snap.data() as MaintenanceTicket;
          const idx = tickets.findIndex((t) => t.id === change.id || t.ticketNumber === remoteTicket.ticketNumber);
          if (idx !== -1) {
            tickets[idx] = remoteTicket;
          } else {
            tickets.unshift(remoteTicket);
          }
          localStorage.setItem('asset_mgmt_tickets', JSON.stringify(tickets));
          return true;
        }
      }
    } catch (err) {
      this.handleSyncError('applyTicketDelta', err);
    }
    return false;
  }

  private static async applyPeriodicDelta(change: RecentChange): Promise<boolean> {
    try {
      const recsStr = localStorage.getItem('asset_mgmt_periodic');
      const recs: PeriodicMaintenanceRecord[] = recsStr ? JSON.parse(recsStr) : [];

      if (change.action === 'delete') {
        const filtered = recs.filter((r) => r.id !== change.id);
        localStorage.setItem('asset_mgmt_periodic', JSON.stringify(filtered));
        return true;
      } else {
        const snap = await getDoc(doc(db, 'periodic_records', change.id));
        if (snap.exists()) {
          const remoteRecord = snap.data() as PeriodicMaintenanceRecord;
          const idx = recs.findIndex((r) => r.id === change.id);
          if (idx !== -1) {
            recs[idx] = remoteRecord;
          } else {
            recs.unshift(remoteRecord);
          }
          localStorage.setItem('asset_mgmt_periodic', JSON.stringify(recs));
          return true;
        }
      }
    } catch (err) {
      this.handleSyncError('applyPeriodicDelta', err);
    }
    return false;
  }

  private static async applyAuditDelta(change: RecentChange): Promise<boolean> {
    try {
      const auditsStr = localStorage.getItem('asset_mgmt_audit_sessions');
      const audits: AuditSession[] = auditsStr ? JSON.parse(auditsStr) : [];

      if (change.action === 'delete') {
        const filtered = audits.filter((a) => a.id !== change.id && a.sessionNumber !== change.id);
        localStorage.setItem('asset_mgmt_audit_sessions', JSON.stringify(filtered));
        return true;
      } else {
        const snap = await getDoc(doc(db, 'audit_sessions', change.id));
        if (snap.exists()) {
          const remoteAudit = snap.data() as AuditSession;
          const idx = audits.findIndex((a) => a.id === change.id || a.sessionNumber === remoteAudit.sessionNumber);
          if (idx !== -1) {
            audits[idx] = remoteAudit;
          } else {
            audits.unshift(remoteAudit);
          }
          localStorage.setItem('asset_mgmt_audit_sessions', JSON.stringify(audits));
          return true;
        }
      }
    } catch (err) {
      this.handleSyncError('applyAuditDelta', err);
    }
    return false;
  }

  private static async applyUserDelta(change: RecentChange): Promise<boolean> {
    try {
      const usersStr = localStorage.getItem('asset_mgmt_users');
      const users: User[] = usersStr ? JSON.parse(usersStr) : [];
      const currentUserStr = localStorage.getItem('asset_mgmt_current_user');
      let activeSessionUser: User | null = null;
      try {
        activeSessionUser = currentUserStr ? JSON.parse(currentUserStr) : null;
      } catch {
        activeSessionUser = null;
      }

      if (change.action === 'delete') {
        const filtered = users.filter((u) => u.id !== change.id);
        localStorage.setItem('asset_mgmt_users', JSON.stringify(filtered));
        if (activeSessionUser && activeSessionUser.id === change.id) {
          StorageService.setSessionRevokedReason('تم حذف هذا الحساب من النظام، يرجى مراجعة مسؤول النظام');
          localStorage.setItem('asset_mgmt_current_user', 'null');
        }
        return true;
      } else {
        const snap = await getDoc(doc(db, 'users', change.id));
        if (snap.exists()) {
          const remoteUser: User = {
            ...(snap.data() as User),
            syncedAt: (snap.data() as User).syncedAt || (snap.data() as User).updatedAt || new Date().toISOString(),
          };
          const idx = users.findIndex((u) => u.id === change.id);
          if (idx !== -1) {
            users[idx] = remoteUser;
          } else {
            users.push(remoteUser);
          }
          localStorage.setItem('asset_mgmt_users', JSON.stringify(users));

          if (
            activeSessionUser &&
            (activeSessionUser.id === remoteUser.id ||
              activeSessionUser.username.toLowerCase() === remoteUser.username.toLowerCase())
          ) {
            if (remoteUser.isActive === false) {
              StorageService.setSessionRevokedReason('تم تعطيل هذا الحساب، يرجى مراجعة مسؤول النظام (الأدمن)');
              localStorage.setItem('asset_mgmt_current_user', 'null');
            } else {
              localStorage.setItem('asset_mgmt_current_user', JSON.stringify(remoteUser));
            }
          }
          return true;
        }
      }
    } catch (err) {
      this.handleSyncError('applyUserDelta', err);
    }
    return false;
  }

  /**
   * Monitors the currently logged-in user's Firestore document in real time.
   * Immediately revokes the session if an administrator disables or deletes the account.
   */
  static watchCurrentUser(
    userId: string,
    onRevoked: (reason: string) => void,
    onUpdated?: (user: User) => void
  ): () => void {
    if (this.currentUserUnsubscriber) {
      this.currentUserUnsubscriber();
      this.currentUserUnsubscriber = null;
    }

    if (!userId) return () => {};

    try {
      const userDocRef = doc(db, 'users', userId);
      const unsub = onSnapshot(
        userDocRef,
        (snapshot) => {
          const isFromCache = snapshot.metadata?.fromCache ?? false;
          const localUsersStr = localStorage.getItem('asset_mgmt_users');
          let localUsers: User[] = [];
          try {
            localUsers = localUsersStr ? JSON.parse(localUsersStr) : [];
          } catch {
            localUsers = [];
          }
          const localRecord = localUsers.find((u) => u.id === userId);

          if (snapshot.exists()) {
            const raw = snapshot.data() as User;
            const remoteUser: User = {
              ...raw,
              syncedAt: raw.syncedAt || raw.updatedAt || new Date().toISOString(),
            };
            const idx = localUsers.findIndex((u) => u.id === remoteUser.id);
            if (idx !== -1) {
              localUsers[idx] = remoteUser;
            } else {
              localUsers.push(remoteUser);
            }
            localStorage.setItem('asset_mgmt_users', JSON.stringify(localUsers));

            if (remoteUser.isActive === false) {
              const reason = 'تم تعطيل هذا الحساب، يرجى مراجعة مسؤول النظام (الأدمن)';
              StorageService.setSessionRevokedReason(reason);
              localStorage.setItem('asset_mgmt_current_user', 'null');
              onRevoked(reason);
              return;
            }

            localStorage.setItem('asset_mgmt_current_user', JSON.stringify(remoteUser));
            if (onUpdated) {
              onUpdated(remoteUser);
            }
          } else if (!isFromCache) {
            const isDefaultAdmin =
              userId === 'user-admin-1' ||
              localRecord?.username?.trim().toLowerCase() === 'admin';
            // Only revoke on missing Firestore doc when this account was already synced
            // (so newly created offline local accounts aren't falsely invalidated before syncing)
            if (!isDefaultAdmin && localRecord?.syncedAt) {
              const reason = 'تم حذف هذا الحساب من النظام، يرجى مراجعة مسؤول النظام';
              const remaining = localUsers.filter((u) => u.id !== userId);
              localStorage.setItem('asset_mgmt_users', JSON.stringify(remaining));
              StorageService.setSessionRevokedReason(reason);
              localStorage.setItem('asset_mgmt_current_user', 'null');
              onRevoked(reason);
            }
          }
        },
        (error) => {
          this.handleSyncError('watchCurrentUser', error);
        }
      );

      this.currentUserUnsubscriber = unsub;
      return () => {
        unsub();
        if (this.currentUserUnsubscriber === unsub) {
          this.currentUserUnsubscriber = null;
        }
      };
    } catch (err) {
      this.handleSyncError('watchCurrentUser setup', err);
      return () => {};
    }
  }

  private static async applyCategoriesDelta(): Promise<boolean> {
    try {
      const snap = await getDoc(doc(db, 'settings', 'categories'));
      if (snap.exists()) {
        const data = snap.data();
        if (Array.isArray(data?.list)) {
          localStorage.setItem('asset_mgmt_periodic_categories', JSON.stringify(data.list));
          return true;
        }
      }
    } catch (err) {
      this.handleSyncError('applyCategoriesDelta', err);
    }
    return false;
  }

  private static async applyBrandingDelta(): Promise<boolean> {
    const res = await this.syncSystemSettingsFromCloud();
    return res.success && res.updated;
  }

  private static async applySurgicalSetDelta(change: RecentChange): Promise<boolean> {
    try {
      const setsStr = localStorage.getItem('asset_mgmt_surgical_sets');
      const sets: SurgicalSet[] = setsStr ? JSON.parse(setsStr) : [];

      if (change.action === 'delete') {
        const filtered = sets.filter((s) => s.id !== change.id);
        localStorage.setItem('asset_mgmt_surgical_sets', JSON.stringify(filtered));
        return true;
      } else {
        const snap = await getDoc(doc(db, 'surgical_sets', change.id));
        if (snap.exists()) {
          const remoteSet = snap.data() as SurgicalSet;
          const idx = sets.findIndex((s) => s.id === change.id);
          if (idx !== -1) {
            sets[idx] = remoteSet;
          } else {
            sets.unshift(remoteSet);
          }
          localStorage.setItem('asset_mgmt_surgical_sets', JSON.stringify(sets));
          return true;
        }
      }
    } catch (err) {
      this.handleSyncError('applySurgicalSetDelta', err);
    }
    return false;
  }

  private static async applySurgicalInstrumentDelta(change: RecentChange): Promise<boolean> {
    try {
      const instStr = localStorage.getItem('asset_mgmt_surgical_instruments');
      const insts: SurgicalInstrument[] = instStr ? JSON.parse(instStr) : [];

      if (change.action === 'delete') {
        const filtered = insts.filter((i) => i.id !== change.id);
        localStorage.setItem('asset_mgmt_surgical_instruments', JSON.stringify(filtered));
        return true;
      } else {
        const snap = await getDoc(doc(db, 'surgical_instruments', change.id));
        if (snap.exists()) {
          const remoteInst = snap.data() as SurgicalInstrument;
          const idx = insts.findIndex((i) => i.id === change.id);
          if (idx !== -1) {
            insts[idx] = remoteInst;
          } else {
            insts.unshift(remoteInst);
          }
          localStorage.setItem('asset_mgmt_surgical_instruments', JSON.stringify(insts));
          return true;
        }
      }
    } catch (err) {
      this.handleSyncError('applySurgicalInstrumentDelta', err);
    }
    return false;
  }

  private static async emitSyncChange(change: RecentChange): Promise<void> {
    try {
      const metaRef = doc(db, 'settings', 'sync_meta');
      const snap = await getDoc(metaRef);
      let currentChanges: RecentChange[] = [];

      if (snap.exists()) {
        const meta = snap.data() as SyncMetaDoc;
        currentChanges = Array.isArray(meta.recentChanges) ? meta.recentChanges : [];
      }

      currentChanges.push(change);
      if (currentChanges.length > 30) {
        currentChanges = currentChanges.slice(-30);
      }

      await setDoc(
        metaRef,
        {
          version: Date.now(),
          lastUpdated: new Date().toISOString(),
          recentChanges: currentChanges,
        },
        { merge: true }
      );
    } catch (err) {
      this.handleSyncError('emitSyncChange', err);
    }
  }

  // Individual Sync Operations
  static async syncAsset(asset: Asset): Promise<boolean> {
    try {
      const now = new Date().toISOString();
      const updatedAsset: Asset = { ...asset, syncedAt: now };

      // Ensure large raw images are stored safely
      if (updatedAsset.imageUrl && (updatedAsset.imageUrl.startsWith('data:') || updatedAsset.imageUrl.length > 500)) {
        await saveImageToDB(updatedAsset.customId, updatedAsset.imageUrl);
        updatedAsset.imageUrl = `idb://${updatedAsset.customId}`;
      }

      const docRef = doc(db, 'assets', asset.id);
      await setDoc(docRef, cleanForFirestore(updatedAsset), { merge: true });
      await this.emitSyncChange({
        col: 'assets',
        id: asset.id,
        action: 'set',
        timestamp: Date.now(),
      });
      return true;
    } catch (err) {
      this.handleSyncError('syncAsset', err);
      return false;
    }
  }

  static async deleteAsset(assetId: string): Promise<void> {
    try {
      await deleteDoc(doc(db, 'assets', assetId));
      await this.emitSyncChange({
        col: 'assets',
        id: assetId,
        action: 'delete',
        timestamp: Date.now(),
      });
    } catch (err) {
      this.handleSyncError('deleteAsset', err);
    }
  }

  static async deleteAssetsBatch(
    assetIds: string[]
  ): Promise<{ success: boolean; deletedCount: number; message?: string }> {
    if (!assetIds || assetIds.length === 0) {
      return { success: true, deletedCount: 0 };
    }
    try {
      const CHUNK = 400;
      for (let i = 0; i < assetIds.length; i += CHUNK) {
        const batch = writeBatch(db);
        assetIds.slice(i, i + CHUNK).forEach((id) => {
          batch.delete(doc(db, 'assets', id));
        });
        await withTimeout(
          batch.commit(),
          25000,
          'انتهت مهلة الاتصال بالسحابة أثناء حذف الأجهزة. تحقق من الإنترنت وحاول مجدداً.'
        );
      }

      const nowTs = Date.now();
      await withTimeout(
        setDoc(
          doc(db, 'settings', 'sync_meta'),
          {
            version: nowTs,
            lastUpdated: new Date(nowTs).toISOString(),
            resyncAssetsAt: nowTs,
          },
          { merge: true }
        ),
        15000,
        'انتهت مهلة تحديث حالة المزامنة في السحابة.'
      );

      this.backendUnavailable = false;
      this.quotaExceeded = false;
      this.notifyStatusChange();
      return { success: true, deletedCount: assetIds.length };
    } catch (err: any) {
      this.handleSyncError('deleteAssetsBatch', err);
      return {
        success: false,
        deletedCount: 0,
        message: err?.message || 'تعذر حذف الأجهزة من السحابة',
      };
    }
  }

  static async syncTicket(ticket: MaintenanceTicket): Promise<boolean> {
    try {
      const now = new Date().toISOString();
      const updatedTicket: MaintenanceTicket = { ...ticket, syncedAt: now };
      const docRef = doc(db, 'tickets', ticket.id);
      await setDoc(docRef, cleanForFirestore(updatedTicket), { merge: true });
      await this.emitSyncChange({
        col: 'tickets',
        id: ticket.id,
        action: 'set',
        timestamp: Date.now(),
      });
      return true;
    } catch (err) {
      this.handleSyncError('syncTicket', err);
      return false;
    }
  }

  static async deleteTicket(ticketId: string): Promise<void> {
    try {
      await deleteDoc(doc(db, 'tickets', ticketId));
      await this.emitSyncChange({
        col: 'tickets',
        id: ticketId,
        action: 'delete',
        timestamp: Date.now(),
      });
    } catch (err) {
      this.handleSyncError('deleteTicket', err);
    }
  }

  static async syncPeriodicRecord(record: PeriodicMaintenanceRecord): Promise<boolean> {
    try {
      const now = new Date().toISOString();
      const updated: PeriodicMaintenanceRecord = { ...record, syncedAt: now };
      const docRef = doc(db, 'periodic_records', record.id);
      await setDoc(docRef, cleanForFirestore(updated), { merge: true });
      await this.emitSyncChange({
        col: 'periodic_records',
        id: record.id,
        action: 'set',
        timestamp: Date.now(),
      });
      return true;
    } catch (err) {
      this.handleSyncError('syncPeriodicRecord', err);
      return false;
    }
  }

  static async deletePeriodicRecord(recordId: string): Promise<void> {
    try {
      await deleteDoc(doc(db, 'periodic_records', recordId));
      await this.emitSyncChange({
        col: 'periodic_records',
        id: recordId,
        action: 'delete',
        timestamp: Date.now(),
      });
    } catch (err) {
      this.handleSyncError('deletePeriodicRecord', err);
    }
  }

  static async syncAuditSession(session: AuditSession): Promise<boolean> {
    try {
      const now = new Date().toISOString();
      const updated: AuditSession = { ...session, syncedAt: now };
      const docRef = doc(db, 'audit_sessions', session.id);
      await setDoc(docRef, cleanForFirestore(updated), { merge: true });
      await this.emitSyncChange({
        col: 'audit_sessions',
        id: session.id,
        action: 'set',
        timestamp: Date.now(),
      });
      return true;
    } catch (err) {
      this.handleSyncError('syncAuditSession', err);
      return false;
    }
  }

  static async deleteAuditSession(sessionId: string): Promise<void> {
    try {
      await deleteDoc(doc(db, 'audit_sessions', sessionId));
      await this.emitSyncChange({
        col: 'audit_sessions',
        id: sessionId,
        action: 'delete',
        timestamp: Date.now(),
      });
    } catch (err) {
      this.handleSyncError('deleteAuditSession', err);
    }
  }

  static async syncUser(user: User): Promise<boolean> {
    try {
      const now = new Date().toISOString();
      const updatedUser: User = { ...user, syncedAt: now };
      const docRef = doc(db, 'users', user.id);
      await setDoc(docRef, cleanForFirestore(updatedUser), { merge: true });

      try {
        const usersStr = localStorage.getItem('asset_mgmt_users');
        if (usersStr) {
          const users: User[] = JSON.parse(usersStr);
          const idx = users.findIndex((u) => u.id === user.id);
          if (idx !== -1) {
            users[idx] = { ...users[idx], syncedAt: now };
            localStorage.setItem('asset_mgmt_users', JSON.stringify(users));
          }
        }
      } catch {}

      await this.emitSyncChange({
        col: 'users',
        id: user.id,
        action: 'set',
        timestamp: Date.now(),
      });
      return true;
    } catch (err) {
      this.handleSyncError('syncUser', err);
      return false;
    }
  }

  /**
   * Pulls and merges all user accounts from Firestore into local storage.
   * Ensures users created on any device can log in immediately on any other device.
   */
  static async syncUsersFromCloud(): Promise<{
    success: boolean;
    count: number;
    updatedCount: number;
    message: string;
  }> {
    try {
      const usersSnap = await getDocs(collection(db, 'users'));
      const remoteUsers: User[] = [];
      usersSnap.forEach((d) => {
        const data = d.data() as User;
        if (data && data.username) {
          remoteUsers.push({
            ...data,
            syncedAt: data.syncedAt || data.updatedAt || new Date().toISOString(),
          });
        }
      });

      const localStr = localStorage.getItem('asset_mgmt_users');
      const localUsers: User[] = localStr ? JSON.parse(localStr) : [];

      if (remoteUsers.length === 0) {
        return {
          success: true,
          count: localUsers.length,
          updatedCount: 0,
          message: 'لا توجد حسابات مستخدمين مرفوعة في السحابة بعد.',
        };
      }

      const mergedMap = new Map<string, User>();
      const seenUsernames = new Set<string>();
      let updatedCount = 0;

      // Remote users take precedence
      remoteUsers.forEach((ru) => {
        const unameKey = ru.username.trim().toLowerCase();
        const existingLocal = localUsers.find(
          (lu) => lu.id === ru.id || lu.username.trim().toLowerCase() === unameKey
        );
        if (
          !existingLocal ||
          existingLocal.password !== ru.password ||
          existingLocal.role !== ru.role ||
          existingLocal.isActive !== ru.isActive ||
          existingLocal.fullName !== ru.fullName ||
          existingLocal.assignedDepartment !== ru.assignedDepartment
        ) {
          updatedCount++;
        }
        mergedMap.set(ru.id, ru);
        seenUsernames.add(unameKey);
      });

      // Preserve unsynced local-only users (created offline) and ensure default Admin is never lost
      localUsers.forEach((lu) => {
        const unameKey = lu.username.trim().toLowerCase();
        const isDefaultAdmin = lu.id === 'user-admin-1' || unameKey === 'admin';
        if (!mergedMap.has(lu.id) && !seenUsernames.has(unameKey)) {
          if (!lu.syncedAt || isDefaultAdmin) {
            mergedMap.set(lu.id, lu);
            seenUsernames.add(unameKey);
          }
        }
      });

      const mergedUsers = Array.from(mergedMap.values());
      localStorage.setItem('asset_mgmt_users', JSON.stringify(mergedUsers));

      // Check if currently logged-in user was disabled or deleted in cloud
      try {
        const curStr = localStorage.getItem('asset_mgmt_current_user');
        const curUser: User | null = curStr ? JSON.parse(curStr) : null;
        if (curUser && curUser.username) {
          const matched = mergedUsers.find(
            (u) => u.id === curUser.id || u.username.toLowerCase() === curUser.username.toLowerCase()
          );
          if (!matched) {
            StorageService.setSessionRevokedReason('تم حذف هذا الحساب من النظام، يرجى مراجعة مسؤول النظام');
            localStorage.setItem('asset_mgmt_current_user', 'null');
            updatedCount++;
          } else if (matched.isActive === false) {
            StorageService.setSessionRevokedReason('تم تعطيل هذا الحساب، يرجى مراجعة مسؤول النظام (الأدمن)');
            localStorage.setItem('asset_mgmt_current_user', 'null');
            updatedCount++;
          }
        }
      } catch {}

      this.backendUnavailable = false;
      this.quotaExceeded = false;
      this.notifyStatusChange();

      if (updatedCount > 0 && this.onDataChangedCallback) {
        this.onDataChangedCallback();
      }

      return {
        success: true,
        count: mergedUsers.length,
        updatedCount,
        message: `تمت مزامنة (${mergedUsers.length}) حساب مستخدم من السحابة بنجاح.`,
      };
    } catch (err: any) {
      this.handleSyncError('syncUsersFromCloud', err);
      return {
        success: false,
        count: 0,
        updatedCount: 0,
        message: `فشل مزامنة المستخدمين من السحابة: ${err?.message || 'تحقق من الاتصال وصلاحيات فايربيس'}`,
      };
    }
  }

  static async deleteUser(userId: string): Promise<void> {
    try {
      await deleteDoc(doc(db, 'users', userId));
      await this.emitSyncChange({
        col: 'users',
        id: userId,
        action: 'delete',
        timestamp: Date.now(),
      });
    } catch (err) {
      this.handleSyncError('deleteUser', err);
    }
  }

  static async syncCategories(categories: string[]): Promise<void> {
    try {
      const docRef = doc(db, 'settings', 'categories');
      await setDoc(docRef, { list: categories, updatedAt: new Date().toISOString() });
      await this.emitSyncChange({
        col: 'settings',
        id: 'categories',
        action: 'set',
        timestamp: Date.now(),
      });
    } catch (err) {
      this.handleSyncError('syncCategories', err);
    }
  }

  static async syncSystemSettings(settings: SystemSettings): Promise<{ success: boolean; message: string }> {
    try {
      const payload: SystemSettings = {
        ...settings,
        updatedAt: new Date().toISOString(),
      };
      const docRef = doc(db, 'settings', 'branding');
      await setDoc(docRef, cleanForFirestore(payload), { merge: true });
      await this.emitSyncChange({
        col: 'settings',
        id: 'branding',
        action: 'set',
        timestamp: Date.now(),
      });
      return {
        success: true,
        message: 'تم حفظ إعدادات الصفحة والهوية والخط ومزامنتها مع السحابة بنجاح.',
      };
    } catch (err: any) {
      this.handleSyncError('syncSystemSettings', err);
      return {
        success: false,
        message: `تم الحفظ محلياً، ولكن تعذرت المزامنة السحابية: ${err?.message || 'تحقق من الاتصال'}`,
      };
    }
  }

  static async syncSystemSettingsFromCloud(): Promise<{ success: boolean; updated: boolean; message: string }> {
    try {
      const snap = await getDoc(doc(db, 'settings', 'branding'));
      if (!snap.exists()) {
        return {
          success: true,
          updated: false,
          message: 'لا توجد إعدادات هوية وتخصيص مرفوعة على السحابة بعد.',
        };
      }
      const remote = snap.data() as SystemSettings;
      SystemSettingsService.saveSettingsLocal(remote);
      return {
        success: true,
        updated: true,
        message: 'تم جلب وتطبيق إعدادات الصفحة والهوية من السحابة بنجاح.',
      };
    } catch (err: any) {
      this.handleSyncError('syncSystemSettingsFromCloud', err);
      return {
        success: false,
        updated: false,
        message: `فشل جلب إعدادات الصفحة من السحابة: ${err?.message || 'خطأ في الاتصال'}`,
      };
    }
  }

  static async syncSurgicalSet(set: SurgicalSet): Promise<boolean> {
    try {
      const now = new Date().toISOString();
      const updated: SurgicalSet = { ...set, syncedAt: now };
      const docRef = doc(db, 'surgical_sets', set.id);
      await setDoc(docRef, cleanForFirestore(updated), { merge: true });
      await this.emitSyncChange({
        col: 'surgical_sets',
        id: set.id,
        action: 'set',
        timestamp: Date.now(),
      });
      return true;
    } catch (err) {
      this.handleSyncError('syncSurgicalSet', err);
      return false;
    }
  }

  static async deleteSurgicalSet(setId: string): Promise<void> {
    try {
      await deleteDoc(doc(db, 'surgical_sets', setId));
      await this.emitSyncChange({
        col: 'surgical_sets',
        id: setId,
        action: 'delete',
        timestamp: Date.now(),
      });
    } catch (err) {
      this.handleSyncError('deleteSurgicalSet', err);
    }
  }

  static async syncSurgicalInstrument(instrument: SurgicalInstrument): Promise<boolean> {
    try {
      const now = new Date().toISOString();
      const updated: SurgicalInstrument = { ...instrument, syncedAt: now };
      const docRef = doc(db, 'surgical_instruments', instrument.id);
      await setDoc(docRef, cleanForFirestore(updated), { merge: true });
      await this.emitSyncChange({
        col: 'surgical_instruments',
        id: instrument.id,
        action: 'set',
        timestamp: Date.now(),
      });
      return true;
    } catch (err) {
      this.handleSyncError('syncSurgicalInstrument', err);
      return false;
    }
  }

  static async deleteSurgicalInstrument(instrumentId: string): Promise<void> {
    try {
      await deleteDoc(doc(db, 'surgical_instruments', instrumentId));
      await this.emitSyncChange({
        col: 'surgical_instruments',
        id: instrumentId,
        action: 'delete',
        timestamp: Date.now(),
      });
    } catch (err) {
      this.handleSyncError('deleteSurgicalInstrument', err);
    }
  }

  /**
   * Pushes ONLY modified or new records to the user's Firestore
   */
  static async pushAllLocalDataToFirestore(): Promise<{ success: boolean; message: string }> {
    if (this.isSyncing) return { success: false, message: 'المزامنة جارية بالفعل...' };
    this.isSyncing = true;

    try {
      const assetsStr = localStorage.getItem('asset_mgmt_assets');
      const ticketsStr = localStorage.getItem('asset_mgmt_tickets');
      const periodicStr = localStorage.getItem('asset_mgmt_periodic');
      const auditsStr = localStorage.getItem('asset_mgmt_audit_sessions');
      const usersStr = localStorage.getItem('asset_mgmt_users');
      const catStr = localStorage.getItem('asset_mgmt_periodic_categories');
      const setsStr = localStorage.getItem('asset_mgmt_surgical_sets');
      const instStr = localStorage.getItem('asset_mgmt_surgical_instruments');

      const assets: Asset[] = assetsStr ? JSON.parse(assetsStr) : [];
      const tickets: MaintenanceTicket[] = ticketsStr ? JSON.parse(ticketsStr) : [];
      const periodic: PeriodicMaintenanceRecord[] = periodicStr ? JSON.parse(periodicStr) : [];
      const audits: AuditSession[] = auditsStr ? JSON.parse(auditsStr) : [];
      const users: User[] = usersStr ? JSON.parse(usersStr) : [];
      const categories: string[] = catStr ? JSON.parse(catStr) : [];
      const sets: SurgicalSet[] = setsStr ? JSON.parse(setsStr) : [];
      const instruments: SurgicalInstrument[] = instStr ? JSON.parse(instStr) : [];

      const isModified = (item: { updatedAt?: string; syncedAt?: string }) => {
        if (!item.syncedAt) return true;
        if (!item.updatedAt) return false;
        return new Date(item.updatedAt).getTime() > new Date(item.syncedAt).getTime();
      };

      // Filter ONLY newly added or modified items
      const modifiedAssets = assets.filter(isModified);
      const modifiedTickets = tickets.filter(isModified);
      const modifiedPeriodic = periodic.filter(isModified);
      const modifiedAudits = audits.filter(isModified);
      const modifiedSets = sets.filter(isModified);
      const modifiedInstruments = instruments.filter(isModified);
      const modifiedUsers = users.filter(isModified);

      const totalModified =
        modifiedAssets.length +
        modifiedTickets.length +
        modifiedPeriodic.length +
        modifiedAudits.length +
        modifiedSets.length +
        modifiedInstruments.length +
        modifiedUsers.length;

      // If nothing was modified, return immediately without redundant network writes!
      if (totalModified === 0) {
        return {
          success: true,
          message: `كافة البيانات متطابقة ومحدثة مع السحابة (تم فحص ${assets.length} أصل و ${tickets.length} بلاغ صيانة و ${users.length} مستخدم، ولا توجد أي إضافات أو تعديلات جديدة للرفع).`,
        };
      }

      const now = new Date().toISOString();

      // 0. Modified Users
      if (modifiedUsers.length > 0) {
        for (let i = 0; i < modifiedUsers.length; i += 200) {
          const batch = writeBatch(db);
          const chunk = modifiedUsers.slice(i, i + 200);
          chunk.forEach((u) => {
            u.syncedAt = now;
            const ref = doc(db, 'users', u.id);
            batch.set(ref, cleanForFirestore(u), { merge: true });
          });
          await batch.commit();
        }
        localStorage.setItem('asset_mgmt_users', JSON.stringify(users));
      }

      // 1. Modified Assets
      if (modifiedAssets.length > 0) {
        for (let i = 0; i < modifiedAssets.length; i += 200) {
          const batch = writeBatch(db);
          const chunk = modifiedAssets.slice(i, i + 200);
          chunk.forEach((asset) => {
            asset.syncedAt = now;
            const safeAsset = { ...asset };
            if (safeAsset.imageUrl && (safeAsset.imageUrl.startsWith('data:') || safeAsset.imageUrl.length > 500)) {
              safeAsset.imageUrl = `idb://${safeAsset.customId}`;
            }
            const ref = doc(db, 'assets', asset.id);
            batch.set(ref, cleanForFirestore(safeAsset), { merge: true });
          });
          await batch.commit();
        }
        localStorage.setItem('asset_mgmt_assets', JSON.stringify(assets));
      }

      // 2. Modified Tickets
      if (modifiedTickets.length > 0) {
        for (let i = 0; i < modifiedTickets.length; i += 200) {
          const batch = writeBatch(db);
          const chunk = modifiedTickets.slice(i, i + 200);
          chunk.forEach((ticket) => {
            ticket.syncedAt = now;
            const ref = doc(db, 'tickets', ticket.id);
            batch.set(ref, cleanForFirestore(ticket), { merge: true });
          });
          await batch.commit();
        }
        localStorage.setItem('asset_mgmt_tickets', JSON.stringify(tickets));
      }

      // 3. Modified Periodic
      if (modifiedPeriodic.length > 0) {
        for (let i = 0; i < modifiedPeriodic.length; i += 200) {
          const batch = writeBatch(db);
          const chunk = modifiedPeriodic.slice(i, i + 200);
          chunk.forEach((p) => {
            p.syncedAt = now;
            const ref = doc(db, 'periodic_records', p.id);
            batch.set(ref, cleanForFirestore(p), { merge: true });
          });
          await batch.commit();
        }
        localStorage.setItem('asset_mgmt_periodic', JSON.stringify(periodic));
      }

      // 4. Modified Audits
      if (modifiedAudits.length > 0) {
        for (let i = 0; i < modifiedAudits.length; i += 200) {
          const batch = writeBatch(db);
          const chunk = modifiedAudits.slice(i, i + 200);
          chunk.forEach((a) => {
            a.syncedAt = now;
            const ref = doc(db, 'audit_sessions', a.id);
            batch.set(ref, cleanForFirestore(a), { merge: true });
          });
          await batch.commit();
        }
        localStorage.setItem('asset_mgmt_audit_sessions', JSON.stringify(audits));
      }

      // 5. Modified Sets
      if (modifiedSets.length > 0) {
        for (let i = 0; i < modifiedSets.length; i += 200) {
          const batch = writeBatch(db);
          const chunk = modifiedSets.slice(i, i + 200);
          chunk.forEach((s) => {
            s.syncedAt = now;
            const ref = doc(db, 'surgical_sets', s.id);
            batch.set(ref, cleanForFirestore(s), { merge: true });
          });
          await batch.commit();
        }
        localStorage.setItem('asset_mgmt_surgical_sets', JSON.stringify(sets));
      }

      // 6. Modified Instruments
      if (modifiedInstruments.length > 0) {
        for (let i = 0; i < modifiedInstruments.length; i += 200) {
          const batch = writeBatch(db);
          const chunk = modifiedInstruments.slice(i, i + 200);
          chunk.forEach((inst) => {
            inst.syncedAt = now;
            const ref = doc(db, 'surgical_instruments', inst.id);
            batch.set(ref, cleanForFirestore(inst), { merge: true });
          });
          await batch.commit();
        }
        localStorage.setItem('asset_mgmt_surgical_instruments', JSON.stringify(instruments));
      }

      // Update sync_meta pulse
      await setDoc(
        doc(db, 'settings', 'sync_meta'),
        {
          version: Date.now(),
          lastUpdated: now,
          assetsCount: assets.length,
          ticketsCount: tickets.length,
          recentChanges: [
            {
              col: 'assets',
              id: 'incremental_push',
              action: 'set',
              timestamp: Date.now(),
            },
          ],
        },
        { merge: true }
      );

      this.backendUnavailable = false;
      this.quotaExceeded = false;
      this.notifyStatusChange();

      return {
        success: true,
        message: `تم فحص كافة السجلات بنجاح، ورفع (${modifiedAssets.length} أصل، ${modifiedTickets.length} بلاغ صيانة، ${modifiedUsers.length} مستخدم، ${totalModified} تعديل إجمالي) تم إضافتها أو تعديلها حديثاً فقط.`,
      };
    } catch (err: any) {
      this.handleSyncError('pushAllLocalData', err);
      return { success: false, message: `فشل الرفع السحابي: ${err?.message || 'خطأ غير متوقع'}` };
    } finally {
      this.isSyncing = false;
    }
  }

  /**
   * Pulls ONLY updated or new collections from Firestore into local storage
   */
  static async pullAllCloudDataToLocal(): Promise<{ success: boolean; message: string }> {
    try {
      console.log('[Firestore]: Checking for cloud updates...');
      const pullNow = new Date().toISOString();
      const lastPullIso = localStorage.getItem('last_cloud_pull_iso');

      let updatedCount = 0;

      // 1. Users (ALWAYS sync first so new user accounts work immediately on any device)
      const usersSyncRes = await this.syncUsersFromCloud();
      if (!usersSyncRes.success) {
        throw new Error(usersSyncRes.message);
      }
      updatedCount += usersSyncRes.updatedCount;

      // 2. Assets
      const assetsStr = localStorage.getItem('asset_mgmt_assets');
      const localAssets: Asset[] = assetsStr ? JSON.parse(assetsStr) : [];
      const assetsRef = collection(db, 'assets');
      const assetsSnap =
        lastPullIso && localAssets.length > 0
          ? await getDocs(query(assetsRef, where('updatedAt', '>', lastPullIso)))
          : await getDocs(assetsRef);

      if (!assetsSnap.empty) {
        assetsSnap.forEach((d) => {
          const remote = d.data() as Asset;
          if (!remote.syncedAt) remote.syncedAt = remote.updatedAt || pullNow;
          const idx = localAssets.findIndex((a) => a.id === remote.id || a.customId === remote.customId);
          if (idx !== -1) {
            if (!remote.imageUrl && localAssets[idx].imageUrl) {
              remote.imageUrl = localAssets[idx].imageUrl;
            }
            if (localAssets[idx].hasCloudImage) {
              remote.hasCloudImage = true;
            }
            localAssets[idx] = remote;
          } else {
            localAssets.unshift(remote);
          }
          updatedCount++;
        });
        localStorage.setItem('asset_mgmt_assets', JSON.stringify(localAssets));
      }

      // 3. Tickets
      const ticketsStr = localStorage.getItem('asset_mgmt_tickets');
      const localTickets: MaintenanceTicket[] = ticketsStr ? JSON.parse(ticketsStr) : [];
      const ticketsRef = collection(db, 'tickets');
      const ticketsSnap =
        lastPullIso && localTickets.length > 0
          ? await getDocs(query(ticketsRef, where('updatedAt', '>', lastPullIso)))
          : await getDocs(ticketsRef);

      if (!ticketsSnap.empty) {
        ticketsSnap.forEach((d) => {
          const remote = d.data() as MaintenanceTicket;
          if (!remote.syncedAt) remote.syncedAt = remote.updatedAt || pullNow;
          const idx = localTickets.findIndex((t) => t.id === remote.id || t.ticketNumber === remote.ticketNumber);
          if (idx !== -1) {
            localTickets[idx] = remote;
          } else {
            localTickets.unshift(remote);
          }
          updatedCount++;
        });
        localStorage.setItem('asset_mgmt_tickets', JSON.stringify(localTickets));
      }

      // 4. Periodic Records
      const periodicStr = localStorage.getItem('asset_mgmt_periodic');
      const localPeriodic: PeriodicMaintenanceRecord[] = periodicStr ? JSON.parse(periodicStr) : [];
      const periodicRef = collection(db, 'periodic_records');
      const periodicSnap =
        lastPullIso && localPeriodic.length > 0
          ? await getDocs(query(periodicRef, where('updatedAt', '>', lastPullIso)))
          : await getDocs(periodicRef);

      if (!periodicSnap.empty) {
        periodicSnap.forEach((d) => {
          const remote = d.data() as PeriodicMaintenanceRecord;
          if (!remote.syncedAt) remote.syncedAt = remote.updatedAt || pullNow;
          const idx = localPeriodic.findIndex((p) => p.id === remote.id);
          if (idx !== -1) {
            localPeriodic[idx] = remote;
          } else {
            localPeriodic.unshift(remote);
          }
          updatedCount++;
        });
        localStorage.setItem('asset_mgmt_periodic', JSON.stringify(localPeriodic));
      }

      // 5. Audits
      const auditsStr = localStorage.getItem('asset_mgmt_audit_sessions');
      const localAudits: AuditSession[] = auditsStr ? JSON.parse(auditsStr) : [];
      const auditsRef = collection(db, 'audit_sessions');
      const auditsSnap =
        lastPullIso && localAudits.length > 0
          ? await getDocs(query(auditsRef, where('updatedAt', '>', lastPullIso)))
          : await getDocs(auditsRef);

      if (!auditsSnap.empty) {
        auditsSnap.forEach((d) => {
          const remote = d.data() as AuditSession;
          const idx = localAudits.findIndex((a) => a.id === remote.id || a.sessionNumber === remote.sessionNumber);
          if (idx !== -1) {
            localAudits[idx] = remote;
          } else {
            localAudits.unshift(remote);
          }
          updatedCount++;
        });
        localStorage.setItem('asset_mgmt_audit_sessions', JSON.stringify(localAudits));
      }

      // 6. Categories & System Branding Settings
      const catSnap = await getDoc(doc(db, 'settings', 'categories'));
      if (catSnap.exists()) {
        const catData = catSnap.data();
        if (catData?.list) {
          localStorage.setItem('asset_mgmt_periodic_categories', JSON.stringify(catData.list));
        }
      }
      await this.syncSystemSettingsFromCloud();

      // 7. Surgical sets
      const setsStr = localStorage.getItem('asset_mgmt_surgical_sets');
      const localSets: SurgicalSet[] = setsStr ? JSON.parse(setsStr) : [];
      const setsRef = collection(db, 'surgical_sets');
      const setsSnap =
        lastPullIso && localSets.length > 0
          ? await getDocs(query(setsRef, where('updatedAt', '>', lastPullIso)))
          : await getDocs(setsRef);

      if (!setsSnap.empty) {
        setsSnap.forEach((d) => {
          const remote = d.data() as SurgicalSet;
          const idx = localSets.findIndex((s) => s.id === remote.id);
          if (idx !== -1) localSets[idx] = remote;
          else localSets.unshift(remote);
          updatedCount++;
        });
        localStorage.setItem('asset_mgmt_surgical_sets', JSON.stringify(localSets));
      }

      // 8. Surgical instruments
      const instStr = localStorage.getItem('asset_mgmt_surgical_instruments');
      const localInsts: SurgicalInstrument[] = instStr ? JSON.parse(instStr) : [];
      const instRef = collection(db, 'surgical_instruments');
      const instSnap =
        lastPullIso && localInsts.length > 0
          ? await getDocs(query(instRef, where('updatedAt', '>', lastPullIso)))
          : await getDocs(instRef);

      if (!instSnap.empty) {
        instSnap.forEach((d) => {
          const remote = d.data() as SurgicalInstrument;
          const idx = localInsts.findIndex((i) => i.id === remote.id);
          if (idx !== -1) localInsts[idx] = remote;
          else localInsts.unshift(remote);
          updatedCount++;
        });
        localStorage.setItem('asset_mgmt_surgical_instruments', JSON.stringify(localInsts));
      }

      localStorage.setItem('last_cloud_pull_iso', pullNow);
      localStorage.setItem(LOCAL_SYNC_STORAGE.LAST_PROCESSED_TS, String(Date.now()));
      localStorage.setItem(LOCAL_SYNC_STORAGE.INITIALIZED_FLAG, 'true');

      if (this.onDataChangedCallback) {
        this.onDataChangedCallback();
      }

      this.backendUnavailable = false;
      this.quotaExceeded = false;
      this.notifyStatusChange();

      if (updatedCount === 0 && lastPullIso) {
        return {
          success: true,
          message: 'كافة البيانات على جهازك متطابقة ومحدثة بالكامل مع السحابة، لا توجد أي إضافات أو تعديلات جديدة.',
        };
      }

      return {
        success: true,
        message: `تم جلب وتحديث (${updatedCount || localAssets.length} سجل جديد أو معدل) من السحابة بنجاح.`,
      };
    } catch (err: any) {
      this.handleSyncError('pullAllCloudData', err);
      return { success: false, message: `فشل التحميل السحابي: ${err?.message || 'خطأ'}` };
    }
  }

  /**
   * Pulls ONLY a specific department's assets and maintenance tickets (plus essential users & settings)
   * for a Department Supervisor so they don't download other departments' data.
   */
  static async pullDepartmentCloudDataToLocal(
    department: string
  ): Promise<{ success: boolean; message: string }> {
    const dept = (department || '').trim();
    if (!dept) {
      return {
        success: false,
        message: 'لم يتم تحديد قسم مخصص لحسابك. يرجى مراجعة مسؤول النظام.',
      };
    }

    try {
      const pullNow = new Date().toISOString();
      const isOperationsDept = isOperationsDepartment(dept);
      let deptAssetsCount = 0;
      let deptTicketsCount = 0;
      let surgicalSetsCount = 0;
      let surgicalInstrumentsCount = 0;

      // 1. Sync users & system branding/categories first
      const usersSyncRes = await this.syncUsersFromCloud();
      if (!usersSyncRes.success) {
        throw new Error(usersSyncRes.message);
      }

      // 2. Pull ONLY assets belonging to this supervisor's department
      const assetsStr = localStorage.getItem('asset_mgmt_assets');
      const localAssets: Asset[] = assetsStr ? JSON.parse(assetsStr) : [];
      const localByKey = new Map<string, Asset>();
      localAssets.forEach((a) => {
        if (a.id) localByKey.set(a.id, a);
        if (a.customId) localByKey.set(`cid:${a.customId.trim().toLowerCase()}`, a);
      });

      const deptAssetsSnap = await withTimeout(
        getDocs(query(collection(db, 'assets'), where('mainDepartment', '==', dept))),
        20000,
        'انتهت مهلة جلب أجهزة القسم من السحابة.'
      );

      const remoteDeptAssets: Asset[] = [];
      deptAssetsSnap.forEach((d) => {
        const remote = d.data() as Asset;
        if (!remote.syncedAt) remote.syncedAt = remote.updatedAt || pullNow;
        const existingLocal =
          localByKey.get(remote.id) ||
          (remote.customId ? localByKey.get(`cid:${remote.customId.trim().toLowerCase()}`) : undefined);
        if (existingLocal) {
          if (!remote.imageUrl && existingLocal.imageUrl) {
            remote.imageUrl = existingLocal.imageUrl;
          }
          if (existingLocal.hasCloudImage) {
            remote.hasCloudImage = true;
          }
        }
        remoteDeptAssets.push(remote);
      });
      deptAssetsCount = remoteDeptAssets.length;

      // Keep assets from other departments intact locally, replace this department's assets with authoritative cloud list
      const remoteAssetIds = new Set(remoteDeptAssets.map((a) => a.id));
      const otherAssets = localAssets.filter(
        (a) => (a.mainDepartment || '').trim() !== dept && !remoteAssetIds.has(a.id)
      );
      localStorage.setItem('asset_mgmt_assets', JSON.stringify([...remoteDeptAssets, ...otherAssets]));

      // 3. Pull ONLY maintenance tickets belonging to this supervisor's department
      const ticketsStr = localStorage.getItem('asset_mgmt_tickets');
      const localTickets: MaintenanceTicket[] = ticketsStr ? JSON.parse(ticketsStr) : [];
      const deptTicketsSnap = await withTimeout(
        getDocs(query(collection(db, 'tickets'), where('mainDepartment', '==', dept))),
        20000,
        'انتهت مهلة جلب بلاغات الصيانة للقسم من السحابة.'
      );

      const remoteDeptTickets: MaintenanceTicket[] = [];
      deptTicketsSnap.forEach((d) => {
        const remote = d.data() as MaintenanceTicket;
        if (!remote.syncedAt) remote.syncedAt = remote.updatedAt || pullNow;
        remoteDeptTickets.push(remote);
      });
      deptTicketsCount = remoteDeptTickets.length;

      const remoteTicketIds = new Set(remoteDeptTickets.map((t) => t.id));
      const otherTickets = localTickets.filter(
        (t) => (t.mainDepartment || '').trim() !== dept && !remoteTicketIds.has(t.id)
      );
      localStorage.setItem('asset_mgmt_tickets', JSON.stringify([...remoteDeptTickets, ...otherTickets]));

      // 4. Operations Department Supervisor: also pull surgical sets & instruments (read-only)
      if (isOperationsDept) {
        let syncedMeta: Record<string, number> = {};
        try {
          syncedMeta = JSON.parse(localStorage.getItem('asset_synced_images_timestamps') || '{}');
        } catch {}

        const localSets: SurgicalSet[] = (() => {
          try {
            return JSON.parse(localStorage.getItem('asset_mgmt_surgical_sets') || '[]');
          } catch {
            return [];
          }
        })();
        const localSetsById = new Map<string, SurgicalSet>();
        localSets.forEach((s) => {
          if (s.id) localSetsById.set(s.id, s);
        });

        const setsSnap = await withTimeout(
          getDocs(collection(db, 'surgical_sets')),
          20000,
          'انتهت مهلة جلب السيتات الجراحية من السحابة.'
        );
        const remoteSets: SurgicalSet[] = [];
        setsSnap.forEach((d) => {
          const remote = d.data() as SurgicalSet;
          if (!remote.syncedAt) remote.syncedAt = remote.updatedAt || pullNow;
          const existingLocal = localSetsById.get(remote.id);
          if (existingLocal) {
            if (!remote.imageUrl && existingLocal.imageUrl) {
              remote.imageUrl = existingLocal.imageUrl;
            }
            if (existingLocal.hasCloudImage) {
              remote.hasCloudImage = true;
            }
          }
          if (!remote.imageUrl && remote.code) {
            const setCodeKey = remote.code.trim().toLowerCase();
            const setIdKey = `set_${remote.id}`.toLowerCase();
            if (syncedMeta[setIdKey]) {
              remote.hasCloudImage = true;
              remote.imageUrl = `idb://set_${remote.id}`;
            } else if (syncedMeta[setCodeKey]) {
              remote.hasCloudImage = true;
              remote.imageUrl = `idb://${remote.code}`;
            }
          }
          remoteSets.push(remote);
        });
        surgicalSetsCount = remoteSets.length;
        localStorage.setItem('asset_mgmt_surgical_sets', JSON.stringify(remoteSets));

        const localInsts: SurgicalInstrument[] = (() => {
          try {
            return JSON.parse(localStorage.getItem('asset_mgmt_surgical_instruments') || '[]');
          } catch {
            return [];
          }
        })();
        const localInstsById = new Map<string, SurgicalInstrument>();
        localInsts.forEach((inst) => {
          if (inst.id) localInstsById.set(inst.id, inst);
        });

        const instSnap = await withTimeout(
          getDocs(collection(db, 'surgical_instruments')),
          20000,
          'انتهت مهلة جلب الأدوات الجراحية من السحابة.'
        );
        const remoteInsts: SurgicalInstrument[] = [];
        instSnap.forEach((d) => {
          const remote = d.data() as SurgicalInstrument;
          if (!remote.syncedAt) remote.syncedAt = remote.updatedAt || pullNow;
          const existingLocal = localInstsById.get(remote.id);
          if (existingLocal) {
            if (!remote.imageUrl && existingLocal.imageUrl) {
              remote.imageUrl = existingLocal.imageUrl;
            }
            if (existingLocal.hasCloudImage) {
              remote.hasCloudImage = true;
            }
          }
          if (!remote.imageUrl && remote.code && syncedMeta[remote.code.trim().toLowerCase()]) {
            remote.hasCloudImage = true;
            remote.imageUrl = `idb://${remote.code}`;
          }
          remoteInsts.push(remote);
        });
        surgicalInstrumentsCount = remoteInsts.length;
        localStorage.setItem('asset_mgmt_surgical_instruments', JSON.stringify(remoteInsts));

        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('surgical-data-updated'));
        }
      }

      // 5. Sync categories & system branding
      const catSnap = await getDoc(doc(db, 'settings', 'categories'));
      if (catSnap.exists()) {
        const catData = catSnap.data();
        if (catData?.list) {
          localStorage.setItem('asset_mgmt_periodic_categories', JSON.stringify(catData.list));
        }
      }
      await this.syncSystemSettingsFromCloud();

      localStorage.setItem(LOCAL_SYNC_STORAGE.LAST_PROCESSED_TS, String(Date.now()));
      localStorage.setItem(LOCAL_SYNC_STORAGE.INITIALIZED_FLAG, 'true');

      if (this.onDataChangedCallback) {
        this.onDataChangedCallback();
      }

      this.backendUnavailable = false;
      this.quotaExceeded = false;
      this.notifyStatusChange();

      return {
        success: true,
        message: isOperationsDept
          ? `تم جلب وتحديث بيانات قسم (${dept}) بنجاح: (${deptAssetsCount} جهاز، ${deptTicketsCount} بلاغ صيانة، ${surgicalSetsCount} سيت جراحي، و${surgicalInstrumentsCount} أداة جراحية).`
          : `تم جلب وتحديث بيانات قسم (${dept}) بنجاح: (${deptAssetsCount} جهاز و${deptTicketsCount} بلاغ صيانة).`,
      };
    } catch (err: any) {
      this.handleSyncError('pullDepartmentCloudDataToLocal', err);
      return {
        success: false,
        message: `فشل جلب بيانات قسم (${dept}): ${err?.message || 'خطأ غير متوقع'}`,
      };
    }
  }

  /**
   * Upload ONLY modified or newly added local images from IndexedDB to the private Firestore cloud.
   * Supports cancellation via abortSignal and cleans up legacy duplicate keys before uploading.
   */
  static async uploadAllImagesToCloud(
    onProgress?: (current: number, total: number, currentKey: string) => void,
    abortSignal?: AbortSignal
  ): Promise<{ success: boolean; message: string; count: number; cancelled?: boolean }> {
    try {
      // 1. Clean and deduplicate images first, purging obsolete/serial/redundant entries
      await StorageService.cleanupAndDeduplicateImages();

      if (abortSignal?.aborted) {
        return {
          success: true,
          cancelled: true,
          message: 'تم إلغاء رفع الصور قبل البدء.',
          count: 0,
        };
      }

      const allImages = await getAllImageRecordsFromDB();
      const totalLocal = allImages.length;

      if (totalLocal === 0) {
        return {
          success: true,
          message: 'لا توجد أي صور مخزنة محلياً على هذا الجهاز لرفعها.',
          count: 0,
        };
      }

      // Check last synced image metadata (timestamps)
      const syncedMeta: Record<string, number> = JSON.parse(
        localStorage.getItem('asset_synced_images_timestamps') || '{}'
      );

      // Filter ONLY images that are new or whose updatedAt is newer than syncedMeta
      const imagesToUpload = allImages.filter((img) => {
        const cleanKey = img.customId.trim().toLowerCase();
        const lastSyncedTs = syncedMeta[cleanKey] || 0;
        const imgUpdatedTs = img.updatedAt || 0;
        return !syncedMeta[cleanKey] || (imgUpdatedTs > 0 && imgUpdatedTs > lastSyncedTs);
      });

      if (imagesToUpload.length === 0) {
        return {
          success: true,
          message: `كافة الصور (${totalLocal} صورة) مرفوعة بالفعل ومحدثة على السحابة، لا توجد أي صور جديدة أو معدلة للرفع.`,
          count: 0,
        };
      }

      let uploaded = 0;
      for (let i = 0; i < imagesToUpload.length; i++) {
        // Cancellation check
        if (abortSignal?.aborted) {
          localStorage.setItem('asset_synced_images_timestamps', JSON.stringify(syncedMeta));
          return {
            success: true,
            cancelled: true,
            message: `تم إلغاء رفع الصور بناءً على طلبك. تم حفظ (${uploaded} صورة) رُفعت بنجاح إلى السحابة قبل الإلغاء.`,
            count: uploaded,
          };
        }

        const img = imagesToUpload[i];
        const cleanKey = img.customId.trim().toLowerCase();

        if (onProgress) {
          onProgress(i + 1, imagesToUpload.length, img.customId);
        }

        const docId = toImageDocId(img.customId);
        const docRef = doc(db, 'asset_cloud_images', docId);
        await raceWithAbortAndTimeout(
          setDoc(
            docRef,
            {
              customId: img.customId,
              cleanKey,
              dataUrl: img.dataUrl,
              updatedAt: new Date().toISOString(),
            },
            { merge: true }
          ),
          25000,
          'انتهت مهلة الاتصال بالسحابة أثناء رفع الصورة. تحقق من الإنترنت وحاول مجدداً.',
          abortSignal
        );

        syncedMeta[cleanKey] = img.updatedAt || Date.now();
        uploaded++;
      }

      localStorage.setItem('asset_synced_images_timestamps', JSON.stringify(syncedMeta));

      // Mark corresponding local assets as hasCloudImage = true and sync flag to Firestore
      try {
        const assetsStr = localStorage.getItem('asset_mgmt_assets');
        if (assetsStr) {
          const assets: Asset[] = JSON.parse(assetsStr);
          let modified = false;
          const assetsToUpdateInFirestore: Asset[] = [];
          assets.forEach((a) => {
            const k = a.customId?.trim().toLowerCase();
            if (k && syncedMeta[k]) {
              if (!a.hasCloudImage || !a.imageUrl) {
                a.hasCloudImage = true;
                if (!a.imageUrl) a.imageUrl = `idb://${a.customId}`;
                modified = true;
                assetsToUpdateInFirestore.push(a);
              }
            }
          });
          if (modified) {
            localStorage.setItem('asset_mgmt_assets', JSON.stringify(assets));
            // Batch update Firestore assets with hasCloudImage = true
            for (let i = 0; i < assetsToUpdateInFirestore.length; i += 200) {
              const batch = writeBatch(db);
              const chunk = assetsToUpdateInFirestore.slice(i, i + 200);
              chunk.forEach((assetItem) => {
                const ref = doc(db, 'assets', assetItem.id);
                batch.set(
                  ref,
                  { hasCloudImage: true, imageUrl: `idb://${assetItem.customId}` },
                  { merge: true }
                );
              });
              await batch.commit();
            }
          }
        }
      } catch (e) {
        console.warn('Could not sync hasCloudImage flag to Firestore assets:', e);
      }

      return {
        success: true,
        message: `تم فحص وتصفية ${totalLocal} صورة فعلية، ورفع (${uploaded} صورة جديدة أو معدلة فقط) بنجاح إلى السحابة.`,
        count: uploaded,
      };
    } catch (err: any) {
      if (err instanceof DownloadAbortedError || err?.name === 'DownloadAbortedError') {
        return {
          success: true,
          cancelled: true,
          message: 'تم إلغاء رفع الصور فوراً وحفظ ما تم إنجازه قبل الإلغاء.',
          count: 0,
        };
      }
      this.handleSyncError('uploadAllImagesToCloud', err);
      return {
        success: false,
        message: `فشل رفع الصور: ${err?.message || 'خطأ غير متوقع'}`,
        count: 0,
      };
    }
  }

  /**
   * Fetches an image for a specific asset from cloud on-demand
   */
  static async fetchImageFromCloud(customId: string): Promise<string | null> {
    if (!customId) return null;
    try {
      const cleanKey = customId.trim().toLowerCase();
      const docId = toImageDocId(customId);
      let snap = await getDoc(doc(db, 'asset_cloud_images', docId));

      // Backward compatibility fallback in case it was stored directly with cleanKey without slashes
      if (!snap.exists() && docId !== cleanKey) {
        try {
          snap = await getDoc(doc(db, 'asset_cloud_images', cleanKey));
        } catch {
          // ignore invalid path if cleanKey had slashes
        }
      }

      // Fallback for normalized keys without hyphens/spaces (e.g. 010057 if 01-0057)
      if (!snap.exists()) {
        const strippedKey = cleanKey.replace(/[-_/\s]/g, '');
        if (strippedKey && strippedKey !== cleanKey && strippedKey !== docId) {
          try {
            snap = await getDoc(doc(db, 'asset_cloud_images', strippedKey));
          } catch {}
        }
      }

      if (snap.exists()) {
        const data = snap.data();
        if (data?.dataUrl) {
          // Cache in local IndexedDB so next time it is instant & offline
          await saveImageToDB(customId, data.dataUrl);

          // Update local asset in localStorage
          try {
            const assetsStr = localStorage.getItem('asset_mgmt_assets');
            if (assetsStr) {
              const assets: Asset[] = JSON.parse(assetsStr);
              const idx = assets.findIndex((a) => a.customId?.trim().toLowerCase() === cleanKey);
              if (idx !== -1) {
                assets[idx].hasCloudImage = true;
                if (!assets[idx].imageUrl) assets[idx].imageUrl = `idb://${assets[idx].customId}`;
                localStorage.setItem('asset_mgmt_assets', JSON.stringify(assets));
              }
            }
          } catch {}

          // Notify window listeners (including AssetImage and AssetDetailModal)
          if (typeof window !== 'undefined') {
            window.dispatchEvent(
              new CustomEvent('asset-image-loaded', {
                detail: { customId, dataUrl: data.dataUrl },
              })
            );
          }

          return data.dataUrl;
        }
      }
      return null;
    } catch (err) {
      console.warn(`[Firestore]: Failed to fetch image for ${customId} from cloud:`, err);
      return null;
    }
  }

  /**
   * Download all images from Firestore cloud (asset_cloud_images) into local IndexedDB
   * in small paginated batches (PAGE_SIZE = 25) with per-step timeouts and immediate AbortSignal support.
   * Smart Differential Sync: Checks existing local images in IndexedDB and only saves/updates
   * missing or modified images to maximize performance and save storage writes.
   */
  static async downloadAllImagesFromCloud(
    onProgress?: (
      current: number,
      total: number,
      currentKey: string,
      stats?: { downloaded: number; skipped: number }
    ) => void,
    abortSignal?: AbortSignal
  ): Promise<{ success: boolean; message: string; count: number; cancelled?: boolean }> {
    let downloaded = 0;
    let skipped = 0;
    const syncedMeta: Record<string, number> = (() => {
      try {
        return JSON.parse(localStorage.getItem('asset_synced_images_timestamps') || '{}');
      } catch {
        return {};
      }
    })();

    const persistProgressAndFlags = () => {
      try {
        localStorage.setItem('asset_synced_images_timestamps', JSON.stringify(syncedMeta));
      } catch {}

      try {
        const assetsStr = localStorage.getItem('asset_mgmt_assets');
        if (assetsStr) {
          const assets: Asset[] = JSON.parse(assetsStr);
          let modified = false;
          assets.forEach((a) => {
            const k = a.customId?.trim().toLowerCase();
            if (k && syncedMeta[k]) {
              if (!a.hasCloudImage || !a.imageUrl) {
                a.hasCloudImage = true;
                if (!a.imageUrl) a.imageUrl = `idb://${a.customId}`;
                modified = true;
              }
            }
          });
          if (modified) {
            localStorage.setItem('asset_mgmt_assets', JSON.stringify(assets));
          }
        }
      } catch (e) {
        console.warn('Could not update local assets flags after downloading cloud images:', e);
      }

      if (downloaded > 0 && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('asset-all-images-downloaded', { detail: { count: downloaded } })
        );
      }
    };

    try {
      if (abortSignal?.aborted) {
        return {
          success: true,
          cancelled: true,
          message: 'تم إلغاء تنزيل الصور قبل البدء.',
          count: 0,
        };
      }

      onProgress?.(0, 0, 'جاري فحص ذاكرة الصور المحلية...', { downloaded: 0, skipped: 0 });

      // 1. Preload lightweight metadata of local IndexedDB images (without loading Base64 payloads into RAM)
      const localMetadata = await raceWithAbortAndTimeout(
        getAllImageMetadataFromDB(),
        15000,
        'استغرقت قراءة الذاكرة المحلية للصور وقتاً طويلاً.',
        abortSignal
      );

      const localImagesMap = new Map<string, { updatedAt: number; hasData: boolean }>();
      localMetadata.forEach((r) => {
        if (r.customId) {
          const k = r.customId.trim().toLowerCase();
          localImagesMap.set(k, { updatedAt: r.updatedAt || 0, hasData: true });
          const stripped = k.replace(/[-_/\s]/g, '');
          if (stripped && stripped !== k) {
            localImagesMap.set(stripped, { updatedAt: r.updatedAt || 0, hasData: true });
          }
        }
      });

      const imgCollRef = collection(db, 'asset_cloud_images');

      // 2. Fetch total count quickly so progress bar displays real total immediately
      let totalDocs = 0;
      let countKnownEmpty = false;
      onProgress?.(0, 0, 'جاري فحص عدد الصور في السحابة...', { downloaded: 0, skipped: 0 });

      try {
        const countSnap = await raceWithAbortAndTimeout(
          getCountFromServer(imgCollRef),
          10000,
          'تجاوز فحص عدد الصور المهلة الزمنية.',
          abortSignal
        );
        totalDocs = countSnap.data().count || 0;
        try {
          localStorage.setItem('asset_cloud_images_count_cache', String(totalDocs));
        } catch {}
        if (totalDocs === 0) {
          countKnownEmpty = true;
        }
      } catch (countErr: any) {
        if (countErr instanceof DownloadAbortedError || countErr?.name === 'DownloadAbortedError') {
          throw countErr;
        }
        // Fallback: continue without precomputed total if count aggregation fails
        totalDocs = 0;
      }

      if (countKnownEmpty) {
        return {
          success: true,
          message: 'لا توجد أي صور مخزنة على السحابة لتنزيلها حالياً.',
          count: 0,
        };
      }

      const PAGE_SIZE = 5;
      let lastDoc: QueryDocumentSnapshot<DocumentData> | null = null;
      let processedCount = 0;
      let pageNum = 0;
      let hasAnyCloudDocs = false;

      onProgress?.(
        0,
        totalDocs > 0 ? totalDocs : PAGE_SIZE,
        'جاري بدء تنزيل الصور على دفعات...',
        { downloaded: 0, skipped: 0 }
      );

      // 3. Fetch & process images in small paginated batches
      while (true) {
        if (abortSignal?.aborted) {
          throw new DownloadAbortedError();
        }

        pageNum++;
        const loadingTotal = totalDocs > 0 ? totalDocs : processedCount + PAGE_SIZE;
        onProgress?.(
          processedCount,
          loadingTotal,
          `جاري سحب الدفعة رقم ${pageNum}...`,
          { downloaded, skipped }
        );

        const pageQuery = lastDoc
          ? query(imgCollRef, orderBy(documentId()), startAfter(lastDoc), limit(PAGE_SIZE))
          : query(imgCollRef, orderBy(documentId()), limit(PAGE_SIZE));

        const snap = await raceWithAbortAndTimeout(
          getDocs(pageQuery),
          25000,
          'انتهت مهلة الاتصال بالسحابة أثناء سحب دفعة الصور. تم حفظ ما تم تنزيله بأمان ويمكنك المحاولة مجدداً.',
          abortSignal
        );

        if (snap.empty) {
          if (!hasAnyCloudDocs) {
            return {
              success: true,
              message: 'لا توجد أي صور مخزنة على السحابة لتنزيلها حالياً.',
              count: 0,
            };
          }
          break;
        }

        hasAnyCloudDocs = true;
        const docs = snap.docs;
        lastDoc = docs[docs.length - 1];
        const isLastPage = docs.length < PAGE_SIZE;

        for (let i = 0; i < docs.length; i++) {
          if (abortSignal?.aborted) {
            throw new DownloadAbortedError();
          }

          const docSnap = docs[i];
          const data = docSnap.data();
          const customId = data.customId || docSnap.id;
          const dataUrl = data.dataUrl;
          const cloudUpdatedAt = typeof data.updatedAt === 'number' ? data.updatedAt : 0;

          const cleanK = customId ? customId.trim().toLowerCase() : '';
          const strippedK = cleanK.replace(/[-_/\s]/g, '');

          processedCount++;
          const currentTotal =
            totalDocs > 0
              ? Math.max(totalDocs, processedCount)
              : isLastPage && i === docs.length - 1
              ? processedCount
              : processedCount + (docs.length - 1 - i) + (isLastPage ? 0 : PAGE_SIZE);

          const localEntry = cleanK
            ? localImagesMap.get(cleanK) || localImagesMap.get(strippedK)
            : null;
          const alreadyExistsLocally = !!(
            localEntry?.hasData &&
            (!cloudUpdatedAt || !localEntry.updatedAt || localEntry.updatedAt >= cloudUpdatedAt)
          );

          if (alreadyExistsLocally) {
            skipped++;
            if (cleanK) {
              syncedMeta[cleanK] = localEntry?.updatedAt || Date.now();
            }
            onProgress?.(processedCount, currentTotal, customId, { downloaded, skipped });
          } else {
            onProgress?.(processedCount, currentTotal, customId, { downloaded, skipped });

            if (customId && dataUrl) {
              await raceWithAbortAndTimeout(
                saveImageToDB(customId, dataUrl),
                10000,
                'انتهت مهلة حفظ الصورة في الذاكرة المحلية.',
                abortSignal
              );
              if (cleanK) {
                syncedMeta[cleanK] = cloudUpdatedAt || Date.now();
                localImagesMap.set(cleanK, { updatedAt: syncedMeta[cleanK], hasData: true });
              }
              downloaded++;

              if (downloaded % 10 === 0 && typeof window !== 'undefined') {
                window.dispatchEvent(
                  new CustomEvent('asset-image-loaded', {
                    detail: { customId, dataUrl },
                  })
                );
              }
            }
          }

          // Yield briefly every 10 records so UI stays responsive and Cancel clicks register instantly
          if ((i + 1) % 10 === 0) {
            await new Promise((r) => setTimeout(r, 0));
          }
        }

        // Persist checkpoint after each page
        try {
          localStorage.setItem('asset_synced_images_timestamps', JSON.stringify(syncedMeta));
        } catch {}

        if (isLastPage) {
          break;
        }
      }

      persistProgressAndFlags();

      if (downloaded === 0 && skipped > 0) {
        return {
          success: true,
          message: `فحص ذكي: كافة الصور (${skipped} صورة) متطابقة ومحفوظة مسبقاً في ذاكرة هذا الجهاز، لم تكن هناك أي صور جديدة أو معدلة لتنزيلها.`,
          count: 0,
        };
      }

      return {
        success: true,
        message: `تم الانتهاء بنجاح! تم تنزيل وحفظ (${downloaded} صورة جديدة أو معدلة)، وتخطي (${skipped} صورة موجودة ومطابقة محلياً بالفعل).`,
        count: downloaded,
      };
    } catch (err: any) {
      if (err instanceof DownloadAbortedError || err?.name === 'DownloadAbortedError') {
        persistProgressAndFlags();
        return {
          success: true,
          cancelled: true,
          message:
            downloaded > 0 || skipped > 0
              ? `تم إلغاء التنزيل بأمان. تم حفظ (${downloaded} صورة جديدة) وتخطي (${skipped} صورة موجودة مسبقاً) على هذا الجهاز قبل الإلغاء.`
              : 'تم إلغاء عملية تنزيل الصور فوراً.',
          count: downloaded,
        };
      }

      if (downloaded > 0) {
        persistProgressAndFlags();
      }
      this.handleSyncError('downloadAllImagesFromCloud', err);
      return {
        success: false,
        message:
          downloaded > 0
            ? `تم حفظ (${downloaded} صورة) قبل توقف الاتصال: ${err?.message || 'خطأ غير متوقع'}`
            : `فشل تنزيل الصور من السحابة: ${err?.message || 'خطأ غير متوقع'}`,
        count: downloaded,
      };
    }
  }

  /**
   * Downloads ONLY the cloud images belonging to assets in the supervisor's assigned department
   * in batches of 5 with smart skip for already-cached local images and full cancellation support.
   */
  static async downloadDepartmentImagesFromCloud(
    department: string,
    onProgress?: (
      current: number,
      total: number,
      currentKey: string,
      stats?: { downloaded: number; skipped: number }
    ) => void,
    abortSignal?: AbortSignal
  ): Promise<{ success: boolean; message: string; count: number; cancelled?: boolean }> {
    const dept = (department || '').trim();
    if (!dept) {
      return {
        success: false,
        message: 'لم يتم تحديد قسم مخصص لحسابك. يرجى مراجعة مسؤول النظام.',
        count: 0,
      };
    }

    const isOperationsDept = isOperationsDepartment(dept);
    let downloaded = 0;
    let skipped = 0;
    const syncedMeta: Record<string, number> = (() => {
      try {
        return JSON.parse(localStorage.getItem('asset_synced_images_timestamps') || '{}');
      } catch {
        return {};
      }
    })();

    const persistProgressAndFlags = () => {
      try {
        localStorage.setItem('asset_synced_images_timestamps', JSON.stringify(syncedMeta));
      } catch {}

      try {
        const assetsStr = localStorage.getItem('asset_mgmt_assets');
        if (assetsStr) {
          const assets: Asset[] = JSON.parse(assetsStr);
          let modified = false;
          assets.forEach((a) => {
            if ((a.mainDepartment || '').trim() !== dept) return;
            const k = a.customId?.trim().toLowerCase();
            if (k && syncedMeta[k]) {
              if (!a.hasCloudImage || !a.imageUrl) {
                a.hasCloudImage = true;
                if (!a.imageUrl) a.imageUrl = `idb://${a.customId}`;
                modified = true;
              }
            }
          });
          if (modified) {
            localStorage.setItem('asset_mgmt_assets', JSON.stringify(assets));
          }
        }
      } catch (e) {
        console.warn('Could not update department assets image flags:', e);
      }

      if (isOperationsDept) {
        try {
          const setsStr = localStorage.getItem('asset_mgmt_surgical_sets');
          if (setsStr) {
            const sets: SurgicalSet[] = JSON.parse(setsStr);
            let setsModified = false;
            sets.forEach((s) => {
              const codeKey = s.code?.trim().toLowerCase();
              const idKey = `set_${s.id}`.toLowerCase();
              if ((codeKey && syncedMeta[codeKey]) || syncedMeta[idKey]) {
                if (!s.hasCloudImage || !s.imageUrl) {
                  s.hasCloudImage = true;
                  if (!s.imageUrl) {
                    s.imageUrl = syncedMeta[idKey] ? `idb://set_${s.id}` : `idb://${s.code}`;
                  }
                  setsModified = true;
                }
              }
            });
            if (setsModified) {
              localStorage.setItem('asset_mgmt_surgical_sets', JSON.stringify(sets));
            }
          }

          const instStr = localStorage.getItem('asset_mgmt_surgical_instruments');
          if (instStr) {
            const insts: SurgicalInstrument[] = JSON.parse(instStr);
            let instModified = false;
            insts.forEach((inst) => {
              const k = inst.code?.trim().toLowerCase();
              if (k && syncedMeta[k]) {
                if (!inst.hasCloudImage || !inst.imageUrl) {
                  inst.hasCloudImage = true;
                  if (!inst.imageUrl) inst.imageUrl = `idb://${inst.code}`;
                  instModified = true;
                }
              }
            });
            if (instModified) {
              localStorage.setItem('asset_mgmt_surgical_instruments', JSON.stringify(insts));
            }
          }
        } catch (e) {
          console.warn('Could not update surgical images flags:', e);
        }
      }

      if (downloaded > 0 && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('asset-all-images-downloaded', { detail: { count: downloaded } })
        );
        if (isOperationsDept) {
          window.dispatchEvent(new CustomEvent('surgical-data-updated'));
        }
      }
    };

    try {
      if (abortSignal?.aborted) {
        return {
          success: true,
          cancelled: true,
          message: 'تم إلغاء تنزيل صور القسم قبل البدء.',
          count: 0,
        };
      }

      onProgress?.(
        0,
        0,
        isOperationsDept
          ? `جاري فحص أجهزة وأدوات قسم (${dept}) والذاكرة المحلية...`
          : `جاري فحص أجهزة قسم (${dept}) والذاكرة المحلية...`,
        {
          downloaded: 0,
          skipped: 0,
        }
      );

      // 1. Resolve department assets (prefer local cache, fallback to Firestore department query)
      let allLocalAssets: Asset[] = [];
      try {
        allLocalAssets = JSON.parse(localStorage.getItem('asset_mgmt_assets') || '[]');
      } catch {
        allLocalAssets = [];
      }

      let deptAssets = allLocalAssets.filter(
        (a) => (a.mainDepartment || '').trim() === dept && a.customId?.trim()
      );

      if (deptAssets.length === 0) {
        const deptSnap = await raceWithAbortAndTimeout(
          getDocs(query(collection(db, 'assets'), where('mainDepartment', '==', dept))),
          20000,
          `انتهت مهلة جلب قائمة أجهزة قسم (${dept}) من السحابة.`,
          abortSignal
        );
        const fetchedDeptAssets: Asset[] = [];
        deptSnap.forEach((d) => fetchedDeptAssets.push(d.data() as Asset));
        if (fetchedDeptAssets.length > 0) {
          deptAssets = fetchedDeptAssets.filter((a) => a.customId?.trim());
          localStorage.setItem(
            'asset_mgmt_assets',
            JSON.stringify([...fetchedDeptAssets, ...allLocalAssets])
          );
        }
      }

      // 1b. If Operations department, also resolve surgical sets & instruments
      let surgicalSets: SurgicalSet[] = [];
      let surgicalInstruments: SurgicalInstrument[] = [];

      if (isOperationsDept) {
        try {
          surgicalSets = JSON.parse(localStorage.getItem('asset_mgmt_surgical_sets') || '[]');
        } catch {
          surgicalSets = [];
        }
        if (surgicalSets.length === 0) {
          const setsSnap = await raceWithAbortAndTimeout(
            getDocs(collection(db, 'surgical_sets')),
            20000,
            'انتهت مهلة جلب قائمة السيتات الجراحية من السحابة.',
            abortSignal
          );
          setsSnap.forEach((d) => surgicalSets.push(d.data() as SurgicalSet));
          if (surgicalSets.length > 0) {
            localStorage.setItem('asset_mgmt_surgical_sets', JSON.stringify(surgicalSets));
          }
        }

        try {
          surgicalInstruments = JSON.parse(
            localStorage.getItem('asset_mgmt_surgical_instruments') || '[]'
          );
        } catch {
          surgicalInstruments = [];
        }
        if (surgicalInstruments.length === 0) {
          const instSnap = await raceWithAbortAndTimeout(
            getDocs(collection(db, 'surgical_instruments')),
            20000,
            'انتهت مهلة جلب قائمة الأدوات الجراحية من السحابة.',
            abortSignal
          );
          instSnap.forEach((d) => surgicalInstruments.push(d.data() as SurgicalInstrument));
          if (surgicalInstruments.length > 0) {
            localStorage.setItem(
              'asset_mgmt_surgical_instruments',
              JSON.stringify(surgicalInstruments)
            );
          }
        }
      }

      if (
        deptAssets.length === 0 &&
        (!isOperationsDept || (surgicalSets.length === 0 && surgicalInstruments.length === 0))
      ) {
        return {
          success: true,
          message: `لا توجد أجهزة مسجلة لقسم (${dept}) حالياً.`,
          count: 0,
        };
      }

      // Deduplicate target lookup keys by Firestore image docId
      const uniqueTargetsMap = new Map<string, { lookupKey: string }>();

      deptAssets.forEach((a) => {
        const cid = a.customId?.trim();
        if (!cid) return;
        const isExternalOnly =
          !!a.imageUrl && a.imageUrl.startsWith('http') && !a.hasCloudImage;
        if (isExternalOnly) return;
        const docKey = toImageDocId(cid);
        if (!uniqueTargetsMap.has(docKey)) {
          uniqueTargetsMap.set(docKey, { lookupKey: cid });
        }
      });

      if (isOperationsDept) {
        surgicalSets.forEach((s) => {
          const isExternalOnly =
            !!s.imageUrl && s.imageUrl.startsWith('http') && !s.hasCloudImage;
          if (isExternalOnly) return;

          if (s.imageUrl && s.imageUrl.startsWith('idb://')) {
            const idbKey = s.imageUrl.replace('idb://', '').trim();
            if (idbKey) {
              const docKey = toImageDocId(idbKey);
              if (!uniqueTargetsMap.has(docKey)) {
                uniqueTargetsMap.set(docKey, { lookupKey: idbKey });
              }
            }
          }

          const sCode = s.code?.trim();
          if (sCode) {
            const docKey = toImageDocId(sCode);
            if (!uniqueTargetsMap.has(docKey)) {
              uniqueTargetsMap.set(docKey, { lookupKey: sCode });
            }
          }
        });

        surgicalInstruments.forEach((inst) => {
          const iCode = inst.code?.trim();
          if (!iCode) return;
          const isExternalOnly =
            !!inst.imageUrl && inst.imageUrl.startsWith('http') && !inst.hasCloudImage;
          if (isExternalOnly) return;
          const docKey = toImageDocId(iCode);
          if (!uniqueTargetsMap.has(docKey)) {
            uniqueTargetsMap.set(docKey, { lookupKey: iCode });
          }
        });
      }

      const targets = Array.from(uniqueTargetsMap.entries());
      if (targets.length === 0) {
        return {
          success: true,
          message: isOperationsDept
            ? `لا توجد صور سحابية مطلوبة لأجهزة أو أدوات قسم (${dept}).`
            : `لا توجد صور سحابية مطلوبة لأجهزة قسم (${dept}).`,
          count: 0,
        };
      }

      // 2. Load local IndexedDB image metadata once
      const localMetadata = await raceWithAbortAndTimeout(
        getAllImageMetadataFromDB(),
        15000,
        'استغرقت قراءة الذاكرة المحلية للصور وقتاً طويلاً.',
        abortSignal
      );

      const localImagesMap = new Map<string, { updatedAt: number; hasData: boolean }>();
      localMetadata.forEach((r) => {
        if (r.customId) {
          const k = r.customId.trim().toLowerCase();
          localImagesMap.set(k, { updatedAt: r.updatedAt || 0, hasData: true });
          const stripped = k.replace(/[-_/\s]/g, '');
          if (stripped && stripped !== k) {
            localImagesMap.set(stripped, { updatedAt: r.updatedAt || 0, hasData: true });
          }
        }
      });

      const totalTargets = targets.length;
      const BATCH_SIZE = 5;
      let processedCount = 0;

      onProgress?.(0, totalTargets, `جاري تنزيل صور قسم (${dept}) على دفعات...`, {
        downloaded: 0,
        skipped: 0,
      });

      for (let start = 0; start < totalTargets; start += BATCH_SIZE) {
        if (abortSignal?.aborted) {
          throw new DownloadAbortedError();
        }

        const batch = targets.slice(start, start + BATCH_SIZE);
        const snaps = await raceWithAbortAndTimeout(
          Promise.all(batch.map(([docId]) => getDoc(doc(db, 'asset_cloud_images', docId)))),
          25000,
          `انتهت مهلة الاتصال بالسحابة أثناء تنزيل صور قسم (${dept}).`,
          abortSignal
        );

        for (let i = 0; i < batch.length; i++) {
          if (abortSignal?.aborted) {
            throw new DownloadAbortedError();
          }

          const [, target] = batch[i];
          const docSnap = snaps[i];
          const customId = target.lookupKey.trim();
          const cleanK = customId.toLowerCase();
          const strippedK = cleanK.replace(/[-_/\s]/g, '');
          processedCount++;

          if (!docSnap.exists()) {
            onProgress?.(processedCount, totalTargets, customId, { downloaded, skipped });
            continue;
          }

          const data = docSnap.data();
          const resolvedId = (data.customId || customId).trim();
          const resolvedCleanK = resolvedId.toLowerCase();
          const dataUrl = data.dataUrl;
          const cloudUpdatedAt = typeof data.updatedAt === 'number' ? data.updatedAt : 0;

          const localEntry =
            localImagesMap.get(cleanK) ||
            localImagesMap.get(resolvedCleanK) ||
            localImagesMap.get(strippedK);
          const alreadyExistsLocally = !!(
            localEntry?.hasData &&
            (!cloudUpdatedAt || !localEntry.updatedAt || localEntry.updatedAt >= cloudUpdatedAt)
          );

          if (alreadyExistsLocally) {
            skipped++;
            const ts = localEntry?.updatedAt || Date.now();
            syncedMeta[cleanK] = ts;
            syncedMeta[resolvedCleanK] = ts;
            onProgress?.(processedCount, totalTargets, resolvedId, { downloaded, skipped });
          } else {
            onProgress?.(processedCount, totalTargets, resolvedId, { downloaded, skipped });
            if (resolvedId && dataUrl) {
              await raceWithAbortAndTimeout(
                saveImageToDB(resolvedId, dataUrl),
                10000,
                'انتهت مهلة حفظ الصورة في الذاكرة المحلية.',
                abortSignal
              );
              const ts = cloudUpdatedAt || Date.now();
              syncedMeta[cleanK] = ts;
              syncedMeta[resolvedCleanK] = ts;
              localImagesMap.set(cleanK, { updatedAt: ts, hasData: true });
              localImagesMap.set(resolvedCleanK, { updatedAt: ts, hasData: true });
              downloaded++;
            }
          }
        }

        try {
          localStorage.setItem('asset_synced_images_timestamps', JSON.stringify(syncedMeta));
        } catch {}
      }

      persistProgressAndFlags();

      if (downloaded === 0 && skipped > 0) {
        return {
          success: true,
          message: `كافة صور قسم (${dept}) المتوفرة (${skipped} صورة) محفوظة ومحدثة بالفعل على هذا الجهاز.`,
          count: 0,
        };
      }

      if (downloaded === 0 && skipped === 0) {
        return {
          success: true,
          message: `لا توجد صور مرفوعة على السحابة لأجهزة قسم (${dept}) حتى الآن.`,
          count: 0,
        };
      }

      return {
        success: true,
        message: `تم تنزيل صور قسم (${dept}) بنجاح! (${downloaded} صورة جديدة أو معدلة، وتخطي ${skipped} صورة موجودة مسبقاً).`,
        count: downloaded,
      };
    } catch (err: any) {
      if (err instanceof DownloadAbortedError || err?.name === 'DownloadAbortedError') {
        persistProgressAndFlags();
        return {
          success: true,
          cancelled: true,
          message:
            downloaded > 0 || skipped > 0
              ? `تم إلغاء التنزيل بأمان لقسم (${dept}). تم حفظ (${downloaded} صورة جديدة) وتخطي (${skipped} صورة موجودة).`
              : `تم إلغاء تنزيل صور قسم (${dept}) فوراً.`,
          count: downloaded,
        };
      }

      if (downloaded > 0) {
        persistProgressAndFlags();
      }
      this.handleSyncError('downloadDepartmentImagesFromCloud', err);
      return {
        success: false,
        message:
          downloaded > 0
            ? `تم حفظ (${downloaded} صورة) من قسم (${dept}) قبل توقف الاتصال: ${err?.message || 'خطأ غير متوقع'}`
            : `فشل تنزيل صور قسم (${dept}): ${err?.message || 'خطأ غير متوقع'}`,
        count: downloaded,
      };
    }
  }

  /**
   * Fetches total count of images stored in Firebase cloud (asset_cloud_images)
   * without downloading image payloads, with cached fallback when offline.
   */
  static async getCloudImagesCount(): Promise<{ count: number | null; fromCache: boolean }> {
    const CACHE_KEY = 'asset_cloud_images_count_cache';
    try {
      const imgCollRef = collection(db, 'asset_cloud_images');
      const countSnap = await withTimeout(
        getCountFromServer(imgCollRef),
        8000,
        'تجاوز جلب عدد صور السحابة المهلة الزمنية.'
      );
      const count = countSnap.data().count ?? 0;
      try {
        localStorage.setItem(CACHE_KEY, String(count));
      } catch {}
      return { count, fromCache: false };
    } catch {
      try {
        const cached = localStorage.getItem(CACHE_KEY);
        if (cached !== null) {
          const parsed = parseInt(cached, 10);
          if (!Number.isNaN(parsed)) {
            return { count: parsed, fromCache: true };
          }
        }
      } catch {}
      return { count: null, fromCache: false };
    }
  }

  private static async deleteCollectionInBatches(
    colName: string,
    label: string,
    pageLimit: number,
    onChunkDeleted?: (chunkCount: number) => void
  ): Promise<number> {
    let totalDeleted = 0;
    const colRef = collection(db, colName);

    while (true) {
      const snap = await withTimeout(
        getDocs(query(colRef, limit(pageLimit))),
        25000,
        `انتهت مهلة قراءة (${label}) من السحابة. تحقق من الاتصال أو الحصة اليومية.`
      );
      if (snap.empty) break;

      const batch = writeBatch(db);
      snap.docs.forEach((d) => batch.delete(d.ref));
      await withTimeout(
        batch.commit(),
        25000,
        `انتهت مهلة حذف دفعة من (${label}) في السحابة. تحقق من الاتصال أو الحصة اليومية.`
      );

      totalDeleted += snap.size;
      if (onChunkDeleted) {
        onChunkDeleted(snap.size);
      }

      if (snap.size < pageLimit) break;
    }

    return totalDeleted;
  }

  /**
   * Full Cloud Wipe for Factory Reset:
   * Paginates safely (small chunks for cloud images), enforces per-step timeouts,
   * reports live progress, restores ONLY defaultAdmin and default categories,
   * and PRESERVES settings/branding (appearance, logo, fonts, window labels).
   */
  static async wipeAllCloudDataKeepingAppearance(
    defaultAdmin: User,
    onProgress?: (progress: CloudWipeProgress) => void
  ): Promise<{ success: boolean; message: string; resetAt?: number }> {
    let deletedDocs = 0;
    try {
      const wipeTargets: Array<{ col: string; label: string; pageLimit: number }> = [
        { col: 'assets', label: 'الأصول والعهد', pageLimit: 350 },
        { col: 'tickets', label: 'بلاغات الصيانة', pageLimit: 350 },
        { col: 'periodic_records', label: 'سجلات الصيانة الدورية', pageLimit: 350 },
        { col: 'audit_sessions', label: 'جلسات الجرد', pageLimit: 250 },
        { col: 'surgical_sets', label: 'السيتات الجراحية', pageLimit: 350 },
        { col: 'surgical_instruments', label: 'الأدوات الجراحية', pageLimit: 350 },
        { col: 'asset_cloud_images', label: 'الصور السحابية', pageLimit: 35 },
        { col: 'users', label: 'حسابات المستخدمين', pageLimit: 350 },
      ];

      const totalSteps = wipeTargets.length + 1;

      for (let i = 0; i < wipeTargets.length; i++) {
        const target = wipeTargets[i];
        onProgress?.({
          stageLabel: `جاري مسح ${target.label} من السحابة...`,
          stepIndex: i + 1,
          totalSteps,
          deletedSoFar: deletedDocs,
        });

        await this.deleteCollectionInBatches(
          target.col,
          target.label,
          target.pageLimit,
          (chunkCount) => {
            deletedDocs += chunkCount;
            onProgress?.({
              stageLabel: `جاري مسح ${target.label} من السحابة...`,
              stepIndex: i + 1,
              totalSteps,
              deletedSoFar: deletedDocs,
            });
          }
        );
      }

      onProgress?.({
        stageLabel: 'جاري تهيئة حساب الأدمن الافتراضي وتنظيف الجهاز...',
        stepIndex: totalSteps,
        totalSteps,
        deletedSoFar: deletedDocs,
      });

      const resetAt = Date.now();
      await withTimeout(
        Promise.all([
          setDoc(doc(db, 'users', defaultAdmin.id), cleanForFirestore(defaultAdmin)),
          setDoc(doc(db, 'settings', 'categories'), {
            list: ['التكييف', 'الزيوت والفلاتر', 'البطاريات'],
            updatedAt: new Date(resetAt).toISOString(),
          }),
          setDoc(doc(db, 'settings', 'sync_meta'), {
            version: resetAt,
            lastUpdated: new Date(resetAt).toISOString(),
            recentChanges: [],
            assetsCount: 0,
            ticketsCount: 0,
            fullResetAt: resetAt,
          }),
        ]),
        20000,
        'انتهت مهلة حفظ الإعدادات الأولية في السحابة.'
      );

      try {
        localStorage.setItem('asset_cloud_images_count_cache', '0');
      } catch {}

      this.backendUnavailable = false;
      this.quotaExceeded = false;
      this.notifyStatusChange();

      return {
        success: true,
        resetAt,
        message: `تم مسح (${deletedDocs} سجل وصورة) من السحابة بنجاح مع الاحتفاظ بإعدادات المظهر والشعار.`,
      };
    } catch (err: any) {
      this.handleSyncError('wipeAllCloudDataKeepingAppearance', err);
      const partialNote = deletedDocs > 0 ? ` (تم مسح ${deletedDocs} سجل قبل التوقف)` : '';
      return {
        success: false,
        message: `تعذر إكمال المسح من السحابة: ${err?.message || 'تحقق من الاتصال بالإنترنت ثم أعد المحاولة'}${partialNote}`,
      };
    }
  }

  static async bootstrapCloudData(): Promise<void> {
    try {
      const localAssetsStr = localStorage.getItem('asset_mgmt_assets');
      const localAssets: Asset[] = localAssetsStr ? JSON.parse(localAssetsStr) : [];
      if (localAssets.length > 0) {
        await this.pushAllLocalDataToFirestore();
      } else {
        await setDoc(doc(db, 'settings', 'sync_meta'), {
          version: 1,
          lastUpdated: new Date().toISOString(),
          recentChanges: [],
        });
      }
    } catch (err) {
      this.handleSyncError('bootstrap', err);
    }
  }
}
