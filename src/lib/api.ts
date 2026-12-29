import { Capacitor, registerPlugin } from '@capacitor/core';

const ApkDownload = registerPlugin<{ save(options: { filename: string; data: string }): Promise<void> }>('ApkDownload');
import type {
  AdminStats,
  AdminStatusResponse,
  AppCategory,
  AppRecord,
  DeveloperProfileResponse,
  DownloadHistoryRecord,
  NotificationRecord,
  PublicUser,
  ReportRecord,
  ReviewRecord,
} from '../../shared/types.ts';

// Persist the login session on this device.
const TOKEN_KEY = 'morrisons_auth_token';
let memoryToken: string | null = localStorage.getItem(TOKEN_KEY);

export function setAuthToken(token: string | null) {
  memoryToken = token;
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export function getAuthToken(): string | null {
  return memoryToken;
}

const API_BASE_URL = 'https://morrisons-mod-hub.onrender.com';

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (memoryToken) {
    headers.set('Authorization', `Bearer ${memoryToken}`);
  }
  if (!(options.body instanceof FormData) && options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
const res = await fetch(`${API_BASE_URL}${path}`, { ...options, headers });
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : null;

  if (!res.ok) {
    const message = (data && typeof data.error === 'string' && data.error) || `Request failed (${res.status})`;
    throw new Error(message);
  }
  return data as T;
}

export interface DownloadHistoryEnriched extends DownloadHistoryRecord {
  latestVersion: string;
  updateAvailable: boolean;
}

export const api = {
  // Catalog
  getCategories: () => request<{ categories: AppCategory[] }>('/api/categories'),
  getApps: (params: {
    q?: string;
    category?: string;
    group?: string;
    sort?: string;
    verified?: boolean;
    featured?: boolean;
    minRating?: number;
  } = {}) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.category && params.category !== 'all') qs.set('category', params.category);
    if (params.group) qs.set('group', params.group);
    if (params.sort) qs.set('sort', params.sort);
    if (params.verified) qs.set('verified', 'true');
    if (params.featured) qs.set('featured', 'true');
    if (params.minRating && params.minRating > 0) qs.set('minRating', String(params.minRating));
    const query = qs.toString();
    return request<{ apps: AppRecord[]; disclaimer: string }>(`/api/apps${query ? `?${query}` : ''}`);
  },
  getAppDetail: (id: string) =>
    request<{
      app: AppRecord;
      reviews: ReviewRecord[];
      updateAvailable: { installedVersion: string; latestVersion: string } | null;
    }>(`/api/apps/${encodeURIComponent(id)}`),
  getDeveloper: (username: string) =>
    request<DeveloperProfileResponse>(`/api/developers/${encodeURIComponent(username)}`),

  // Auth & Profile
  register: (payload: { username: string; displayName: string; email: string; password: string }) =>
    request<{ user: PublicUser; token: string }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  login: (payload: { identifier: string; password: string }) =>
    request<{ user: PublicUser; token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  me: () => request<{ user: PublicUser }>('/api/auth/me'),
  updateProfile: (payload: { displayName?: string; username?: string; bio?: string }) =>
    request<{ user: PublicUser }>('/api/profile', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  uploadAvatar: (file: File) => {
    const fd = new FormData();
    fd.append('avatar', file);
    return request<{ user: PublicUser }>('/api/profile/avatar', { method: 'POST', body: fd });
  },
  getMyUploads: () => request<{ apps: AppRecord[] }>('/api/profile/uploads'),
  getMyDownloads: () => request<{ downloads: DownloadHistoryEnriched[] }>('/api/profile/downloads'),
  getNotifications: () =>
    request<{ notifications: NotificationRecord[]; unreadCount: number }>('/api/notifications'),
  markAllNotificationsRead: () =>
    request<{ ok: boolean }>('/api/notifications/read-all', { method: 'POST' }),

  // Wishlist
  getWishlist: () =>
    request<{ apps: AppRecord[] }>('/api/wishlist'),
  addToWishlist: (appId: string) =>
    request<{ success: boolean }>(`/api/wishlist/${encodeURIComponent(appId)}`, {
      method: 'POST',
    }),
  removeFromWishlist: (appId: string) =>
    request<{ success: boolean }>(`/api/wishlist/${encodeURIComponent(appId)}`, {
      method: 'DELETE',
    }),

  // Submissions, Reviews, Reports
  submitApp: (formData: FormData) =>
    request<{ statusMessage: string; app: AppRecord }>('/api/apps/submit', {
      method: 'POST',
      body: formData,
    }),
  postReview: (appId: string, rating: number, comment: string) =>
    request<{ app: AppRecord; reviews: ReviewRecord[] }>(`/api/apps/${encodeURIComponent(appId)}/reviews`, {
      method: 'POST',
      body: JSON.stringify({ rating, comment }),
    }),
  reportApp: (
    appId: string,
    payload: { kind: ReportRecord['kind']; details: string; contactEmail?: string },
  ) =>
    request<{ ok: boolean; message: string }>(`/api/apps/${encodeURIComponent(appId)}/report`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Download approved APK with integrity header readout
  downloadApk: async (appId: string, fallbackName: string): Promise<{ sha256: string; sizeBytes: number }> => {
    const headers = new Headers();
    if (memoryToken) headers.set('Authorization', `Bearer ${memoryToken}`);

    const res = await fetch(`${API_BASE_URL}/api/apps/${encodeURIComponent(appId)}/download`, { headers });

    if (!res.ok) {
      const errData = await res.json().catch(() => null);
      throw new Error((errData && errData.error) || `Download failed (${res.status})`);
    }

    const sha256 = res.headers.get('X-Integrity-SHA256') || '';
    const disp = res.headers.get('Content-Disposition') || '';
    const match = disp.match(/filename="([^"]+)"/);
    const filename = (match ? match[1] : `${fallbackName}.apk`).replace(/[^a-zA-Z0-9._-]/g, '_');
    const blob = await res.blob();
    if (!blob.size) {
      throw new Error('The server returned an empty APK file. Please try again later.');
    }

    if (Capacitor.isNativePlatform()) {
      const reader = new FileReader();
      const base64 = await new Promise<string>((resolve, reject) => {
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(new Error('Could not prepare APK file'));
        reader.readAsDataURL(blob);
      });

      await ApkDownload.save({ filename, data: base64 });
    } else {
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      // Keep the object URL alive long enough for mobile browsers to finish saving it.
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    }

    return { sha256, sizeBytes: blob.size };
  },

  // Admin (MORRISON)
  getAutoImportCatalog: () => request<{ apps: Array<{ packageName: string; name: string; summary: string; description: string; developerName: string; license: string; version: string; versionCode: number; size: number; categorySlug: string; alreadyImported: boolean }> }>('/api/admin/auto-import/catalog'),
  importAutoApps: (packageNames: string[]) => request<{ createdCount: number; rejectedCount: number; rejected: Array<{ packageName: string; reason: string }> }>('/api/admin/auto-import/import', { method: 'POST', body: JSON.stringify({ packageNames }) }),
  bulkImportApks: (files: File[], metadata: unknown[]) => {
    const fd = new FormData();
    files.forEach((file) => fd.append('apks', file));
    fd.append('manifest', JSON.stringify(metadata));
    return request<{ createdCount: number; rejectedCount: number; created: Array<{ id: string; name: string }>; rejected: Array<{ name: string; reason: string }> }>('/api/admin/bulk-import', { method: 'POST', body: fd });
  },
  getAdminStatus: () => request<AdminStatusResponse>('/api/admin/status'),
  claimAdmin: (email: string, password: string) =>
    request<{ user: PublicUser; token: string }>('/api/admin/claim', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  adminPasscodeLogin: (passcode: string) =>
    request<{ user: PublicUser; token: string }>('/api/admin/passcode-login', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    }),
  getAdminDashboard: (section: string = 'apps') =>
    request<{
      stats: AdminStats;
      apps?: AppRecord[];
      users?: PublicUser[];
      categories?: AppCategory[];
      reports?: ReportRecord[];
    }>(`/api/admin/dashboard?section=${encodeURIComponent(section)}`),
    deleteAllApps: () => request<{
      message: string;
      deletedCounts: { apps: number; reviews: number; downloads: number; reports: number };
    }>('/api/admin/apps', { method: 'DELETE' }),
  inspectAdminApk: async (appId: string, name: string) => {
    const headers = new Headers();
    if (memoryToken) headers.set('Authorization', `Bearer ${memoryToken}`);
    const res = await fetch(`${API_BASE_URL}/api/admin/apps/${encodeURIComponent(appId)}/inspect-apk`, { headers });
    if (!res.ok) throw new Error('Could not retrieve quarantined APK.');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `REVIEW-${name.replace(/[^a-zA-Z0-9._-]/g, '_')}.apk`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  prepareAiApp: (appName: string, sourceUrl: string) =>
    request<{ result: {
      name: string;
      shortDescription: string;
      description: string;
      developer: string;
      version: string;
      packageName: string;
      category: string;
      sourceUrl: string;
      verificationNotes: string;
    }; status: string }>('/api/admin/ai/prepare', {
      method: 'POST',
      body: JSON.stringify({ appName, sourceUrl }),
    }),
  generateAppArtwork: (appId: string) => request<{ app: AppRecord; message: string }>(`/api/admin/apps/${encodeURIComponent(appId)}/generate-artwork`, { method: 'POST' }),
  approveApp: (appId: string) =>
    request<{ app: AppRecord }>(`/api/admin/apps/${encodeURIComponent(appId)}/approve`, { method: 'POST' }),
  rejectApp: (appId: string, reason: string) =>
    request<{ app: AppRecord }>(`/api/admin/apps/${encodeURIComponent(appId)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  removeApp: (appId: string) =>
    request<{ app: AppRecord }>(`/api/admin/apps/${encodeURIComponent(appId)}`, { method: 'DELETE' }),
  featureApp: (appId: string, isFeatured: boolean) =>
    request<{ app: AppRecord }>(`/api/admin/apps/${encodeURIComponent(appId)}/feature`, {
      method: 'PATCH',
      body: JSON.stringify({ isFeatured }),
    }),
  bumpVersion: (appId: string, version: string, changelog: string) =>
    request<{ app: AppRecord }>(`/api/admin/apps/${encodeURIComponent(appId)}/bump-version`, {
      method: 'POST',
      body: JSON.stringify({ version, changelog }),
    }),
  verifyDeveloper: (userId: string, isVerifiedDeveloper: boolean) =>
    request<{ user: PublicUser }>(`/api/admin/users/${encodeURIComponent(userId)}/verify`, {
      method: 'PATCH',
      body: JSON.stringify({ isVerifiedDeveloper }),
    }),
  seedBots: () =>
    request<{ message: string; created: number; total: number }>('/api/admin/bots/seed', {
      method: 'POST',
    }),
  setBotStatus: (botId: string, status: 'active' | 'paused') =>
    request<{ user: PublicUser }>(`/api/admin/bots/${encodeURIComponent(botId)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),
  removeBot: (botId: string) =>
    request<{ message: string }>(`/api/admin/bots/${encodeURIComponent(botId)}`, {
      method: 'DELETE',
    }),
  suspendUser: (userId: string, isSuspended: boolean) =>
    request<{ user: PublicUser }>(`/api/admin/users/${encodeURIComponent(userId)}/suspend`, {
      method: 'PATCH',
      body: JSON.stringify({ isSuspended }),
    }),
  createCategory: (payload: { name: string; group: 'games' | 'apps'; description: string }) =>
    request<{ category: AppCategory; categories: AppCategory[] }>('/api/admin/categories', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteCategory: (categoryId: string) =>
    request<{ categories: AppCategory[] }>(`/api/admin/categories/${encodeURIComponent(categoryId)}`, {
      method: 'DELETE',
    }),
  updateReport: (reportId: string, status: ReportRecord['status'], adminNote?: string) =>
    request<{ report: ReportRecord }>(`/api/admin/reports/${encodeURIComponent(reportId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status, adminNote }),
    }),
};
