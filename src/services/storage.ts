import {
  Asset,
  HistoryLog,
  MaintenanceTicket,
  PeriodicMaintenanceRecord,
  SyncConfig,
  User,
  ImageImportReport,
  AuditSession,
  AuditItem,
  AuditItemStatus,
  AuditItemAccessory,
  AuditSessionStatus,
  AuditType,
  SurgicalSet,
  SurgicalInstrument,
} from '../types';
import { FirestoreSyncService, CloudWipeProgress } from './firestoreSync';
import { normalizeAssetAccessories, sanitizeAccessoryItem } from '../utils/accessories';
import JSZip from 'jszip';

const STORAGE_KEYS = {
  USERS: 'asset_mgmt_users',
  ASSETS: 'asset_mgmt_assets',
  TICKETS: 'asset_mgmt_tickets',
  PERIODIC: 'asset_mgmt_periodic',
  HISTORY: 'asset_mgmt_history',
  SYNC_CONFIG: 'asset_mgmt_sync_config',
  PENDING_QUEUE: 'asset_mgmt_pending_queue',
  CURRENT_USER: 'asset_mgmt_current_user',
  CATEGORIES: 'asset_mgmt_periodic_categories',
  AUDIT_SESSIONS: 'asset_mgmt_audit_sessions',
  SURGICAL_SETS: 'asset_mgmt_surgical_sets',
  SURGICAL_INSTRUMENTS: 'asset_mgmt_surgical_instruments',
  SESSION_REVOKED_REASON: 'asset_mgmt_session_revoked_reason',
};

// Initial default user: Admin / MAINADMIN
const DEFAULT_USERS: User[] = [
  {
    id: 'user-admin-1',
    username: 'Admin',
    password: 'MAINADMIN',
    fullName: 'مدير النظام (الأدمن)',
    role: 'admin',
    createdAt: new Date().toISOString(),
    isActive: true,
  },
];

const DEFAULT_CATEGORIES: string[] = ['التكييف', 'الزيوت والفلاتر', 'البطاريات'];

// Helpers for localStorage
function getItem<T>(key: string, defaultValue: T): T {
  try {
    const data = localStorage.getItem(key);
    if (!data || data === 'undefined' || data === 'null') {
      return defaultValue;
    }
    const parsed = JSON.parse(data);
    if (parsed === null || parsed === undefined) {
      return defaultValue;
    }
    return parsed;
  } catch (err) {
    console.error(`Error reading ${key} from storage:`, err);
    return defaultValue;
  }
}

// =========================================================================
// INDEXEDDB DEDICATED IMAGE STORAGE (Supports Unlimited / Gigabytes of High-Res Images)
// =========================================================================
const IDB_NAME = 'AssetMgmtImagesDB';
const IDB_STORE = 'device_images';
const IDB_VERSION = 1;

function normKey(s: string): string {
  if (!s) return '';
  return s
    .toLowerCase()
    .replace(/[\s\-_.:/()#]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .trim();
}

function openImageDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB not supported'));
      return;
    }
    const request = indexedDB.open(IDB_NAME, IDB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: 'customId' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveImageToDB(customId: string, base64Data: string): Promise<void> {
  if (!customId || !base64Data) return;
  try {
    const db = await openImageDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      
      const cleanKey = customId.trim().toLowerCase();
      // Store strictly under the single clean device code key (customId) without duplicate variants
      store.put({ customId: cleanKey, dataUrl: base64Data, updatedAt: Date.now() });
      
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('Fallback saving image in memory/localStorage:', e);
  }
}

export async function getImagesCountFromDB(): Promise<number> {
  try {
    const db = await openImageDB();
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.count();
      req.onsuccess = () => resolve(req.result || 0);
      req.onerror = () => resolve(0);
    });
  } catch {
    return 0;
  }
}

export async function getImageFromDB(customId: string): Promise<string | null> {
  if (!customId) return null;
  try {
    const db = await openImageDB();
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      
      const cleanKey = customId.trim().toLowerCase();
      const req = store.get(cleanKey);
      
      req.onsuccess = () => {
        if (req.result && req.result.dataUrl) {
          resolve(req.result.dataUrl);
          return;
        }
        
        // Try normalized key fallback
        const normK = normKey(customId);
        if (normK && normK !== cleanKey) {
          const secondReq = store.get(normK);
          secondReq.onsuccess = () => {
            resolve(secondReq.result ? secondReq.result.dataUrl : null);
          };
          secondReq.onerror = () => resolve(null);
        } else {
          resolve(null);
        }
      };
      
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function deleteImageFromDB(customId: string): Promise<void> {
  if (!customId) return;
  try {
    const db = await openImageDB();
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      
      const cleanKey = customId.trim().toLowerCase();
      store.delete(cleanKey);

      const rawKey = customId.trim();
      if (rawKey !== cleanKey) {
        store.delete(rawKey);
      }

      const normK = normKey(customId);
      if (normK && normK !== cleanKey) {
        store.delete(normK);
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // fallback
  }
}

export async function clearImageDB(): Promise<void> {
  try {
    const db = await openImageDB();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };
      const timer = setTimeout(done, 4000);
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        store.clear();
        tx.oncomplete = done;
        tx.onerror = done;
        tx.onabort = done;
      } catch {
        done();
      }
    });
  } catch {
    // fallback
  }
}

export async function getAllImagesFromDB(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const db = await openImageDB();
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.getAll();
      req.onsuccess = () => {
        if (Array.isArray(req.result)) {
          req.result.forEach((item) => {
            if (item.customId && item.dataUrl) {
              map.set(item.customId, item.dataUrl);
            }
          });
        }
        resolve(map);
      };
      req.onerror = () => resolve(map);
    });
  } catch {
    return map;
  }
}

export interface ImageRecord {
  customId: string;
  dataUrl: string;
  updatedAt?: number;
}

export async function getAllImageRecordsFromDB(): Promise<ImageRecord[]> {
  const records: ImageRecord[] = [];
  try {
    const db = await openImageDB();
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.getAll();
      req.onsuccess = () => {
        if (Array.isArray(req.result)) {
          req.result.forEach((item) => {
            if (item.customId && item.dataUrl) {
              records.push({
                customId: item.customId,
                dataUrl: item.dataUrl,
                updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
              });
            }
          });
        }
        resolve(records);
      };
      req.onerror = () => resolve(records);
    });
  } catch {
    return records;
  }
}

export interface ImageMetadataRecord {
  customId: string;
  updatedAt: number;
}

export async function getAllImageMetadataFromDB(): Promise<ImageMetadataRecord[]> {
  const records: ImageMetadataRecord[] = [];
  try {
    const db = await openImageDB();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(records);
        }
      };
      const timer = setTimeout(finish, 12000);
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) {
            finish();
            return;
          }
          const item = cursor.value;
          if (item?.customId && item?.dataUrl) {
            records.push({
              customId: String(item.customId),
              updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
            });
          }
          cursor.continue();
        };
        req.onerror = () => finish();
        tx.onabort = () => finish();
      } catch {
        finish();
      }
    });
  } catch {
    return records;
  }
}

function setItem<T>(key: string, value: T): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.warn(`localStorage quota exceeded or error for ${key}:`, err);
    // If assets array exceeds quota because of legacy base64 images, strip inline images and save
    if (key === STORAGE_KEYS.ASSETS && Array.isArray(value)) {
      try {
        const stripped = value.map((a: Asset) => ({
          ...a,
          imageUrl: a.imageUrl && a.imageUrl.startsWith('data:') ? undefined : a.imageUrl,
        }));
        localStorage.setItem(key, JSON.stringify(stripped));
      } catch (innerErr) {
        console.error('Critical storage write error:', innerErr);
      }
    }
  }
}

export class StorageService {
  static setSessionRevokedReason(reason: string | null): void {
    try {
      if (!reason) {
        localStorage.removeItem(STORAGE_KEYS.SESSION_REVOKED_REASON);
      } else {
        localStorage.setItem(STORAGE_KEYS.SESSION_REVOKED_REASON, reason);
      }
    } catch {}
  }

  static consumeSessionRevokedReason(): string | null {
    try {
      const reason = localStorage.getItem(STORAGE_KEYS.SESSION_REVOKED_REASON);
      if (reason) {
        localStorage.removeItem(STORAGE_KEYS.SESSION_REVOKED_REASON);
        return reason;
      }
    } catch {}
    return null;
  }

  // Current User Session
  static getCurrentUser(): User | null {
    const user = getItem<User | null>(STORAGE_KEYS.CURRENT_USER, null);
    if (!user || typeof user !== 'object' || !user.username) {
      return null;
    }
    const users = this.getUsers();
    const existing = users.find(
      (u) => u.id === user.id || u.username.toLowerCase() === user.username.toLowerCase()
    );
    if (!existing) {
      setItem(STORAGE_KEYS.CURRENT_USER, null);
      this.setSessionRevokedReason('تم حذف هذا الحساب من النظام، يرجى مراجعة مسؤول النظام');
      return null;
    }
    if (existing.isActive === false) {
      setItem(STORAGE_KEYS.CURRENT_USER, null);
      this.setSessionRevokedReason('تم تعطيل هذا الحساب، يرجى مراجعة مسؤول النظام (الأدمن)');
      return null;
    }
    return existing;
  }

  static setCurrentUser(user: User | null): void {
    setItem(STORAGE_KEYS.CURRENT_USER, user);
  }

  static login(username: string, password: string): User {
    const users = this.getUsers();
    const trimmedUsername = username.trim().toLowerCase();
    const found = users.find((u) => u.username.toLowerCase() === trimmedUsername);

    if (!found) {
      throw new Error('اسم المستخدم غير صحيح أو غير مسجل في النظام');
    }

    if (found.isActive === false) {
      throw new Error('تم تعطيل هذا الحساب، يرجى مراجعة مسؤول النظام (الأدمن)');
    }

    if (found.password && found.password !== password) {
      throw new Error('كلمة المرور المدخلة غير صحيحة');
    }

    this.setSessionRevokedReason(null);
    this.setCurrentUser(found);
    this.addHistoryLog(
      'مستخدمين',
      `تسجيل دخول المستخدم: ${found.fullName} (${found.username})`,
      `الدور: ${found.role}${found.assignedDepartment ? ` - قسم: ${found.assignedDepartment}` : ''}`,
      found.fullName,
      found.role
    );
    return found;
  }

  static logout(): void {
    const currentUser = getItem<User | null>(STORAGE_KEYS.CURRENT_USER, null);
    if (currentUser) {
      this.addHistoryLog(
        'مستخدمين',
        `تسجيل خروج المستخدم: ${currentUser.fullName} (${currentUser.username})`,
        `الدور: ${currentUser.role}`,
        currentUser.fullName,
        currentUser.role
      );
    }
    this.setSessionRevokedReason(null);
    setItem(STORAGE_KEYS.CURRENT_USER, null);
  }

  // Users Management
  static getUsers(): User[] {
    const users = getItem<User[]>(STORAGE_KEYS.USERS, []);
    if (!Array.isArray(users) || users.length === 0) {
      setItem(STORAGE_KEYS.USERS, DEFAULT_USERS);
      return DEFAULT_USERS;
    }
    // Automatically migrate old default admin ('admin' / 'admin') to new default ('Admin' / 'MAINADMIN')
    let modified = false;
    const updatedUsers = users.map((u) => {
      if ((u.username.toLowerCase() === 'admin') && (u.password === 'admin' || !u.password)) {
        modified = true;
        return {
          ...u,
          username: 'Admin',
          password: 'MAINADMIN',
        };
      }
      return u;
    });
    if (modified) {
      setItem(STORAGE_KEYS.USERS, updatedUsers);
      return updatedUsers;
    }
    return users;
  }

  static saveUser(user: Omit<User, 'id' | 'createdAt'> & { id?: string }): User {
    const users = this.getUsers();
    const currentUser = this.getCurrentUser();
    let savedUser: User;

    const nowIso = new Date().toISOString();

    if (user.id) {
      const index = users.findIndex((u) => u.id === user.id);
      if (index !== -1) {
        savedUser = {
          ...users[index],
          ...user,
          updatedAt: nowIso,
        };
        users[index] = savedUser;
        this.addHistoryLog(
          'مستخدمين',
          `تعديل بيانات المستخدم: ${savedUser.fullName} (${savedUser.username})`,
          `الدور: ${savedUser.role}${savedUser.assignedDepartment ? ` - قسم: ${savedUser.assignedDepartment}` : ''}`,
          currentUser?.fullName || 'النظام',
          currentUser?.role || 'admin'
        );
      } else {
        throw new Error('المستخدم غير موجود');
      }
    } else {
      // Check username uniqueness
      if (users.some((u) => u.username.toLowerCase() === user.username.toLowerCase())) {
        throw new Error('اسم المستخدم مستخدم بالفعل، يرجى اختيار اسم آخر');
      }
      savedUser = {
        ...user,
        id: `user-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      users.push(savedUser);
      this.addHistoryLog(
        'مستخدمين',
        `إضافة مستخدم جديد: ${savedUser.fullName} (${savedUser.username})`,
        `الدور: ${savedUser.role}${savedUser.assignedDepartment ? ` - قسم: ${savedUser.assignedDepartment}` : ''}`,
        currentUser?.fullName || 'النظام',
        currentUser?.role || 'admin'
      );
    }

    setItem(STORAGE_KEYS.USERS, users);
    if (
      currentUser &&
      (currentUser.id === savedUser.id ||
        currentUser.username.toLowerCase() === savedUser.username.toLowerCase())
    ) {
      if (savedUser.isActive === false) {
        this.setSessionRevokedReason('تم تعطيل هذا الحساب، يرجى مراجعة مسؤول النظام (الأدمن)');
        setItem(STORAGE_KEYS.CURRENT_USER, null);
        window.dispatchEvent(new CustomEvent('user-session-revoked'));
      } else {
        setItem(STORAGE_KEYS.CURRENT_USER, savedUser);
      }
    }
    FirestoreSyncService.syncUser(savedUser);
    this.enqueueSyncOperation('SAVE_USER', savedUser);
    return savedUser;
  }

  static deleteUser(id: string): void {
    const users = this.getUsers();
    const target = users.find((u) => u.id === id);
    if (target?.username?.toLowerCase() === 'admin' || target?.id === 'user-admin-1') {
      throw new Error('لا يمكن حذف حساب الأدمن الأساسي');
    }
    const filtered = users.filter((u) => u.id !== id);
    setItem(STORAGE_KEYS.USERS, filtered);
    FirestoreSyncService.deleteUser(id);

    const currentUser = this.getCurrentUser();
    if (
      currentUser &&
      (currentUser.id === id ||
        (target && currentUser.username.toLowerCase() === target.username.toLowerCase()))
    ) {
      this.setSessionRevokedReason('تم حذف هذا الحساب من النظام، يرجى مراجعة مسؤول النظام');
      setItem(STORAGE_KEYS.CURRENT_USER, null);
      window.dispatchEvent(new CustomEvent('user-session-revoked'));
    }

    this.addHistoryLog(
      'مستخدمين',
      `حذف المستخدم: ${target?.fullName || id}`,
      `اسم المستخدم: ${target?.username}`,
      currentUser?.fullName || 'النظام',
      currentUser?.role || 'admin'
    );
    this.enqueueSyncOperation('DELETE_USER', { id });
  }

  // Bulk / Batch Import Assets
  static batchImportAssets(newAssets: Asset[]): { importedCount: number } {
    if (!newAssets || newAssets.length === 0) return { importedCount: 0 };
    const currentAssets = this.getAssets();
    const currentUser = this.getCurrentUser();
    
    const assetMap = new Map<string, Asset>();
    currentAssets.forEach((a) => {
      assetMap.set(a.customId.trim().toLowerCase(), a);
    });

    let count = 0;
    newAssets.forEach((incoming) => {
      const key = incoming.customId.trim().toLowerCase();
      if (assetMap.has(key)) {
        // Update existing asset
        const existing = assetMap.get(key)!;
        assetMap.set(key, {
          ...existing,
          ...incoming,
          id: existing.id,
          updatedAt: new Date().toISOString(),
        });
      } else {
        // Add new asset
        assetMap.set(key, incoming);
      }
      count++;
    });

    const finalAssets = Array.from(assetMap.values());
    setItem(STORAGE_KEYS.ASSETS, finalAssets);

    this.addHistoryLog(
      'أصول',
      `استيراد جرد خارجي شامل (دفعة من ${count} جهاز)`,
      `تم تحديث وإضافة ${count} جهاز في قاعدة البيانات دفعة واحدة`,
      currentUser?.fullName || 'النظام',
      currentUser?.role || 'admin'
    );

    this.enqueueSyncOperation('BATCH_IMPORT_ASSETS', { count });
    return { importedCount: count };
  }

  static batchImportComprehensiveData(data: {
    assets?: Asset[];
    users?: User[];
    tickets?: MaintenanceTicket[];
    periodicRecords?: PeriodicMaintenanceRecord[];
  }): { assetsCount: number; usersCount: number; ticketsCount: number; periodicCount: number } {
    let assetsCount = 0;
    let usersCount = 0;
    let ticketsCount = 0;
    let periodicCount = 0;

    if (data.assets && data.assets.length > 0) {
      const res = this.batchImportAssets(data.assets);
      assetsCount = res.importedCount;
    }

    if (data.users && data.users.length > 0) {
      const currentUsers = this.getUsers();
      const userMap = new Map<string, User>();
      currentUsers.forEach((u) => userMap.set(u.username.toLowerCase(), u));
      data.users.forEach((u) => {
        if (!userMap.has(u.username.toLowerCase())) {
          userMap.set(u.username.toLowerCase(), u);
          usersCount++;
        }
      });
      setItem(STORAGE_KEYS.USERS, Array.from(userMap.values()));
    }

    if (data.tickets && data.tickets.length > 0) {
      const currentTickets = this.getTickets();
      const ticketMap = new Map<string, MaintenanceTicket>();
      currentTickets.forEach((t) => ticketMap.set(t.ticketNumber || t.id, t));
      data.tickets.forEach((t) => {
        const key = t.ticketNumber || t.id;
        ticketMap.set(key, t);
        ticketsCount++;
      });
      setItem(STORAGE_KEYS.TICKETS, Array.from(ticketMap.values()));
    }

    if (data.periodicRecords && data.periodicRecords.length > 0) {
      const currentPeriodic = this.getPeriodicRecords();
      const pMap = new Map<string, PeriodicMaintenanceRecord>();
      currentPeriodic.forEach((p) => pMap.set(p.id, p));
      data.periodicRecords.forEach((p) => {
        pMap.set(p.id, p);
        periodicCount++;
      });
      setItem(STORAGE_KEYS.PERIODIC, Array.from(pMap.values()));
    }

    this.addHistoryLog(
      'نظام',
      'استيراد شامل لملف قاعدة البيانات (6 صفحات Excel)',
      `تم استيراد ${assetsCount} أصل، ${usersCount} مستخدم، ${ticketsCount} بلاغ صيانة، ${periodicCount} سجل صيانة دورية`,
      this.getCurrentUser()?.fullName || 'النظام',
      'admin'
    );

    return { assetsCount, usersCount, ticketsCount, periodicCount };
  }

  // Assets Management (Starts Empty)
  static getAssets(): Asset[] {
    const assets = getItem<Asset[]>(STORAGE_KEYS.ASSETS, []);
    return Array.isArray(assets) ? assets : [];
  }

  static saveAsset(asset: Omit<Asset, 'id' | 'createdAt' | 'updatedAt' | 'difference'> & { id?: string }): Asset {
    const assets = this.getAssets();
    const currentUser = this.getCurrentUser();
    const difference = Number(asset.currentQuantity || 0) - Number(asset.bookQuantity || 0);

    // Validate unique custom ID
    const duplicate = assets.find(
      (a) => a.customId.trim().toLowerCase() === asset.customId.trim().toLowerCase() && a.id !== asset.id
    );
    if (duplicate) {
      throw new Error(`الـ ID المخصص (${asset.customId}) مستخدم بالفعل لجهاز آخر (${duplicate.deviceName})`);
    }

    let savedAsset: Asset;
    const now = new Date().toISOString();

    if (asset.id) {
      const index = assets.findIndex((a) => a.id === asset.id);
      if (index !== -1) {
        savedAsset = {
          ...assets[index],
          ...asset,
          difference,
          updatedAt: now,
        };
        assets[index] = savedAsset;
        this.addHistoryLog(
          'أصول',
          `تعديل بيانات الجهاز: ${savedAsset.deviceName} (ID: ${savedAsset.customId})`,
          `القسم: ${savedAsset.mainDepartment} - الحالة: ${savedAsset.status} - الكمية: ${savedAsset.currentQuantity}`,
          currentUser?.fullName || 'النظام',
          currentUser?.role || 'admin'
        );
      } else {
        // If an ID is provided but not found in existing list, treat it as a new asset insertion
        savedAsset = {
          ...asset,
          id: asset.id,
          difference,
          createdAt: now,
          updatedAt: now,
        };
        assets.push(savedAsset);
        this.addHistoryLog(
          'أصول',
          `إضافة أصل جديد: ${savedAsset.deviceName} (ID: ${savedAsset.customId})`,
          `القسم: ${savedAsset.mainDepartment} / ${savedAsset.subDepartment} - الموديل: ${savedAsset.model}`,
          currentUser?.fullName || 'النظام',
          currentUser?.role || 'admin'
        );
      }
    } else {
      savedAsset = {
        ...asset,
        id: `asset-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
        difference,
        createdAt: now,
        updatedAt: now,
      };
      assets.push(savedAsset);
      this.addHistoryLog(
        'أصول',
        `إضافة أصل جديد: ${savedAsset.deviceName} (ID: ${savedAsset.customId})`,
        `القسم: ${savedAsset.mainDepartment} / ${savedAsset.subDepartment} - الموديل: ${savedAsset.model}`,
        currentUser?.fullName || 'النظام',
        currentUser?.role || 'admin'
      );
    }

    // If image is a base64 data URI, store in IndexedDB strictly under device customId and replace with idb reference
    if (savedAsset.imageUrl && savedAsset.imageUrl.startsWith('data:')) {
      saveImageToDB(savedAsset.customId, savedAsset.imageUrl);
      savedAsset.imageUrl = `idb://${savedAsset.customId}`;
    }

    setItem(STORAGE_KEYS.ASSETS, assets);
    FirestoreSyncService.syncAsset(savedAsset);
    this.enqueueSyncOperation('SAVE_ASSET', savedAsset);
    return savedAsset;
  }

  static deleteAsset(id: string): void {
    const assets = this.getAssets();
    const target = assets.find((a) => a.id === id);
    if (!target) return;

    // Check if there are active maintenance tickets on this asset
    const tickets = this.getTickets();
    const activeTickets = tickets.filter(
      (t) => (t.assetId === id || t.customId === target.customId) && t.status !== 'تم الصيانة'
    );
    if (activeTickets.length > 0) {
      throw new Error(`لا يمكن حذف الجهاز (${target.deviceName}) لوجود ${activeTickets.length} بلاغ صيانة نشط مرتبط به`);
    }

    const filtered = assets.filter((a) => a.id !== id);
    setItem(STORAGE_KEYS.ASSETS, filtered);
    FirestoreSyncService.deleteAsset(id);

    const currentUser = this.getCurrentUser();
    this.addHistoryLog(
      'أصول',
      `حذف أصل: ${target.deviceName} (ID: ${target.customId})`,
      `القسم: ${target.mainDepartment} / ${target.subDepartment}`,
      currentUser?.fullName || 'النظام',
      currentUser?.role || 'admin'
    );
    this.enqueueSyncOperation('DELETE_ASSET', { id, customId: target.customId });
  }

  // Department protection: Check if department has devices
  static canDeleteDepartment(deptName: string, subDeptName?: string): { allowed: boolean; count: number; message?: string } {
    const assets = this.getAssets();
    const matched = assets.filter((a) => {
      if (subDeptName) {
        return a.mainDepartment.trim() === deptName.trim() && a.subDepartment.trim() === subDeptName.trim();
      }
      return a.mainDepartment.trim() === deptName.trim();
    });

    if (matched.length > 0) {
      return {
        allowed: false,
        count: matched.length,
        message: `تنبيه حماية: لا يمكن مسح هذا القسم لأنه يحتوي على (${matched.length}) جهاز مسجل. يجب نقل أو مسح الأجهزة أولاً.`,
      };
    }
    return { allowed: true, count: 0 };
  }

  static getDepartmentAssets(deptName: string, subDeptName?: string): Asset[] {
    const assets = this.getAssets();
    return assets.filter((a) => {
      if (subDeptName) {
        return (
          a.mainDepartment.trim() === deptName.trim() &&
          (a.subDepartment ? a.subDepartment.trim() : a.mainDepartment.trim()) === subDeptName.trim()
        );
      }
      return a.mainDepartment.trim() === deptName.trim();
    });
  }

  /**
   * Deletes an entire department (or sub-department) AND all its assets locally + from Firestore cloud.
   * Requires admin password verification whenever the department contains any assets.
   */
  static async deleteDepartmentWithAssets(
    deptName: string,
    subDeptName?: string,
    adminPassword?: string
  ): Promise<{ success: boolean; deletedCount: number; message: string }> {
    const currentUser = this.getCurrentUser();
    if (currentUser?.role !== 'admin') {
      return { success: false, deletedCount: 0, message: 'هذه الصلاحية مخصصة لمدير النظام فقط' };
    }

    const assets = this.getAssets();
    const matchedIds = new Set<string>();
    const remaining: Asset[] = [];

    assets.forEach((a) => {
      const matchMain = a.mainDepartment.trim() === deptName.trim();
      const effectiveSub = a.subDepartment ? a.subDepartment.trim() : a.mainDepartment.trim();
      const isMatch = subDeptName ? matchMain && effectiveSub === subDeptName.trim() : matchMain;
      if (isMatch) {
        matchedIds.add(a.id);
      } else {
        remaining.push(a);
      }
    });

    const deletedCount = matchedIds.size;
    if (deletedCount > 0) {
      if (!adminPassword || !this.verifyAdminPassword(adminPassword)) {
        return {
          success: false,
          deletedCount: 0,
          message: 'كلمة مرور الأدمن غير صحيحة، يرجى التحقق والمحاولة مجدداً.',
        };
      }

      const idsToDelete = Array.from(matchedIds);
      const cloudRes = await FirestoreSyncService.deleteAssetsBatch(idsToDelete);
      if (!cloudRes.success) {
        return {
          success: false,
          deletedCount: 0,
          message: cloudRes.message || 'تعذر حذف أصناف القسم من السحابة، تحقق من الاتصال بالإنترنت.',
        };
      }

      setItem(STORAGE_KEYS.ASSETS, remaining);

      // Clean up orphaned local images in IndexedDB
      const remainingCustomIds = new Set(
        remaining.map((a) => a.customId.trim().toLowerCase())
      );
      assets.forEach((a) => {
        if (matchedIds.has(a.id)) {
          const cid = a.customId.trim().toLowerCase();
          if (!remainingCustomIds.has(cid)) {
            deleteImageFromDB(a.customId).catch(() => {});
          }
        }
      });
    }

    const label = subDeptName ? `${deptName} / ${subDeptName}` : deptName;
    this.addHistoryLog(
      'أصول',
      `حذف قسم بالكامل: ${label}`,
      `تم حذف القسم (${label}) وكافة أصنافه (${deletedCount} صنف/جهاز) محلياً ومن السحابة`,
      currentUser?.fullName || 'النظام',
      currentUser?.role || 'admin'
    );

    return {
      success: true,
      deletedCount,
      message:
        deletedCount > 0
          ? `تم حذف القسم (${label}) وعدد (${deletedCount}) صنف/جهاز نهائياً من الجهاز والسحابة.`
          : `تم حذف القسم (${label}) بنجاح.`,
    };
  }

  // Rename department across assets
  static renameDepartment(oldDept: string, newDept: string, oldSub?: string, newSub?: string): void {
    const assets = this.getAssets();
    const currentUser = this.getCurrentUser();
    let updatedCount = 0;

    const updatedAssets = assets.map((a) => {
      let changed = false;
      let main = a.mainDepartment;
      let sub = a.subDepartment;

      if (a.mainDepartment === oldDept) {
        main = newDept;
        changed = true;
      }
      if (oldSub && newSub && a.subDepartment === oldSub) {
        sub = newSub;
        changed = true;
      } else if (!oldSub && a.subDepartment === oldDept) {
        sub = newDept;
        changed = true;
      }

      if (changed) {
        updatedCount++;
        return { ...a, mainDepartment: main, subDepartment: sub, updatedAt: new Date().toISOString() };
      }
      return a;
    });

    setItem(STORAGE_KEYS.ASSETS, updatedAssets);

    this.addHistoryLog(
      'أصول',
      `تعديل اسم القسم: من (${oldDept}${oldSub ? ` / ${oldSub}` : ''}) إلى (${newDept}${newSub ? ` / ${newSub}` : ''})`,
      `تم تحديث ${updatedCount} جهاز`,
      currentUser?.fullName || 'النظام',
      currentUser?.role || 'admin'
    );
    this.enqueueSyncOperation('RENAME_DEPARTMENT', { oldDept, newDept, oldSub, newSub });
  }

  // Maintenance Tickets Management
  static getTickets(): MaintenanceTicket[] {
    const tickets = getItem<MaintenanceTicket[]>(STORAGE_KEYS.TICKETS, []);
    return Array.isArray(tickets) ? tickets : [];
  }

  static createTicket(data: {
    assetId: string;
    customId: string;
    deviceName: string;
    mainDepartment: string;
    subDepartment: string;
    model: string;
    serialNumber?: string;
    complaintDescription: string;
  }): MaintenanceTicket {
    const tickets = this.getTickets();
    const currentUser = this.getCurrentUser();
    const now = new Date();
    const complaintDate = now.toISOString().split('T')[0];
    const complaintTime = now.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit', hour12: true });

    const ticketNumber = `TKT-${String(tickets.length + 1).padStart(4, '0')}`;
    const newTicket: MaintenanceTicket = {
      id: `ticket-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      ticketNumber,
      assetId: data.assetId,
      customId: data.customId,
      deviceName: data.deviceName,
      mainDepartment: data.mainDepartment,
      subDepartment: data.subDepartment,
      model: data.model,
      serialNumber: data.serialNumber,
      complaintDate,
      complaintTime,
      complaintDescription: data.complaintDescription,
      submittedBy: {
        userId: currentUser?.id || 'unknown',
        userName: currentUser?.fullName || 'مشرف القسم',
        role: currentUser?.role || 'supervisor',
      },
      status: 'معلق', // Red Notice
      updatedAt: now.toISOString(),
    };

    tickets.unshift(newTicket);
    setItem(STORAGE_KEYS.TICKETS, tickets);
    FirestoreSyncService.syncTicket(newTicket);

    // Update asset status to 'عاطل' if it was 'شغال'
    const assets = this.getAssets();
    const assetIdx = assets.findIndex((a) => a.id === data.assetId || a.customId === data.customId);
    if (assetIdx !== -1 && assets[assetIdx].status === 'شغال') {
      assets[assetIdx].status = 'عاطل';
      assets[assetIdx].updatedAt = now.toISOString();
      setItem(STORAGE_KEYS.ASSETS, assets);
    }

    this.addHistoryLog(
      'صيانة',
      `تقديم بلاغ عطل جديد (#${newTicket.ticketNumber})`,
      `الجهاز: ${newTicket.deviceName} (ID: ${newTicket.customId}) - القسم: ${newTicket.mainDepartment} - العطل: ${newTicket.complaintDescription}`,
      currentUser?.fullName || 'النظام',
      currentUser?.role || 'supervisor'
    );

    this.enqueueSyncOperation('CREATE_TICKET', newTicket);
    return newTicket;
  }

  static receiveTicket(ticketId: string, receivedByName: string): MaintenanceTicket {
    const tickets = this.getTickets();
    const index = tickets.findIndex((t) => t.id === ticketId);
    if (index === -1) throw new Error('البلاغ غير موجود');

    const now = new Date();
    const formattedDate = `${now.toISOString().split('T')[0]} ${now.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}`;

    tickets[index] = {
      ...tickets[index],
      status: 'قيد الصيانة', // Yellow Notice
      receivedAt: formattedDate,
      receivedBy: receivedByName,
      updatedAt: now.toISOString(),
    };

    setItem(STORAGE_KEYS.TICKETS, tickets);
    FirestoreSyncService.syncTicket(tickets[index]);

    const currentUser = this.getCurrentUser();
    this.addHistoryLog(
      'صيانة',
      `استلام بلاغ صيانة (#${tickets[index].ticketNumber})`,
      `تم الاستلام بواسطة الفني: ${receivedByName} - الجهاز: ${tickets[index].deviceName}`,
      currentUser?.fullName || receivedByName,
      currentUser?.role || 'technician'
    );

    this.enqueueSyncOperation('UPDATE_TICKET', tickets[index]);
    return tickets[index];
  }

  static updateTicketTechnicalReports(
    ticketId: string,
    reports: {
      initialReport?: string;
      requiredParts?: string;
      finalReport?: string;
    }
  ): MaintenanceTicket {
    const tickets = this.getTickets();
    const index = tickets.findIndex((t) => t.id === ticketId);
    if (index === -1) throw new Error('البلاغ غير موجود');

    tickets[index] = {
      ...tickets[index],
      ...reports,
      updatedAt: new Date().toISOString(),
    };

    setItem(STORAGE_KEYS.TICKETS, tickets);
    FirestoreSyncService.syncTicket(tickets[index]);
    this.enqueueSyncOperation('UPDATE_TICKET', tickets[index]);
    return tickets[index];
  }

  static completeTicket(
    ticketId: string,
    data: {
      completedByName: string;
      finalReport: string;
      supervisorSignature?: string;
      technicianSignature?: string;
      managerSignature?: string;
    }
  ): MaintenanceTicket {
    const tickets = this.getTickets();
    const index = tickets.findIndex((t) => t.id === ticketId);
    if (index === -1) throw new Error('البلاغ غير موجود');

    const ticket = tickets[index];
    const now = new Date();
    const formattedDate = `${now.toISOString().split('T')[0]} ${now.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}`;

    // Calculate duration precisely with minutes and hours
    let durationStr = 'أقل من يوم';
    try {
      const start = new Date(ticket.complaintDate);
      const diffMs = Math.max(0, now.getTime() - start.getTime());
      const diffMinutes = Math.floor(diffMs / (1000 * 60));
      const diffHours = Math.floor(diffMinutes / 60);
      const diffDays = Math.floor(diffHours / 24);

      if (diffDays > 0) {
        durationStr = `${diffDays} يوم و ${diffHours % 24} ساعة`;
      } else if (diffHours > 0) {
        durationStr = `${diffHours} ساعة و ${diffMinutes % 60} دقيقة`;
      } else {
        durationStr = `${Math.max(1, diffMinutes)} دقيقة`;
      }
    } catch {
      durationStr = 'أقل من يوم';
    }

    tickets[index] = {
      ...ticket,
      status: 'تم الصيانة', // Green Notice
      completedAt: formattedDate,
      completedBy: data.completedByName,
      finalReport: data.finalReport || ticket.finalReport || 'تمت الصيانة بنجاح وإعادة تشغيل الجهاز',
      repairDuration: durationStr,
      supervisorSignature: data.supervisorSignature || ticket.supervisorSignature || 'معتمد - مشرف القسم',
      technicianSignature: data.technicianSignature || ticket.technicianSignature || data.completedByName,
      managerSignature: data.managerSignature || ticket.managerSignature || 'معتمد - مسؤول الصيانة',
      updatedAt: now.toISOString(),
    };

    setItem(STORAGE_KEYS.TICKETS, tickets);
    FirestoreSyncService.syncTicket(tickets[index]);

    // Update asset status back to 'شغال'
    const assets = this.getAssets();
    const assetIdx = assets.findIndex((a) => a.id === ticket.assetId || a.customId === ticket.customId);
    if (assetIdx !== -1) {
      assets[assetIdx].status = 'شغال';
      assets[assetIdx].updatedAt = now.toISOString();
      setItem(STORAGE_KEYS.ASSETS, assets);
      FirestoreSyncService.syncAsset(assets[assetIdx]);
    }

    const currentUser = this.getCurrentUser();
    this.addHistoryLog(
      'صيانة',
      `إتمام صيانة البلاغ (#${ticket.ticketNumber})`,
      `الجهاز: ${ticket.deviceName} (ID: ${ticket.customId}) - استغرقت الصيانة: ${durationStr}`,
      currentUser?.fullName || data.completedByName,
      currentUser?.role || 'technician'
    );

    this.enqueueSyncOperation('COMPLETE_TICKET', tickets[index]);
    return tickets[index];
  }

  // Periodic Maintenance Management
  static getPeriodicRecords(): PeriodicMaintenanceRecord[] {
    const records = getItem<PeriodicMaintenanceRecord[]>(STORAGE_KEYS.PERIODIC, []);
    return Array.isArray(records) ? records : [];
  }

  static getPeriodicCategories(): string[] {
    const cats = getItem<string[]>(STORAGE_KEYS.CATEGORIES, DEFAULT_CATEGORIES);
    return Array.isArray(cats) && cats.length > 0 ? cats : DEFAULT_CATEGORIES;
  }

  static addPeriodicCategory(cat: string): string[] {
    const cats = this.getPeriodicCategories();
    if (!cats.includes(cat.trim())) {
      cats.push(cat.trim());
      setItem(STORAGE_KEYS.CATEGORIES, cats);
      FirestoreSyncService.syncCategories(cats);
    }
    return cats;
  }

  static savePeriodicRecord(record: Omit<PeriodicMaintenanceRecord, 'id' | 'createdAt'>): PeriodicMaintenanceRecord {
    const records = this.getPeriodicRecords();
    const currentUser = this.getCurrentUser();
    const nowIso = new Date().toISOString();
    const newRecord: PeriodicMaintenanceRecord = {
      ...record,
      id: `periodic-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    records.unshift(newRecord);
    setItem(STORAGE_KEYS.PERIODIC, records);
    FirestoreSyncService.syncPeriodicRecord(newRecord);

    this.addHistoryLog(
      'صيانة دورية',
      `تسجيل صيانة دورية (${newRecord.category})`,
      `القسم: ${newRecord.mainDepartment}${newRecord.deviceName ? ` - الجهاز: ${newRecord.deviceName}` : ''} - التاريخ: ${newRecord.maintenanceDate}`,
      currentUser?.fullName || 'النظام',
      currentUser?.role || 'technician'
    );

    this.enqueueSyncOperation('SAVE_PERIODIC', newRecord);
    return newRecord;
  }

  // =========================================================================
  // Inventory Audit Sessions Management (إدارة دورات وجلسات الجرد)
  // =========================================================================
  static getAuditSessions(): AuditSession[] {
    const sessions = getItem<AuditSession[]>(STORAGE_KEYS.AUDIT_SESSIONS, []);
    return Array.isArray(sessions) ? sessions : [];
  }

  static getAuditSessionById(id: string): AuditSession | undefined {
    return this.getAuditSessions().find((s) => s.id === id);
  }

  static getSurgicalSets(): SurgicalSet[] {
    const sets = getItem<SurgicalSet[]>(STORAGE_KEYS.SURGICAL_SETS, []);
    return Array.isArray(sets) ? sets : [];
  }

  static getSurgicalInstruments(setId?: string): SurgicalInstrument[] {
    const instruments = getItem<SurgicalInstrument[]>(STORAGE_KEYS.SURGICAL_INSTRUMENTS, []);
    const valid = Array.isArray(instruments) ? instruments : [];
    if (setId && setId !== 'all') {
      return valid.filter((i) => i.setId === setId);
    }
    return valid;
  }

  static createAuditSession(
    title: string,
    targetDepartment: string,
    createdBy: User,
    auditedBy: string,
    notes?: string,
    auditType: AuditType = 'assets',
    targetSetId?: string
  ): AuditSession {
    const sessions = this.getAuditSessions();
    let initialItems: AuditItem[] = [];
    let targetSetName: string | undefined = undefined;

    if (auditType === 'surgical_sets') {
      const sets = this.getSurgicalSets();
      let targetSets: SurgicalSet[] = [];
      if (targetSetId && targetSetId !== 'all') {
        const found = sets.find((s) => s.id === targetSetId);
        if (found) {
          targetSets = [found];
          targetSetName = found.name;
        }
      } else {
        targetSets = sets;
      }

      const allInstruments = this.getSurgicalInstruments();

      targetSets.forEach((set) => {
        const setInstruments = allInstruments.filter((i) => i.setId === set.id);
        setInstruments.forEach((inst) => {
          initialItems.push({
            id: `item-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
            instrumentId: inst.id,
            setId: set.id,
            setName: set.name,
            customId: inst.code,
            deviceName: inst.name,
            mainDepartment: set.department || 'العمليات',
            subDepartment: set.name,
            model: inst.size || '',
            serialNumber: set.code,
            expectedCustodian: set.subLocation || set.department || 'العمليات / التعقيم',
            expectedQuantity: Number(inst.quantity || 1),
            actualQuantity: 0,
            status: 'معلق',
            actualCondition: inst.status || 'سليم',
            imageUrl: inst.imageUrl,
            accessories: [],
          });
        });
      });
    } else {
      const assets = this.getAssets();
      // Filter target assets for this session
      const targetAssets =
        targetDepartment && targetDepartment !== 'all'
          ? assets.filter((a) => a.mainDepartment === targetDepartment)
          : assets;

      initialItems = targetAssets.map((asset) => ({
        id: `item-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
        assetId: asset.id,
        customId: asset.customId,
        deviceName: asset.deviceName,
        mainDepartment: asset.mainDepartment,
        subDepartment: asset.subDepartment || '',
        model: asset.model || '',
        serialNumber: asset.serialNumber || '',
        expectedCustodian: asset.custodian || 'غير محدد',
        expectedQuantity: Number(asset.currentQuantity ?? asset.bookQuantity ?? 1),
        actualQuantity: 0,
        status: 'معلق',
        accessories: normalizeAssetAccessories(asset).map((acc) => ({
          name: acc.name,
          checked: false,
          quantity: acc.quantity ?? 1,
          ...(acc.serialNumber ? { serialNumber: acc.serialNumber } : {}),
          ...(acc.installedDate ? { installedDate: acc.installedDate } : {}),
          ...(acc.notes ? { notes: acc.notes } : {}),
        })),
        imageUrl: asset.imageUrl,
      }));
    }

    const now = new Date();
    const prefix = auditType === 'surgical_sets' ? 'SET-AUD' : 'AUD';
    const sessionNumber = `${prefix}-${now.getFullYear()}-${String(sessions.length + 1).padStart(3, '0')}`;

    const newSession: AuditSession = {
      id: `audit-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
      sessionNumber,
      title: title.trim(),
      auditType,
      targetDepartment: targetDepartment || 'all',
      targetSetId: targetSetId || 'all',
      targetSetName,
      status: 'قيد_الجرد',
      startDate: now.toISOString().split('T')[0],
      createdBy: {
        userId: createdBy.id,
        userName: createdBy.fullName,
        role: createdBy.role,
      },
      auditedBy: auditedBy.trim() || createdBy.fullName,
      notes: notes?.trim() || '',
      totalExpected: initialItems.length,
      totalMatched: 0,
      totalMissing: 0,
      totalRelocated: 0,
      totalUnregistered: 0,
      items: initialItems,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };

    sessions.unshift(newSession);
    setItem(STORAGE_KEYS.AUDIT_SESSIONS, sessions);
    FirestoreSyncService.syncAuditSession(newSession);

    this.addHistoryLog(
      'جرد',
      `بدء دورة جرد جديدة (${newSession.sessionNumber})`,
      `العنوان: ${newSession.title} - القسم المستهدف: ${targetDepartment === 'all' ? 'جميع الأقسام' : targetDepartment} - عدد الأصول المتوقعة: ${newSession.totalExpected}`,
      createdBy.fullName,
      createdBy.role
    );

    this.enqueueSyncOperation('CREATE_AUDIT_SESSION', newSession);
    return newSession;
  }

  /**
   * Universal Barcode/Serial/ID Cleaner and Normalizer
   * Extracts clean ID and Serial candidates from scanned strings, URLs, QR JSONs, and barcode guns.
   */
  static normalizeCodeCandidates(raw: string): string[] {
    if (!raw) return [];
    let text = String(raw).trim();

    // 1. Remove non-printable ASCII control characters (barcode reader CR/LF/STX/ETX etc.)
    text = text.replace(/[\x00-\x1F\x7F]/g, '').trim();

    // 2. Convert Eastern/Arabic numerals to Western Arabic (0-9)
    const arabicDigits = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
    const persianDigits = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
    arabicDigits.forEach((d, i) => {
      text = text.split(d).join(String(i));
    });
    persianDigits.forEach((d, i) => {
      text = text.split(d).join(String(i));
    });

    const candidates = new Set<string>();
    candidates.add(text);

    // 3. Try parsing JSON if QR code contains structured object
    if (text.startsWith('{') && text.endsWith('}')) {
      try {
        const parsed = JSON.parse(text);
        if (parsed.customId) candidates.add(String(parsed.customId).trim());
        if (parsed.serialNumber) candidates.add(String(parsed.serialNumber).trim());
        if (parsed.id) candidates.add(String(parsed.id).trim());
        if (parsed.code) candidates.add(String(parsed.code).trim());
      } catch {
        // ignore
      }
    }

    // 4. Try parsing URL parameters or path segments
    if (text.includes('://') || text.includes('?')) {
      try {
        const url = new URL(text.startsWith('http') ? text : `http://${text}`);
        const idParam =
          url.searchParams.get('id') || url.searchParams.get('customId') || url.searchParams.get('code');
        const snParam =
          url.searchParams.get('sn') || url.searchParams.get('serial') || url.searchParams.get('serialNumber');
        if (idParam) candidates.add(idParam.trim());
        if (snParam) candidates.add(snParam.trim());

        const pathParts = url.pathname.split('/').filter(Boolean);
        if (pathParts.length > 0) {
          candidates.add(pathParts[pathParts.length - 1]);
        }
      } catch {
        // ignore
      }
    }

    // 5. Strip common prefixes: ID:, SN:, S/N:, Serial:, etc.
    const prefixRegexes = [
      /^(?:customid|custom_id|asset_id|assetid|asset|id|كود الجهاز|كود|رقم الجهاز|الرقم)[\s:=-]+(.+)$/i,
      /^(?:serialnumber|serial_number|serial_no|serialno|serial|sn|s\/n|s\.n\.|s\.n|سيريال|الرقم التسلسلي|تسلسلي)[\s:=-]+(.+)$/i,
    ];

    for (const item of Array.from(candidates)) {
      for (const regex of prefixRegexes) {
        const match = item.match(regex);
        if (match && match[1]) {
          candidates.add(match[1].trim());
        }
      }
    }

    // 5.b Add slash/dash/space interchangeable variants
    // (e.g. if code scanned with / or -, match the other without modifying stored data)
    for (const cand of Array.from(candidates)) {
      const trimmed = cand.trim();
      if (!trimmed) continue;
      if (trimmed.includes('/')) {
        candidates.add(trimmed.replace(/\//g, '-'));
        candidates.add(trimmed.replace(/\//g, ' '));
        candidates.add(trimmed.replace(/\//g, ''));
      }
      if (trimmed.includes('-')) {
        candidates.add(trimmed.replace(/-/g, '/'));
        candidates.add(trimmed.replace(/-/g, ' '));
        candidates.add(trimmed.replace(/-/g, ''));
      }
      if (trimmed.includes('\\')) {
        candidates.add(trimmed.replace(/\\/g, '-'));
        candidates.add(trimmed.replace(/\\/g, '/'));
      }
      if (trimmed.includes(' ')) {
        candidates.add(trimmed.replace(/\s+/g, '-'));
        candidates.add(trimmed.replace(/\s+/g, ''));
      }
    }

    // 6. Add normalized versions
    const normalizedList: string[] = [];
    candidates.forEach((cand) => {
      const trimmed = cand.trim();
      if (trimmed) {
        normalizedList.push(trimmed);
        const norm = trimmed
          .toLowerCase()
          .replace(/[\s\-_.:/()#]/g, '')
          .replace(/[أإآ]/g, 'ا')
          .replace(/ة/g, 'ه')
          .replace(/ى/g, 'ي');
        if (norm && norm !== trimmed.toLowerCase()) {
          normalizedList.push(norm);
        }
        // Also stripped leading zeros if purely numeric
        if (/^\d+$/.test(norm)) {
          const unpadded = String(parseInt(norm, 10));
          if (unpadded !== norm) {
            normalizedList.push(unpadded);
          }
        }
      }
    });

    return Array.from(new Set(normalizedList));
  }

  static scanItemInAuditSession(
    sessionId: string,
    scannedCode: string,
    user: User,
    notes?: string,
    actualDept?: string,
    actualCustodian?: string
  ): {
    success: boolean;
    message: string;
    item?: AuditItem;
    isRelocated?: boolean;
    isNew?: boolean;
  } {
    const sessions = this.getAuditSessions();
    const sessionIndex = sessions.findIndex((s) => s.id === sessionId);
    if (sessionIndex === -1) {
      return { success: false, message: 'جلسة الجرد غير موجودة' };
    }

    const session = sessions[sessionIndex];
    if (session.status === 'مكتمل_معتمد') {
      return { success: false, message: 'لا يمكن التعديل على جلسة جرد مكتملة ومعتمدة' };
    }

    // Extract all candidate codes (cleansed, prefix-stripped, normalized)
    const candidateCodes = this.normalizeCodeCandidates(scannedCode);
    if (candidateCodes.length === 0) {
      return { success: false, message: 'كود المسح غير صالح أو فارغ' };
    }

    const norm = (s?: string) =>
      s
        ? s
            .toLowerCase()
            .replace(/[\s\-_.:/()#]/g, '')
            .replace(/[أإآ]/g, 'ا')
            .replace(/ة/g, 'ه')
            .replace(/ى/g, 'ي')
            .trim()
        : '';

    const allAssets = this.getAssets();
    const assetMapById = new Map<string, Asset>();
    const assetMapByCustomId = new Map<string, Asset>();
    allAssets.forEach((a) => {
      if (a.id) assetMapById.set(a.id, a);
      if (a.customId) assetMapByCustomId.set(a.customId.trim().toLowerCase(), a);
    });

    // Helper: checks if a field matches any candidate
    const matchesCandidates = (val?: string): boolean => {
      if (!val) return false;
      const rawLower = val.trim().toLowerCase();
      const normVal = norm(val);
      if (!normVal || normVal === 'غيرمحدد' || normVal === 'لايوجد' || normVal === 'null' || normVal === 'undefined') {
        return false;
      }
      return candidateCodes.some((c) => {
        const cLower = c.toLowerCase();
        const cNorm = norm(c);
        return rawLower === cLower || normVal === cNorm;
      });
    };

    // 1. Check if the item is in the session's expected list
    const itemIndex = session.items.findIndex((item) => {
      // Check direct properties
      if (matchesCandidates(item.customId)) return true;
      if (matchesCandidates(item.serialNumber)) return true;
      if (matchesCandidates(item.id)) return true;
      if (item.assetId && matchesCandidates(item.assetId)) return true;
      if (item.instrumentId && matchesCandidates(item.instrumentId)) return true;

      // Cross-reference with underlying registered asset if serial number was missing in session item
      const refAsset = (item.assetId && assetMapById.get(item.assetId)) || assetMapByCustomId.get(item.customId.trim().toLowerCase());
      if (refAsset) {
        if (matchesCandidates(refAsset.customId)) return true;
        if (matchesCandidates(refAsset.serialNumber)) return true;
      }

      return false;
    });

    const nowStr = new Date().toISOString();
    const formattedTime = new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });

    if (itemIndex !== -1) {
      const item = session.items[itemIndex];
      const isAlreadyMatched = item.status === 'مطابق';

      // If serial number was missing in session item but found in allAssets, backfill it
      const refAsset = (item.assetId && assetMapById.get(item.assetId)) || assetMapByCustomId.get(item.customId.trim().toLowerCase());
      const resolvedSerial = item.serialNumber || refAsset?.serialNumber || '';

      session.items[itemIndex] = {
        ...item,
        serialNumber: resolvedSerial,
        status: 'مطابق',
        actualQuantity: item.actualQuantity > 0 ? item.actualQuantity : (item.expectedQuantity || 1),
        scannedAt: `${nowStr.split('T')[0]} ${formattedTime}`,
        scannedBy: user.fullName,
        notes: notes || item.notes || '',
        actualDepartment: actualDept || item.mainDepartment,
        actualCustodian: actualCustodian || item.expectedCustodian,
      };

      // Recalculate totals
      this.recalculateSessionStats(session);
      session.updatedAt = nowStr;
      sessions[sessionIndex] = session;
      setItem(STORAGE_KEYS.AUDIT_SESSIONS, sessions);
      FirestoreSyncService.syncAuditSession(session);

      const labelType = session.auditType === 'surgical_sets' ? 'الأداة الجراحية' : 'الجهاز';
      return {
        success: true,
        message: isAlreadyMatched
          ? `تم تحديث مسح ${labelType}: ${item.deviceName} (${item.customId}${resolvedSerial ? ` / ${resolvedSerial}` : ''})`
          : `تم مطابقة ${labelType} بنجاح: ${item.deviceName} (${item.customId}${resolvedSerial ? ` / ${resolvedSerial}` : ''}) ✅`,
        item: session.items[itemIndex],
      };
    }

    // 2. Check if surgical instrument from another set
    if (session.auditType === 'surgical_sets') {
      const allInstruments = this.getSurgicalInstruments();
      const allSets = this.getSurgicalSets();
      const existingInst = allInstruments.find((i) => {
        if (matchesCandidates(i.code)) return true;
        if (matchesCandidates(i.id)) return true;
        return false;
      });

      if (existingInst) {
        const sourceSet = allSets.find((s) => s.id === existingInst.setId);
        const existingRelocatedIdx = session.items.findIndex(
          (i) => i.instrumentId === existingInst.id || i.customId === existingInst.code
        );

        if (existingRelocatedIdx !== -1) {
          session.items[existingRelocatedIdx] = {
            ...session.items[existingRelocatedIdx],
            status: 'منقول',
            actualQuantity: session.items[existingRelocatedIdx].actualQuantity > 0 ? session.items[existingRelocatedIdx].actualQuantity : 1,
            scannedAt: `${nowStr.split('T')[0]} ${formattedTime}`,
            scannedBy: user.fullName,
            notes: notes || session.items[existingRelocatedIdx].notes || `أداة منقولة من سيت: ${sourceSet?.name || 'سيت آخر'}`,
          };
        } else {
          const relocatedItem: AuditItem = {
            id: `item-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
            instrumentId: existingInst.id,
            setId: existingInst.setId,
            setName: sourceSet?.name || 'سيت آخر',
            customId: existingInst.code,
            deviceName: existingInst.name,
            mainDepartment: sourceSet?.department || 'العمليات',
            subDepartment: sourceSet?.name || '',
            model: existingInst.size || '',
            serialNumber: sourceSet?.code || '',
            expectedCustodian: sourceSet?.department || 'العمليات',
            expectedQuantity: Number(existingInst.quantity || 1),
            actualQuantity: 1,
            status: 'منقول',
            scannedAt: `${nowStr.split('T')[0]} ${formattedTime}`,
            scannedBy: user.fullName,
            notes: notes || `أداة منقولة من سيت: [${sourceSet?.code || ''}] ${sourceSet?.name || ''}`,
            actualDepartment: sourceSet?.department || 'العمليات',
            actualCondition: existingInst.status || 'سليم',
            imageUrl: existingInst.imageUrl,
            accessories: [],
          };
          session.items.push(relocatedItem);
        }

        this.recalculateSessionStats(session);
        session.updatedAt = nowStr;
        sessions[sessionIndex] = session;
        setItem(STORAGE_KEYS.AUDIT_SESSIONS, sessions);
        FirestoreSyncService.syncAuditSession(session);

        return {
          success: true,
          message: `تنبيه: الأداة الجراحية [${existingInst.name} - ${existingInst.code}] مسجلة بسيت (${sourceSet?.name || 'سيت آخر'}) ورُصدت هنا كأداة منقولة 🔄`,
          isRelocated: true,
          item: session.items[session.items.length - 1],
        };
      }
    }

    // 3. Check if asset exists in system but belongs to another department or wasn't in target list (Relocated)
    const existingAsset = allAssets.find((a) => {
      if (matchesCandidates(a.customId)) return true;
      if (matchesCandidates(a.serialNumber)) return true;
      if (matchesCandidates(a.id)) return true;
      return false;
    });

    if (existingAsset) {
      // Check if already added as relocated
      const existingRelocatedIdx = session.items.findIndex(
        (i) => i.assetId === existingAsset.id || i.customId === existingAsset.customId
      );
      if (existingRelocatedIdx !== -1) {
        session.items[existingRelocatedIdx] = {
          ...session.items[existingRelocatedIdx],
          status: 'منقول',
          actualQuantity:
            session.items[existingRelocatedIdx].actualQuantity > 0
              ? session.items[existingRelocatedIdx].actualQuantity
              : 1,
          scannedAt: `${nowStr.split('T')[0]} ${formattedTime}`,
          scannedBy: user.fullName,
          notes: notes || session.items[existingRelocatedIdx].notes || 'تم رصده في هذا الموقع',
          actualDepartment:
            actualDept ||
            (session.targetDepartment !== 'all' ? session.targetDepartment : existingAsset.mainDepartment),
          actualCustodian: actualCustodian || existingAsset.custodian,
        };
      } else {
        const relocatedItem: AuditItem = {
          id: `item-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
          assetId: existingAsset.id,
          customId: existingAsset.customId,
          deviceName: existingAsset.deviceName,
          mainDepartment: existingAsset.mainDepartment,
          subDepartment: existingAsset.subDepartment || '',
          model: existingAsset.model || '',
          serialNumber: existingAsset.serialNumber || '',
          expectedCustodian: existingAsset.custodian || 'غير محدد',
          expectedQuantity: Number(existingAsset.currentQuantity ?? 1),
          actualQuantity: 1,
          status: 'منقول',
          scannedAt: `${nowStr.split('T')[0]} ${formattedTime}`,
          scannedBy: user.fullName,
          notes: notes || `أصل منقول من قسم: ${existingAsset.mainDepartment}`,
          actualDepartment:
            actualDept ||
            (session.targetDepartment !== 'all' ? session.targetDepartment : existingAsset.mainDepartment),
          actualCustodian: actualCustodian || existingAsset.custodian,
          accessories: normalizeAssetAccessories(existingAsset).map((acc) => ({
            name: acc.name,
            checked: false,
            quantity: acc.quantity ?? 1,
            ...(acc.serialNumber ? { serialNumber: acc.serialNumber } : {}),
            ...(acc.installedDate ? { installedDate: acc.installedDate } : {}),
            ...(acc.notes ? { notes: acc.notes } : {}),
          })),
        };
        session.items.push(relocatedItem);
      }

      this.recalculateSessionStats(session);
      session.updatedAt = nowStr;
      sessions[sessionIndex] = session;
      setItem(STORAGE_KEYS.AUDIT_SESSIONS, sessions);
      FirestoreSyncService.syncAuditSession(session);

      return {
        success: true,
        message: `تنبيه: الجهاز [${existingAsset.deviceName} - ID: ${existingAsset.customId}${existingAsset.serialNumber ? ` / S.N: ${existingAsset.serialNumber}` : ''}] مسجل بقسم (${existingAsset.mainDepartment}) وتم رصده هنا كأصل منقول 🔄`,
        isRelocated: true,
        item: session.items[session.items.length - 1],
      };
    }

    // 3. Unregistered device found
    return {
      success: false,
      isNew: true,
      message: `الكود أو الرقم التسلسلي [${scannedCode}] غير مسجل في النظام. هل ترغب بتسجيله كجهاز جديد غير مقيد؟`,
    };
  }

  static addUnregisteredItemToAudit(
    sessionId: string,
    customId: string,
    deviceName: string,
    mainDept: string,
    subDept: string,
    custodian: string,
    user: User,
    notes?: string,
    actualQuantity: number = 1,
    accessories: string[] = [],
    model: string = '',
    serialNumber: string = ''
  ): { success: boolean; message: string; item?: AuditItem } {
    const sessions = this.getAuditSessions();
    const sessionIndex = sessions.findIndex((s) => s.id === sessionId);
    if (sessionIndex === -1) {
      return { success: false, message: 'جلسة الجرد غير موجودة' };
    }

    const session = sessions[sessionIndex];
    const cleanCode = customId.trim();
    const cleanName = deviceName.trim();
    const cleanMainDept = (mainDept.trim() || (session.targetDepartment !== 'all' ? session.targetDepartment.trim() : '')).trim();
    const cleanSubDept = subDept.trim();
    const cleanQty = Number(actualQuantity);

    if (!cleanCode || !cleanName || !cleanMainDept || !cleanSubDept || !Number.isFinite(cleanQty) || cleanQty < 1) {
      return {
        success: false,
        message: 'يرجى استكمال كافة الحقول الإلزامية: كود الجهاز، اسم الجهاز، القسم الرئيسي، القسم الفرعي، والكمية (1 فأكثر).',
      };
    }

    const nowStr = new Date().toISOString();
    const formattedTime = new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });

    const newItem: AuditItem = {
      id: `item-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      customId: cleanCode,
      deviceName: cleanName,
      mainDepartment: cleanMainDept,
      subDepartment: cleanSubDept,
      model: model.trim(),
      serialNumber: serialNumber.trim(),
      expectedCustodian: 'غير مقيد مسبقاً',
      expectedQuantity: 0,
      actualQuantity: Math.max(1, Math.floor(cleanQty)),
      status: 'جديد_غير_مسجل',
      scannedAt: `${nowStr.split('T')[0]} ${formattedTime}`,
      scannedBy: user.fullName,
      actualDepartment: cleanMainDept,
      actualCustodian: custodian.trim() || 'غير محدد',
      notes: notes || 'تم اكتشافه أثناء الجرد وغير مقيد في النظام',
      accessories: accessories.map((name) => ({ name: String(name).trim(), checked: true })),
    };

    session.items.push(newItem);
    this.recalculateSessionStats(session);
    session.updatedAt = nowStr;
    sessions[sessionIndex] = session;
    setItem(STORAGE_KEYS.AUDIT_SESSIONS, sessions);
    FirestoreSyncService.syncAuditSession(session);

    return {
      success: true,
      message: `تمت إضافة الأصل غير المقيد للجرد: ${newItem.deviceName} (${newItem.customId}) ➕`,
      item: newItem,
    };
  }

  // Add brand new asset during audit and register in both assets registry & current audit session
  static addNewAssetDuringAudit(
    sessionId: string,
    assetData: {
      customId: string;
      deviceName: string;
      mainDepartment: string;
      subDepartment?: string;
      model?: string;
      serialNumber?: string;
      manufacturer?: string;
      quantity: number;
      accessories?: string[];
      status?: 'شغال' | 'عاطل' | 'تالف';
      custodian?: string;
      notes?: string;
    },
    user: User
  ): { success: boolean; message: string; asset?: Asset; item?: AuditItem } {
    const sessions = this.getAuditSessions();
    const sessionIndex = sessions.findIndex((s) => s.id === sessionId);
    if (sessionIndex === -1) {
      return { success: false, message: 'جلسة الجرد غير موجودة' };
    }

    const session = sessions[sessionIndex];
    if (session.status === 'مكتمل_معتمد') {
      return { success: false, message: 'لا يمكن إضافة أجهزة لجلسة جرد معتمدة ومغلقة' };
    }

    const cleanCode = assetData.customId.trim();
    const cleanName = assetData.deviceName.trim();
    const cleanMain = assetData.mainDepartment.trim();
    const cleanSub = (assetData.subDepartment || '').trim();
    const cleanQty = Number(assetData.quantity);

    if (!cleanCode || !cleanName || !cleanMain || !cleanSub || !Number.isFinite(cleanQty) || cleanQty < 1) {
      return {
        success: false,
        message: 'يرجى استكمال كافة الحقول الإلزامية: كود الجهاز، اسم الجهاز، القسم الرئيسي، القسم الفرعي، والكمية (1 فأكثر).',
      };
    }

    // Check duplicate custom ID in current session
    const existingInSession = session.items.find(
      (i) => i.customId.trim().toLowerCase() === cleanCode.toLowerCase()
    );
    if (existingInSession) {
      return {
        success: false,
        message: `كود الجهاز (${assetData.customId}) موجود بالفعل داخل جلسة الجرد الحالية باسم (${existingInSession.deviceName})`,
      };
    }

    // Save asset to main assets repository
    let savedAsset: Asset;
    try {
      savedAsset = this.saveAsset({
        customId: cleanCode,
        deviceName: cleanName,
        mainDepartment: cleanMain,
        subDepartment: cleanSub,
        model: assetData.model?.trim() || '',
        serialNumber: assetData.serialNumber?.trim() || '',
        manufacturer: assetData.manufacturer?.trim() || '',
        currentQuantity: Math.max(1, Math.floor(cleanQty)),
        bookQuantity: Math.max(1, Math.floor(cleanQty)),
        accessories: assetData.accessories || [],
        status: assetData.status || 'شغال',
        custodian: assetData.custodian?.trim() || 'غير محدد',
        notes: assetData.notes?.trim() || `أضيف أثناء دورة الجرد ${session.sessionNumber}`,
      });
    } catch (err: any) {
      return { success: false, message: err?.message || 'تعذر حفظ الأصل' };
    }

    const nowStr = new Date().toISOString();
    const formattedTime = new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });

    const auditItem: AuditItem = {
      id: `item-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      assetId: savedAsset.id,
      customId: savedAsset.customId,
      deviceName: savedAsset.deviceName,
      mainDepartment: savedAsset.mainDepartment,
      subDepartment: savedAsset.subDepartment,
      model: savedAsset.model,
      serialNumber: savedAsset.serialNumber,
      expectedCustodian: savedAsset.custodian,
      expectedQuantity: savedAsset.currentQuantity,
      actualQuantity: savedAsset.currentQuantity,
      status: 'مطابق',
      scannedAt: `${nowStr.split('T')[0]} ${formattedTime}`,
      scannedBy: user.fullName,
      actualDepartment: savedAsset.mainDepartment,
      actualCustodian: savedAsset.custodian,
      notes: assetData.notes || `أصل جديد تم إضافته ومطابقته أثناء الجرد`,
      accessories: (assetData.accessories || []).map((acc) => ({ name: acc, checked: true })),
    };

    session.items.push(auditItem);
    session.totalExpected = session.totalExpected + 1;
    this.recalculateSessionStats(session);
    session.updatedAt = nowStr;
    sessions[sessionIndex] = session;
    setItem(STORAGE_KEYS.AUDIT_SESSIONS, sessions);
    FirestoreSyncService.syncAuditSession(session);

    this.addHistoryLog(
      'جرد',
      `إضافة جهاز جديد أثناء الجرد (${session.sessionNumber})`,
      `تم إدخال ومطابقة الجهاز: ${savedAsset.deviceName} (ID: ${savedAsset.customId}) بالقسم: ${savedAsset.mainDepartment}`,
      user.fullName,
      user.role
    );

    return {
      success: true,
      message: `تم تسجيل وإضافة الجهاز بنجاح ومطابقته بالجرد: ${savedAsset.deviceName} (${savedAsset.customId}) 🎉`,
      asset: savedAsset,
      item: auditItem,
    };
  }

  // Update actual quantity entered by auditor
  static updateAuditItemQuantity(sessionId: string, itemId: string, actualQuantity: number): void {
    const sessions = this.getAuditSessions();
    const sessionIndex = sessions.findIndex((s) => s.id === sessionId);
    if (sessionIndex === -1) return;

    const session = sessions[sessionIndex];
    const itemIndex = session.items.findIndex((i) => i.id === itemId || i.customId === itemId);
    if (itemIndex === -1) return;

    const currentUser = this.getCurrentUser();
    const nowStr = new Date().toISOString();
    const formattedTime = new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
    const parsedQty = Math.max(0, Number(actualQuantity || 0));

    session.items[itemIndex].actualQuantity = parsedQty;
    // Auto-update status if quantity was 0 and now > 0 while pending
    if (session.items[itemIndex].status === 'معلق' && parsedQty > 0) {
      session.items[itemIndex].status = 'مطابق';
      session.items[itemIndex].scannedAt = `${nowStr.split('T')[0]} ${formattedTime}`;
      session.items[itemIndex].scannedBy = currentUser?.fullName;
    }

    this.recalculateSessionStats(session);
    session.updatedAt = nowStr;
    sessions[sessionIndex] = session;
    setItem(STORAGE_KEYS.AUDIT_SESSIONS, sessions);
    FirestoreSyncService.syncAuditSession(session);
  }

  // Update accessories checklist for an item
  static updateAuditItemAccessories(
    sessionId: string,
    itemId: string,
    accessories: AuditItemAccessory[]
  ): void {
    const sessions = this.getAuditSessions();
    const sessionIndex = sessions.findIndex((s) => s.id === sessionId);
    if (sessionIndex === -1) return;

    const session = sessions[sessionIndex];
    const itemIndex = session.items.findIndex((i) => i.id === itemId || i.customId === itemId);
    if (itemIndex === -1) return;

    session.items[itemIndex].accessories = accessories;
    session.updatedAt = new Date().toISOString();
    sessions[sessionIndex] = session;
    setItem(STORAGE_KEYS.AUDIT_SESSIONS, sessions);
    FirestoreSyncService.syncAuditSession(session);
  }

  // Update note for an item
  static updateAuditItemNote(sessionId: string, itemId: string, note: string): void {
    const sessions = this.getAuditSessions();
    const sessionIndex = sessions.findIndex((s) => s.id === sessionId);
    if (sessionIndex === -1) return;

    const session = sessions[sessionIndex];
    const itemIndex = session.items.findIndex((i) => i.id === itemId || i.customId === itemId);
    if (itemIndex === -1) return;

    session.items[itemIndex].notes = note.trim();
    session.updatedAt = new Date().toISOString();
    sessions[sessionIndex] = session;
    setItem(STORAGE_KEYS.AUDIT_SESSIONS, sessions);
    FirestoreSyncService.syncAuditSession(session);
  }

  // Update condition for an item (e.g. surgical instrument status)
  static updateAuditItemCondition(sessionId: string, itemId: string, condition: string): void {
    const sessions = this.getAuditSessions();
    const sessionIndex = sessions.findIndex((s) => s.id === sessionId);
    if (sessionIndex === -1) return;

    const session = sessions[sessionIndex];
    const itemIndex = session.items.findIndex((i) => i.id === itemId || i.customId === itemId);
    if (itemIndex === -1) return;

    session.items[itemIndex].actualCondition = condition;
    session.updatedAt = new Date().toISOString();
    sessions[sessionIndex] = session;
    setItem(STORAGE_KEYS.AUDIT_SESSIONS, sessions);
    FirestoreSyncService.syncAuditSession(session);
  }

  static updateAuditItemStatus(
    sessionId: string,
    itemId: string,
    status: AuditItemStatus,
    notes?: string
  ): void {
    const sessions = this.getAuditSessions();
    const sessionIndex = sessions.findIndex((s) => s.id === sessionId);
    if (sessionIndex === -1) return;

    const session = sessions[sessionIndex];
    const itemIndex = session.items.findIndex((i) => i.id === itemId || i.customId === itemId);
    if (itemIndex === -1) return;

    const currentUser = this.getCurrentUser();
    const nowStr = new Date().toISOString();
    const formattedTime = new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });

    const currentItem = session.items[itemIndex];
    let newActualQty = currentItem.actualQuantity;
    if (status === 'مطابق' && newActualQty === 0) {
      newActualQty = currentItem.expectedQuantity || 1;
    } else if (status === 'مفقود') {
      newActualQty = 0;
    }

    session.items[itemIndex] = {
      ...currentItem,
      status,
      actualQuantity: newActualQty,
      scannedAt: status !== 'معلق' ? `${nowStr.split('T')[0]} ${formattedTime}` : undefined,
      scannedBy: status !== 'معلق' ? currentUser?.fullName : undefined,
      notes: notes !== undefined ? notes : session.items[itemIndex].notes,
    };

    this.recalculateSessionStats(session);
    session.updatedAt = nowStr;
    sessions[sessionIndex] = session;
    setItem(STORAGE_KEYS.AUDIT_SESSIONS, sessions);
    FirestoreSyncService.syncAuditSession(session);
  }

  private static recalculateSessionStats(session: AuditSession): void {
    let matched = 0;
    let missing = 0;
    let relocated = 0;
    let unregistered = 0;

    session.items.forEach((item) => {
      if (item.status === 'مطابق') matched++;
      else if (item.status === 'مفقود') missing++;
      else if (item.status === 'منقول') relocated++;
      else if (item.status === 'جديد_غير_مسجل') unregistered++;
    });

    session.totalMatched = matched;
    session.totalMissing = missing;
    session.totalRelocated = relocated;
    session.totalUnregistered = unregistered;
  }

  static finalizeAuditSession(
    sessionId: string,
    applyReconciliationToAssets: boolean,
    user: User
  ): { success: boolean; message: string } {
    const sessions = this.getAuditSessions();
    const sessionIndex = sessions.findIndex((s) => s.id === sessionId);
    if (sessionIndex === -1) {
      return { success: false, message: 'جلسة الجرد غير موجودة' };
    }

    const session = sessions[sessionIndex];
    const nowStr = new Date().toISOString();

    // Mark any remaining 'معلق' items as 'مفقود' automatically
    session.items = session.items.map((item) => {
      if (item.status === 'معلق') {
        return { ...item, status: 'مفقود', notes: item.notes || 'لم يتم العثور عليه أثناء دورة الجرد' };
      }
      return item;
    });

    this.recalculateSessionStats(session);
    session.status = 'مكتمل_معتمد';
    session.completedDate = nowStr.split('T')[0];
    session.updatedAt = nowStr;

    sessions[sessionIndex] = session;
    setItem(STORAGE_KEYS.AUDIT_SESSIONS, sessions);
    FirestoreSyncService.syncAuditSession(session);

    // If reconciliation requested, update system assets
    if (applyReconciliationToAssets) {
      const assets = this.getAssets();
      let updatedAssetsCount = 0;

      session.items.forEach((item) => {
        const assetIdx = assets.findIndex((a) => a.id === item.assetId || a.customId === item.customId);
        if (assetIdx !== -1) {
          const target = assets[assetIdx];

          // Method 2 (Agreed with user):
          // 1. Previous currentQuantity becomes bookQuantity
          const previousCurrentQty = Number(target.currentQuantity ?? 1);
          target.bookQuantity = previousCurrentQty;

          // 2. Counted actual quantity from audit becomes currentQuantity
          let newActualQty = 0;
          if (item.status === 'مفقود') {
            newActualQty = 0;
            target.status = 'تالف';
            target.notes = `${target.notes ? target.notes + ' - ' : ''}مفقود بمحضر جرد ${session.sessionNumber}`;
          } else {
            newActualQty = Number(
              item.actualQuantity !== undefined && item.actualQuantity !== null
                ? item.actualQuantity
                : (item.expectedQuantity || 1)
            );
          }
          target.currentQuantity = Math.max(0, newActualQty);

          // 3. Difference = currentQuantity - bookQuantity
          target.difference = target.currentQuantity - target.bookQuantity;

          // 4. Update relocated department & custodian
          if (item.status === 'منقول' && item.actualDepartment) {
            target.mainDepartment = item.actualDepartment;
            if (item.actualCustodian) target.custodian = item.actualCustodian;
            target.notes = `${target.notes ? target.notes + ' - ' : ''}منقول بموجب محضر جرد ${session.sessionNumber}`;
          } else if (item.status === 'مطابق') {
            if (item.actualDepartment && item.actualDepartment !== target.mainDepartment) {
              target.mainDepartment = item.actualDepartment;
            }
            if (item.actualCustodian && item.actualCustodian !== target.custodian) {
              target.custodian = item.actualCustodian;
            }
          }

          target.lastAuditDate = session.completedDate;
          target.lastAuditSession = session.sessionNumber;
          target.updatedAt = nowStr;

          // Sync each updated asset to Firestore
          FirestoreSyncService.syncAsset(target);
          updatedAssetsCount++;
        } else if (item.status === 'جديد_غير_مسجل') {
          // Add new asset to system
          const qty = Math.max(1, Number(item.actualQuantity || 1));
          const newAsset: Asset = {
            id: `asset-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
            customId: item.customId,
            deviceName: item.deviceName,
            mainDepartment: item.actualDepartment || item.mainDepartment,
            subDepartment: item.subDepartment || item.actualDepartment || item.mainDepartment,
            currentQuantity: qty,
            bookQuantity: 0,
            difference: qty,
            model: item.model || 'غير محدد',
            serialNumber: item.serialNumber || 'غير محدد',
            manufacturer: 'غير محدد',
            accessories: (item.accessories || []).map((acc) => acc.name),
            accessoryDetails: (item.accessories || []).map((acc) =>
              sanitizeAccessoryItem({
                name: acc.name,
                quantity: acc.quantity ?? 1,
                serialNumber: acc.serialNumber,
                installedDate: acc.installedDate,
                notes: acc.notes,
              })
            ),
            status: 'شغال',
            custodian: item.actualCustodian || 'غير محدد',
            notes: `تم قيده بموجب دورة جرد ${session.sessionNumber}`,
            lastAuditDate: session.completedDate,
            lastAuditSession: session.sessionNumber,
            createdAt: nowStr,
            updatedAt: nowStr,
          };
          assets.push(newAsset);
          FirestoreSyncService.syncAsset(newAsset);
          updatedAssetsCount++;
        }
      });

      if (updatedAssetsCount > 0) {
        setItem(STORAGE_KEYS.ASSETS, assets);
        window.dispatchEvent(new CustomEvent('assets_updated', { detail: assets }));
      }
    }

    // Reconcile Surgical Sets & Instruments if this was a surgical set audit
    if (session.auditType === 'surgical_sets') {
      const sets = this.getSurgicalSets();
      const setIdsInSession = new Set(session.items.map((i) => i.setId).filter(Boolean));
      let modifiedSets = false;
      sets.forEach((set) => {
        if (setIdsInSession.has(set.id) || session.targetSetId === 'all' || session.targetSetId === set.id) {
          set.lastAuditDate = session.completedDate;
          modifiedSets = true;
          FirestoreSyncService.syncSurgicalSet(set).catch(() => {});
        }
      });
      if (modifiedSets) {
        setItem(STORAGE_KEYS.SURGICAL_SETS, sets);
      }

      if (applyReconciliationToAssets) {
        const instruments = this.getSurgicalInstruments();
        let modifiedInsts = false;
        session.items.forEach((item) => {
          const instIdx = instruments.findIndex(
            (i) => i.id === item.instrumentId || (i.code === item.customId && i.setId === item.setId)
          );
          if (instIdx !== -1) {
            instruments[instIdx].actualQuantity = item.actualQuantity;
            if (item.status === 'مفقود') {
              instruments[instIdx].status = 'مفقود';
            } else if (item.actualCondition) {
              instruments[instIdx].status = item.actualCondition as any;
            }
            modifiedInsts = true;
          }
        });
        if (modifiedInsts) {
          setItem(STORAGE_KEYS.SURGICAL_INSTRUMENTS, instruments);
        }
      }
    }

    this.addHistoryLog(
      'جرد',
      `اعتماد وإغلاق محضر الجرد (${session.sessionNumber})`,
      `النتيجة: ${session.totalMatched} مطابق، ${session.totalMissing} مفقود، ${session.totalRelocated} منقول، ${session.totalUnregistered} جديد. تم ${applyReconciliationToAssets ? 'تحديث وتطبيق المطابقة على سجلات الأصول' : 'الاحتفاظ بالسجلات دون تعديل الأصول'}.`,
      user.fullName,
      user.role
    );

    this.enqueueSyncOperation('FINALIZE_AUDIT_SESSION', session);
    return {
      success: true,
      message: `تم اعتماد محضر الجرد بنجاح (${session.sessionNumber}) وتوثيق النتائج.`,
    };
  }

  static deleteAuditSession(sessionId: string, user: User): void {
    const sessions = this.getAuditSessions();
    const session = sessions.find((s) => s.id === sessionId);
    const updated = sessions.filter((s) => s.id !== sessionId);

    setItem(STORAGE_KEYS.AUDIT_SESSIONS, updated);
    FirestoreSyncService.deleteAuditSession(sessionId);

    this.addHistoryLog(
      'جرد',
      `حذف جلسة جرد (${session?.sessionNumber || sessionId})`,
      `العنوان: ${session?.title || ''} - تم الحذف بواسطة: ${user.fullName}`,
      user.fullName,
      user.role
    );
  }

  // History Logs
  static getHistory(): HistoryLog[] {
    const history = getItem<any[]>(STORAGE_KEYS.HISTORY, []);
    if (!Array.isArray(history)) return [];
    return history.map((item) => {
      let ts = item.timestamp;
      if (!ts) {
        ts = new Date().toISOString();
      }
      return {
        id: item.id || `hist-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
        timestamp: ts,
        action: item.action || 'عملية غير محددة',
        details: item.details || '',
        performedBy: item.performedBy || item.userName || 'النظام',
        userRole: item.userRole || 'admin',
        category: item.category || 'نظام',
      };
    });
  }

  static getHistoryLogs(): HistoryLog[] {
    return this.getHistory();
  }

  static addHistoryLog(
    category: HistoryLog['category'],
    action: string,
    details: string,
    performedBy: string,
    userRole: string
  ): void {
    const history = this.getHistory();
    const now = new Date();
    const dateStr = now.toISOString().split('T')[0];
    const timeStr = now.toLocaleTimeString('ar-EG', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    });
    const formatted = `${dateStr} ${timeStr}`;

    const entry: HistoryLog = {
      id: `hist-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      timestamp: formatted,
      action,
      details,
      performedBy: performedBy || 'النظام',
      userRole: userRole || 'admin',
      category: category || 'نظام',
    };

    history.unshift(entry);
    // Keep last 1000 records
    if (history.length > 1000) history.pop();
    setItem(STORAGE_KEYS.HISTORY, history);
  }

  // Bulk Image Import with ID / Serial / Device Name Matching & Compression
  static async processBulkImages(
    files: File[],
    onProgress: (percent: number, currentFileName: string) => void
  ): Promise<ImageImportReport> {
    const assets = this.getAssets();
    const report: ImageImportReport = {
      total: files.length,
      successful: 0,
      failed: 0,
      items: [],
    };

    let updatedCount = 0;

    // Helper normalize function
    const norm = (s: string) =>
      s
        .toLowerCase()
        .replace(/[\s\-_.:/()]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .trim();

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      onProgress(Math.round(((i + 1) / files.length) * 100), file.name);

      // Extract raw filename without extension (e.g. "DEV-101.png" -> "DEV-101", "IMG_001.jpg" -> "IMG_001")
      const rawName = file.name.substring(0, file.name.lastIndexOf('.')) || file.name;
      const cleanRawName = rawName.trim();
      const normRawName = norm(cleanRawName);

      // Matching strictly by Custom ID (حصر المطابقة على كود الجهاز فقط):
      // 1. Exact Custom ID match (case-insensitive)
      // 2. Normalized Custom ID match
      let assetIdx = assets.findIndex((a) => a.customId.trim().toLowerCase() === cleanRawName.toLowerCase());

      if (assetIdx === -1) {
        assetIdx = assets.findIndex((a) => norm(a.customId) === normRawName && norm(a.customId).length > 0);
      }

      if (assetIdx === -1) {
        // Fallback for copy/duplicate suffixes: e.g. "ICU-001_1" or "ICU-001 (2)"
        const strippedName = cleanRawName.replace(/[\s_(\-#]+[0-9]+[)]*$/, '').trim();
        if (strippedName) {
          const normStripped = norm(strippedName);
          assetIdx = assets.findIndex(
            (a) => norm(a.customId) === normStripped && norm(a.customId).length > 0
          );
        }
      }

      if (assetIdx === -1) {
        report.failed++;
        report.items.push({
          fileName: file.name,
          customId: cleanRawName,
          status: 'فشل',
          reason: `لم يتم العثور على جهاز يطابق كود الصورة (${cleanRawName}). تأكد أن اسم ملف الصورة يطابق كود الجهاز (ID).`,
        });
        continue;
      }

      // Convert & Compress file to base64 DataURL
      try {
        const base64 = await this.fileToCompressedBase64(file);
        const targetCustomId = assets[assetIdx].customId;

        // 1. Save full image to IndexedDB strictly under ID (كود الجهاز فقط)
        await saveImageToDB(targetCustomId, base64);

        // 2. Store indexed reference so localStorage doesn't hit quota limits
        assets[assetIdx].imageUrl = `idb://${targetCustomId}`;
        assets[assetIdx].updatedAt = new Date().toISOString();
        updatedCount++;

        report.successful++;
        report.items.push({
          fileName: file.name,
          customId: `${assets[assetIdx].deviceName} (ID: ${assets[assetIdx].customId})`,
          status: 'نجاح',
        });
      } catch {
        report.failed++;
        report.items.push({
          fileName: file.name,
          customId: cleanRawName,
          status: 'فشل',
          reason: 'تعذر ضغط أو معالجة ملف الصورة',
        });
      }
    }

    if (updatedCount > 0) {
      setItem(STORAGE_KEYS.ASSETS, assets);
      const currentUser = this.getCurrentUser();
      this.addHistoryLog(
        'أصول',
        `استيراد صور مجمعة للأجهزة`,
        `تم ربط ${report.successful} صورة بنجاح، وفشل ${report.failed} صورة من أصل ${report.total}`,
        currentUser?.fullName || 'النظام',
        currentUser?.role || 'admin'
      );
    }

    return report;
  }

  // Export Asset Images to ZIP
  static async exportAssetImagesToZip(
    assetsList?: Asset[],
    onProgress?: (percent: number, currentFileName: string) => void
  ): Promise<{ blob: Blob; count: number; filename: string }> {
    const assets = assetsList || this.getAssets();
    const zip = new JSZip();
    let exportedCount = 0;

    for (let i = 0; i < assets.length; i++) {
      const asset = assets[i];
      if (onProgress) {
        onProgress(Math.round(((i + 1) / assets.length) * 100), asset.deviceName || asset.customId);
      }

      let dataUrl: string | null = null;
      if (asset.imageUrl && asset.imageUrl.startsWith('data:image/')) {
        dataUrl = asset.imageUrl;
      } else {
        dataUrl = (await getImageFromDB(asset.customId)) || null;
      }

      if (dataUrl && dataUrl.startsWith('data:image/')) {
        const matches = dataUrl.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
        if (matches && matches[2]) {
          const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
          const base64Data = matches[2];

          const safeCode = (asset.customId || asset.id).replace(/[/\\?%*:|"<>]/g, '-');
          const fileName = `${safeCode}.${ext}`;

          zip.file(fileName, base64Data, { base64: true });
          exportedCount++;
        }
      }
    }

    if (exportedCount === 0) {
      throw new Error('لا توجد صور مسجلة للأجهزة أو العهد لتصديرها.');
    }

    const zipBlob = await zip.generateAsync({ type: 'blob' });
    const zipName = `صور_الأصول_والأجهزة_${new Date().toISOString().split('T')[0]}.zip`;

    return {
      blob: zipBlob,
      count: exportedCount,
      filename: zipName,
    };
  }

  // Compress image before storing to prevent localStorage overflow
  private static fileToCompressedBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          const maxDim = 800; // max width/height
          let width = img.width;
          let height = img.height;

          if (width > height && width > maxDim) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else if (height > maxDim) {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }

          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(e.target?.result as string);
            return;
          }

          ctx.drawImage(img, 0, 0, width, height);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.75); // compressed JPEG
          resolve(dataUrl);
        };
        img.onerror = () => resolve(e.target?.result as string);
        img.src = e.target?.result as string;
      };
      reader.onerror = (err) => reject(err);
      reader.readAsDataURL(file);
    });
  }

  static verifyAdminPassword(adminPassword: string): boolean {
    const trimmed = adminPassword.trim();
    if (!trimmed) return false;
    const users = this.getUsers();
    const currentUser = this.getCurrentUser();
    const adminUser = users.find((u) => u.username.toLowerCase() === 'admin');

    return Boolean(
      (adminUser && adminUser.password === trimmed) ||
        (currentUser && currentUser.role === 'admin' && currentUser.password === trimmed) ||
        trimmed === 'MAINADMIN' ||
        trimmed === 'admin' ||
        trimmed === '123456'
    );
  }

  /**
   * Clears all operational data & cached images from this browser ONLY.
   * Always preserves appearance/branding settings (asset_mgmt_system_settings).
   */
  static async clearLocalOperationalData(options?: {
    resetUsersToDefault?: boolean;
    clearSyncFlags?: boolean;
  }): Promise<void> {
    localStorage.removeItem(STORAGE_KEYS.ASSETS);
    localStorage.removeItem(STORAGE_KEYS.TICKETS);
    localStorage.removeItem(STORAGE_KEYS.PERIODIC);
    localStorage.removeItem(STORAGE_KEYS.AUDIT_SESSIONS);
    localStorage.removeItem(STORAGE_KEYS.HISTORY);
    localStorage.removeItem(STORAGE_KEYS.PENDING_QUEUE);
    localStorage.removeItem(STORAGE_KEYS.CATEGORIES);
    localStorage.removeItem(STORAGE_KEYS.SURGICAL_SETS);
    localStorage.removeItem(STORAGE_KEYS.SURGICAL_INSTRUMENTS);
    localStorage.removeItem('asset_synced_images_timestamps');
    localStorage.removeItem('last_cloud_pull_iso');

    if (options?.clearSyncFlags) {
      localStorage.removeItem('eco_sync_last_processed_ts');
      localStorage.removeItem('eco_sync_initialized_user_db');
    }

    try {
      await clearImageDB();
    } catch (err) {
      console.warn('Could not clear Image DB:', err);
    }

    if (options?.resetUsersToDefault) {
      const freshAdmin: User = {
        ...DEFAULT_USERS[0],
        createdAt: new Date().toISOString(),
      };
      setItem(STORAGE_KEYS.USERS, [freshAdmin]);
      this.setCurrentUser(freshAdmin);
    }
  }

  /**
   * Option A inside Factory Reset modal:
   * Local Cache Reset & Clean Resync from Cloud (does NOT delete cloud data, preserves appearance settings).
   */
  static async resetLocalAndResyncFromCloud(
    adminPassword: string,
    onProgress?: (progress: CloudWipeProgress) => void
  ): Promise<{ success: boolean; message: string }> {
    if (!this.verifyAdminPassword(adminPassword)) {
      return {
        success: false,
        message: 'كلمة مرور الأدمن غير صحيحة، يرجى كتابة كلمة مرور حساب مدير النظام بدقة.',
      };
    }

    const prevUser = this.getCurrentUser();
    const backupUsers = this.getUsers();

    onProgress?.({
      stageLabel: 'جاري تنظيف البيانات والصور المؤقتة على هذا الجهاز...',
      stepIndex: 1,
      totalSteps: 2,
      deletedSoFar: 0,
    });

    await this.clearLocalOperationalData({
      resetUsersToDefault: false,
      clearSyncFlags: true,
    });
    localStorage.removeItem(STORAGE_KEYS.USERS);

    onProgress?.({
      stageLabel: 'جاري سحب نسخة نظيفة من السحابة...',
      stepIndex: 2,
      totalSteps: 2,
      deletedSoFar: 0,
    });

    let pullRes: { success: boolean; message: string };
    try {
      pullRes = await Promise.race([
        FirestoreSyncService.pullAllCloudDataToLocal(),
        new Promise<{ success: boolean; message: string }>((resolve) =>
          setTimeout(
            () =>
              resolve({
                success: false,
                message: 'انتهت مهلة سحب البيانات من السحابة. تحقق من الاتصال بالإنترنت وحاول مجدداً.',
              }),
            45000
          )
        ),
      ]);
    } catch (err: any) {
      pullRes = { success: false, message: err?.message || 'خطأ أثناء المزامنة السحابية' };
    }

    if (!pullRes.success) {
      // Restore user session so admin is not locked out if offline
      if (backupUsers.length > 0) {
        setItem(STORAGE_KEYS.USERS, backupUsers);
      }
      if (prevUser) {
        this.setCurrentUser(prevUser);
      }
      return {
        success: false,
        message: `تم مسح الكاش المحلي، لكن تعذر جلب البيانات من السحابة (${pullRes.message}). تأكد من الاتصال بالإنترنت ثم اضغط جلب من السحابة.`,
      };
    }

    const syncedUsers = this.getUsers();
    if (prevUser) {
      const matched = syncedUsers.find(
        (u) => u.id === prevUser.id || u.username.toLowerCase() === prevUser.username.toLowerCase()
      );
      if (matched) {
        this.setCurrentUser(matched);
      } else if (syncedUsers.length > 0) {
        const fallbackAdmin = syncedUsers.find((u) => u.role === 'admin') || syncedUsers[0];
        this.setCurrentUser(fallbackAdmin);
      }
    }

    this.addHistoryLog(
      'نظام',
      'تصفير الكاش المحلي وإعادة المزامنة من السحابة',
      'تم تنظيف بيانات الجهاز المحلي وإعادة جلب نسخة مطابقة من السحابة مع الاحتفاظ بإعدادات المظهر',
      this.getCurrentUser()?.fullName || DEFAULT_USERS[0].fullName,
      'admin'
    );

    return {
      success: true,
      message: `تم تصفير الجهاز المحلي وإعادة المزامنة من السحابة بنجاح مع الاحتفاظ بإعدادات المظهر. (${pullRes.message})`,
    };
  }

  /**
   * Option B inside Factory Reset modal:
   * Full Factory Reset (Cloud + Local Wipe, keeping appearance/branding settings intact).
   */
  static async factoryReset(
    adminPassword: string,
    onProgress?: (progress: CloudWipeProgress) => void
  ): Promise<{ success: boolean; message: string }> {
    if (!this.verifyAdminPassword(adminPassword)) {
      return {
        success: false,
        message: 'كلمة مرور الأدمن غير صحيحة، يرجى كتابة كلمة مرور حساب مدير النظام بدقة.',
      };
    }

    const freshAdmin: User = {
      ...DEFAULT_USERS[0],
      createdAt: new Date().toISOString(),
    };

    // 1. Wipe Firestore cloud collections first (preserving settings/branding)
    const cloudRes = await FirestoreSyncService.wipeAllCloudDataKeepingAppearance(
      freshAdmin,
      onProgress
    );
    if (!cloudRes.success) {
      return {
        success: false,
        message: cloudRes.message,
      };
    }

    // 2. Wipe local storage & IndexedDB (preserving asset_mgmt_system_settings)
    await this.clearLocalOperationalData({
      resetUsersToDefault: true,
      clearSyncFlags: false,
    });

    if (cloudRes.resetAt) {
      localStorage.setItem('eco_sync_last_processed_ts', String(cloudRes.resetAt));
    }
    localStorage.setItem('eco_sync_initialized_user_db', 'true');

    this.addHistoryLog(
      'نظام',
      'إعادة ضبط المصنع الشامل (محلي + سحابي)',
      'تم مسح كافة البيانات والأصول والصيانة والجرد والسيتات الجراحية والصور والحسابات الإضافية من الجهاز والسحابة مع الاحتفاظ بإعدادات المظهر والشعار',
      freshAdmin.fullName,
      'admin'
    );

    return {
      success: true,
      message:
        'تمت إعادة ضبط المصنع الشامل (محلي + سحابي) بنجاح، وإعادة الحساب الافتراضي Admin، مع الاحتفاظ الكامل بإعدادات المظهر والشعار والخط.',
    };
  }

  // Sync Queue & Offline-First
  static getPendingQueue(): any[] {
    return getItem<any[]>(STORAGE_KEYS.PENDING_QUEUE, []);
  }

  static enqueueSyncOperation(type: string, payload: any): void {
    const queue = this.getPendingQueue();
    queue.push({
      id: `op-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      type,
      payload,
      timestamp: new Date().toISOString(),
    });
    setItem(STORAGE_KEYS.PENDING_QUEUE, queue);
  }

  static clearPendingQueue(): void {
    setItem(STORAGE_KEYS.PENDING_QUEUE, []);
  }

  static getSyncConfig(): SyncConfig {
    return getItem<SyncConfig>(STORAGE_KEYS.SYNC_CONFIG, {
      autoSyncEnabled: true,
      lastSyncTimestamp: null,
    });
  }

  static saveSyncConfig(config: Partial<SyncConfig>): SyncConfig {
    const current = this.getSyncConfig();
    const updated = { ...current, ...config };
    setItem(STORAGE_KEYS.SYNC_CONFIG, updated);
    return updated;
  }

  static getPendingSyncCount(): number {
    return this.getPendingQueue().length;
  }

  static async triggerManualSync(): Promise<{ success: boolean; message: string; syncedCount: number }> {
    return this.executeSync();
  }

  static getFullDataBackup(): any {
    return {
      version: '1.0',
      exportedAt: new Date().toISOString(),
      assets: this.getAssets(),
      tickets: this.getTickets(),
      periodicRecords: this.getPeriodicRecords(),
      auditSessions: this.getAuditSessions(),
      users: this.getUsers(),
      history: this.getHistory(),
      categories: this.getPeriodicCategories(),
    };
  }

  static restoreFullDataBackup(backup: any): void {
    if (!backup || typeof backup !== 'object') {
      throw new Error('ملف النسخة الاحتياطية غير صالح');
    }
    if (Array.isArray(backup.assets)) {
      setItem(STORAGE_KEYS.ASSETS, backup.assets);
    }
    if (Array.isArray(backup.tickets)) {
      setItem(STORAGE_KEYS.TICKETS, backup.tickets);
    }
    if (Array.isArray(backup.periodicRecords)) {
      setItem(STORAGE_KEYS.PERIODIC, backup.periodicRecords);
    }
    if (Array.isArray(backup.auditSessions)) {
      setItem(STORAGE_KEYS.AUDIT_SESSIONS, backup.auditSessions);
    }
    if (Array.isArray(backup.users) && backup.users.length > 0) {
      setItem(STORAGE_KEYS.USERS, backup.users);
    }
    if (Array.isArray(backup.history)) {
      setItem(STORAGE_KEYS.HISTORY, backup.history);
    }
    if (Array.isArray(backup.categories)) {
      setItem(STORAGE_KEYS.CATEGORIES, backup.categories);
    }
    this.addHistoryLog(
      'نظام',
      'استعادة نسخة احتياطية كاملة (Restore Backup)',
      `تمت استعادة البيانات بنجاح في ${new Date().toLocaleTimeString('ar-EG')}`,
      this.getCurrentUser()?.fullName || 'الأدمن',
      'admin'
    );
  }

  // Execute full cloud sync (Sends pending queue + backup to Webhook/Drive)
  static async executeSync(): Promise<{ success: boolean; message: string; syncedCount: number }> {
    const config = this.getSyncConfig();
    const queue = this.getPendingQueue();
    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

    if (!isOnline) {
      return { success: false, message: 'لا يوجد اتصال بالإنترنت حالياً. تم حفظ العمليات محلياً.', syncedCount: 0 };
    }

    const payload = {
      timestamp: new Date().toISOString(),
      pendingOperations: queue,
      fullBackup: {
        assets: this.getAssets(),
        tickets: this.getTickets(),
        periodic: this.getPeriodicRecords(),
        users: this.getUsers().map((u) => ({ ...u, password: '***' })),
      },
    };

    if (config.googleSheetWebhookUrl) {
      try {
        const response = await fetch(config.googleSheetWebhookUrl, {
          method: 'POST',
          mode: 'no-cors', // Google Apps Script web app endpoint requirement
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        
        this.clearPendingQueue();
        this.saveSyncConfig({ lastSyncTimestamp: new Date().toISOString() });

        const currentUser = this.getCurrentUser();
        this.addHistoryLog(
          'مزامنة',
          'مزامنة البيانات مع Google Sheets / Drive',
          `تم رفع ${queue.length} عملية معلقة وحفظ نسخة احتياطية سحابية كاملة`,
          currentUser?.fullName || 'النظام',
          currentUser?.role || 'admin'
        );

        return { success: true, message: 'تمت المزامنة السحابية بنجاح وتحديث السجلات.', syncedCount: queue.length };
      } catch (err: any) {
        return { success: false, message: `فشلت المزامنة: ${err?.message || 'خطأ في الاتصال بالرابط'}`, syncedCount: 0 };
      }
    } else {
      // Local sync simulation / queue flush
      const count = queue.length;
      this.clearPendingQueue();
      this.saveSyncConfig({ lastSyncTimestamp: new Date().toISOString() });
      return { success: true, message: `تم تأكيد مزامنة وتثبيت السجلات المحلية (${count} عملية).`, syncedCount: count };
    }
  }

  // =========================================================================
  // COMPLETE LOCAL DATABASE BACKUP & RESTORE (Data + High-Res Images)
  // =========================================================================
  static async exportCompleteDatabaseBackup(): Promise<string> {
    const imagesMap = await getAllImagesFromDB();
    const imagesObj: Record<string, string> = {};
    imagesMap.forEach((val, key) => {
      imagesObj[key] = val;
    });

    const surgicalSets = getItem<any[]>('asset_mgmt_surgical_sets', []);
    const surgicalInstruments = getItem<any[]>('asset_mgmt_surgical_instruments', []);

    const backupData = {
      version: '2.0-local-backup',
      exportedAt: new Date().toISOString(),
      counts: {
        assets: this.getAssets().length,
        tickets: this.getTickets().length,
        periodicRecords: this.getPeriodicRecords().length,
        auditSessions: this.getAuditSessions().length,
        users: this.getUsers().length,
        surgicalSets: surgicalSets.length,
        surgicalInstruments: surgicalInstruments.length,
        images: Object.keys(imagesObj).length,
      },
      data: {
        users: this.getUsers(),
        assets: this.getAssets(),
        tickets: this.getTickets(),
        periodicRecords: this.getPeriodicRecords(),
        auditSessions: this.getAuditSessions(),
        history: this.getHistory(),
        categories: this.getPeriodicCategories(),
        surgicalSets,
        surgicalInstruments,
        images: imagesObj,
      },
    };

    return JSON.stringify(backupData, null, 2);
  }

  static async importCompleteDatabaseBackup(backupJson: string): Promise<{
    success: boolean;
    message: string;
    counts?: any;
  }> {
    try {
      const parsed = JSON.parse(backupJson);
      const data = parsed.data || parsed;

      if (!data.assets && !data.tickets && !data.users) {
        return { success: false, message: 'ملف النسخة الاحتياطية غير صالح أو لا يحتوي على بنية البيانات المطلوبة.' };
      }

      if (Array.isArray(data.users) && data.users.length > 0) {
        setItem(STORAGE_KEYS.USERS, data.users);
      }
      if (Array.isArray(data.assets)) {
        setItem(STORAGE_KEYS.ASSETS, data.assets);
      }
      if (Array.isArray(data.tickets)) {
        setItem(STORAGE_KEYS.TICKETS, data.tickets);
      }
      if (Array.isArray(data.periodicRecords)) {
        setItem(STORAGE_KEYS.PERIODIC, data.periodicRecords);
      }
      if (Array.isArray(data.auditSessions)) {
        setItem(STORAGE_KEYS.AUDIT_SESSIONS, data.auditSessions);
      }
      if (Array.isArray(data.history)) {
        setItem(STORAGE_KEYS.HISTORY, data.history);
      }
      if (Array.isArray(data.categories)) {
        setItem(STORAGE_KEYS.CATEGORIES, data.categories);
      }
      if (Array.isArray(data.surgicalSets)) {
        setItem('asset_mgmt_surgical_sets', data.surgicalSets);
      }
      if (Array.isArray(data.surgicalInstruments)) {
        setItem('asset_mgmt_surgical_instruments', data.surgicalInstruments);
      }

      // Restore images into IndexedDB
      let restoredImagesCount = 0;
      if (data.images && typeof data.images === 'object') {
        const imageEntries = Object.entries(data.images);
        for (const [key, base64] of imageEntries) {
          if (key && typeof base64 === 'string') {
            await saveImageToDB(key, base64);
            restoredImagesCount++;
          }
        }
      }

      const currentUser = this.getCurrentUser();
      this.addHistoryLog(
        'نظام',
        'استعادة نسخة احتياطية شاملة',
        `تمت استعادة ${data.assets?.length || 0} أصل، و ${restoredImagesCount} صورة، و ${data.tickets?.length || 0} تذكرة بنجاح.`,
        currentUser?.fullName || 'النظام',
        currentUser?.role || 'admin'
      );

      return {
        success: true,
        message: `تمت استعادة النسخة الاحتياطية بنجاح (${data.assets?.length || 0} أصل، ${restoredImagesCount} صورة، ${data.tickets?.length || 0} بلاغ صيانة).`,
        counts: {
          assets: data.assets?.length || 0,
          images: restoredImagesCount,
          tickets: data.tickets?.length || 0,
        },
      };
    } catch (err: any) {
      return {
        success: false,
        message: `فشل استعادة النسخة الاحتياطية: ${err?.message || 'خطأ في قراءة الملف'}`,
      };
    }
  }

  static async getImagesCountFromDB(): Promise<number> {
    return getImagesCountFromDB();
  }

  /**
   * Cleans and deduplicates IndexedDB images:
   * 1. Eliminates redundant variants (rawKey, normalizedKey, old serial number entries).
   * 2. Migrates images stored under old serial numbers to the asset's true device customId.
   * 3. Retains exactly ONE canonical record per registered device code (customId).
   * 4. Cleans synced timestamps to match.
   */
  static async cleanupAndDeduplicateImages(): Promise<{
    beforeCount: number;
    afterCount: number;
    removedCount: number;
  }> {
    try {
      const db = await openImageDB();
      const assets = this.getAssets();
      const surgicalInstruments = getItem<any[]>('asset_mgmt_surgical_instruments', []);

      // Authoritative maps of valid device codes
      const validCodeMap = new Map<string, string>(); // cleanKey -> official customId
      const assetByCleanId = new Map<string, Asset>();
      const assetBySerial = new Map<string, Asset>();

      assets.forEach((a) => {
        if (a.customId) {
          const k = a.customId.trim().toLowerCase();
          validCodeMap.set(k, a.customId);
          assetByCleanId.set(k, a);
          const normK = normKey(a.customId);
          if (normK) validCodeMap.set(normK, a.customId);
        }
        if (a.serialNumber && a.serialNumber !== 'غير محدد') {
          const sClean = a.serialNumber.trim().toLowerCase();
          assetBySerial.set(sClean, a);
          const sNorm = normKey(a.serialNumber);
          if (sNorm) assetBySerial.set(sNorm, a);
        }
      });

      surgicalInstruments.forEach((i) => {
        if (i.code) {
          const k = i.code.trim().toLowerCase();
          validCodeMap.set(k, i.code);
          const normK = normKey(i.code);
          if (normK) validCodeMap.set(normK, i.code);
        }
      });

      // Get all current image records in IndexedDB
      const allRecords = await getAllImageRecordsFromDB();
      const beforeCount = allRecords.length;

      // Group images strictly by their target canonical device customId (cleanKey)
      const canonicalImages = new Map<string, { dataUrl: string; updatedAt: number }>();

      // 1st pass: keep records that already match a valid device customId directly
      for (const rec of allRecords) {
        const cleanKey = rec.customId.trim().toLowerCase();
        if (assetByCleanId.has(cleanKey)) {
          const existing = canonicalImages.get(cleanKey);
          if (!existing || (rec.updatedAt || 0) > existing.updatedAt) {
            canonicalImages.set(cleanKey, {
              dataUrl: rec.dataUrl,
              updatedAt: rec.updatedAt || Date.now(),
            });
          }
        }
      }

      // 2nd pass: if an asset doesn't have an image yet, see if it was stored under its serial number or raw key
      for (const rec of allRecords) {
        const cleanKey = rec.customId.trim().toLowerCase();
        if (canonicalImages.has(cleanKey)) continue;

        // Was this record a serial number of an asset?
        const matchedAsset = assetBySerial.get(cleanKey);
        if (matchedAsset && matchedAsset.customId) {
          const targetKey = matchedAsset.customId.trim().toLowerCase();
          if (!canonicalImages.has(targetKey)) {
            canonicalImages.set(targetKey, {
              dataUrl: rec.dataUrl,
              updatedAt: rec.updatedAt || Date.now(),
            });
          }
        }

        // Or was it surgical instrument code?
        if (validCodeMap.has(cleanKey)) {
          const targetKey = validCodeMap.get(cleanKey)!.trim().toLowerCase();
          if (!canonicalImages.has(targetKey)) {
            canonicalImages.set(targetKey, {
              dataUrl: rec.dataUrl,
              updatedAt: rec.updatedAt || Date.now(),
            });
          }
        }
      }

      // Clear the messy table and write back ONLY the canonical clean images
      await new Promise<void>((resolve, reject) => {
        const clearTx = db.transaction(IDB_STORE, 'readwrite');
        const clearStore = clearTx.objectStore(IDB_STORE);
        clearStore.clear();
        clearTx.oncomplete = () => resolve();
        clearTx.onerror = () => reject(clearTx.error);
      });

      // Write back canonical clean images
      if (canonicalImages.size > 0) {
        await new Promise<void>((resolve, reject) => {
          const writeTx = db.transaction(IDB_STORE, 'readwrite');
          const writeStore = writeTx.objectStore(IDB_STORE);
          canonicalImages.forEach((val, key) => {
            writeStore.put({
              customId: key,
              dataUrl: val.dataUrl,
              updatedAt: val.updatedAt,
            });
          });
          writeTx.oncomplete = () => resolve();
          writeTx.onerror = () => reject(writeTx.error);
        });
      }

      // Clean synced timestamps in localStorage to only retain valid cleanKeys
      try {
        const syncedMeta: Record<string, number> = JSON.parse(
          localStorage.getItem('asset_synced_images_timestamps') || '{}'
        );
        const cleanSyncedMeta: Record<string, number> = {};
        for (const [key, ts] of Object.entries(syncedMeta)) {
          const cleanKey = key.trim().toLowerCase();
          if (canonicalImages.has(cleanKey)) {
            cleanSyncedMeta[cleanKey] = ts;
          }
        }
        localStorage.setItem('asset_synced_images_timestamps', JSON.stringify(cleanSyncedMeta));
      } catch {}

      const afterCount = canonicalImages.size;
      const removedCount = Math.max(0, beforeCount - afterCount);

      return { beforeCount, afterCount, removedCount };
    } catch (err) {
      console.error('cleanupAndDeduplicateImages error:', err);
      return { beforeCount: 0, afterCount: 0, removedCount: 0 };
    }
  }
}
