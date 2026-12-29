import React, { useCallback, useEffect, useState } from 'react';
import {
  Ban,
  Check,
  Download,
  Flag,
  FolderPlus,
  RefreshCw,
  Shield,
  Sparkles,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type { AdminStats, AppCategory, AppRecord, PublicUser, ReportRecord } from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatBytes, formatCount, formatDate, statusLabel } from '../lib/format.ts';
import { SafeImage, VerifiedBadge } from './BrandMark.tsx';

interface AdminDashboardProps {
  onClose: () => void;
  onCatalogMutated: () => void;
}

function shortAppDisplayName(name: string, packageName?: string): string {
  const value = String(name || '').trim();
  const looksLikePackage = /^[a-zA-Z_$][a-zA-Z0-9_$]*(\\.[a-zA-Z_$][a-zA-Z0-9_$]*)+$/.test(value);
  if (!looksLikePackage) return value;
  const last = (packageName || value).split('.').pop() || value;
  const known: Record<string, string> = {
    textlauncher: 'Text Launcher', adfree: 'Ad-Free', filemanager: 'File Manager',
    fileexplorer: 'File Explorer', adblock: 'Ad Block', musicplayer: 'Music Player',
    videoplayer: 'Video Player', webbrowser: 'Web Browser', passwordmanager: 'Password Manager'
  };
  return known[last.toLowerCase()] || last.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ')
    .replace(/\\b\\w/g, letter => letter.toUpperCase()).slice(0, 48);
}

export const AdminDashboard: React.FC<AdminDashboardProps> = ({ onClose, onCatalogMutated }) => {
  const [tab, setTab] = useState<'apps' | 'users' | 'reports' | 'categories' | 'stats' | 'ai' | 'bots' | 'bulk' | 'auto'>('apps');
  const [aiRequest, setAiRequest] = useState('');
  const [aiSource, setAiSource] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState('');
  const [aiResult, setAiResult] = useState<Awaited<ReturnType<typeof api.prepareAiApp>>['result'] | null>(null);
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [apps, setApps] = useState<AppRecord[]>([]);
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [categories, setCategories] = useState<AppCategory[]>([]);
  const [reports, setReports] = useState<ReportRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [deletingAllApps, setDeletingAllApps] = useState(false);
  const [bulkFiles, setBulkFiles] = useState<File[]>([]);
  const [bulkManifest, setBulkManifest] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [autoApps, setAutoApps] = useState<Awaited<ReturnType<typeof api.getAutoImportCatalog>>['apps']>([]);
  const [autoSelected, setAutoSelected] = useState<string[]>([]);
  const [autoSearch, setAutoSearch] = useState('');
  const [autoBusy, setAutoBusy] = useState(false);
  const [autoLoaded, setAutoLoaded] = useState(false);

  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [bumpingId, setBumpingId] = useState<string | null>(null);
  const [bumpVersion, setBumpVersion] = useState('');
  const [bumpChangelog, setBumpChangelog] = useState('');

  const [newCatName, setNewCatName] = useState('');
  const [newCatGroup, setNewCatGroup] = useState<'games' | 'apps'>('apps');
  const [newCatDesc, setNewCatDesc] = useState('');

  const loadDashboard = useCallback(async (showLoading = true, section: 'apps' | 'users' | 'reports' | 'categories' | 'stats' | 'ai' | 'bots' | 'bulk' | 'auto' = tab) => {
    if (showLoading) setLoading(true);
    setError('');
    try {
      const res = await api.getAdminDashboard(section);
      setStats(res.stats);
      if (res.apps) setApps(res.apps);
      if (res.users) setUsers(res.users);
      if (res.categories) setCategories(res.categories);
      if (res.reports) setReports(res.reports);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load dashboard.');
    } finally {
      if (showLoading) setLoading(false);
    }
  }, [tab]);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(''), 3000);
  };

  const handleBulkImport = async () => {
    if (!bulkFiles.length) { setError('Choose at least one APK file.'); return; }
    let metadata: unknown;
    try { metadata = JSON.parse(bulkManifest); } catch { setError('Manifest must be valid JSON.'); return; }
    if (!Array.isArray(metadata) || metadata.length !== bulkFiles.length) { setError('Add exactly one metadata object per APK, in the same order.'); return; }
    setBulkBusy(true); setError('');
    try {
      const result = await api.bulkImportApks(bulkFiles, metadata);
      flash(`Imported ${result.createdCount} APK(s) to pending review. ${result.rejectedCount} rejected.`);
      setBulkFiles([]); setBulkManifest('');
      await loadDashboard(false); onCatalogMutated();
    } catch (err) { setError(err instanceof Error ? err.message : 'Bulk import failed.'); }
    finally { setBulkBusy(false); }
  };

  const handleDeleteAllApps = async () => {
    if (!window.confirm('DELETE ALL APPS? This will permanently remove every app listing, review, download record and report. User accounts and APK storage files will remain. Continue?')) return;
    setDeletingAllApps(true);
    try {
      const result = await api.deleteAllApps();
      flash(`Deleted ${result.deletedCounts.apps} apps and their related records.`);
      await loadDashboard(false);
      onCatalogMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bulk deletion failed.');
    } finally {
      setDeletingAllApps(false);
    }
  };

  const handleGenerateArtwork = async (id: string) => {
    try {
      await api.generateAppArtwork(id);
      flash('Fresh app branding generated successfully.');
      await loadDashboard(false);
      onCatalogMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Artwork generation failed.');
    }
  };

  const handleApprove = async (id: string) => {
    try {
      await api.approveApp(id);
      flash('Application approved and published for free download.');
      await loadDashboard(false);
      onCatalogMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval failed.');
    }
  };

  const handleReject = async (id: string) => {
    try {
      await api.rejectApp(id, rejectReason || 'Failed review or security check.');
      setRejectingId(null);
      setRejectReason('');
      flash('Application rejected and uploader notified.');
      await loadDashboard();
      onCatalogMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rejection failed.');
    }
  };

  const handleRemove = async (id: string) => {
    try {
      await api.removeApp(id);
      flash('Application removed from public marketplace.');
      await loadDashboard();
      onCatalogMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Remove failed.');
    }
  };

  const handleFeature = async (app: AppRecord) => {
    try {
      await api.featureApp(app.id, !app.isFeatured);
      flash(app.isFeatured ? 'Removed from Featured.' : 'Added to Featured showcase.');
      await loadDashboard();
      onCatalogMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Feature update failed.');
    }
  };

  const handleBumpVersion = async (id: string) => {
    if (!bumpVersion.trim()) return;
    try {
      await api.bumpVersion(id, bumpVersion.trim(), bumpChangelog.trim());
      setBumpingId(null);
      setBumpVersion('');
      setBumpChangelog('');
      flash('Version updated and downloaders notified.');
      await loadDashboard();
      onCatalogMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed.');
    }
  };

  const handleToggleVerify = async (u: PublicUser) => {
    try {
      await api.verifyDeveloper(u.id, !u.isVerifiedDeveloper);
      flash(u.isVerifiedDeveloper ? 'Developer badge removed.' : 'Developer verified with yellow badge.');
      await loadDashboard();
      onCatalogMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed.');
    }
  };

  const handleToggleSuspend = async (u: PublicUser) => {
    try {
      await api.suspendUser(u.id, !u.isSuspended);
      flash(u.isSuspended ? 'Account unsuspended.' : 'Account suspended.');
      await loadDashboard(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed.');
    }
  };

  const handleAddCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.createCategory({ name: newCatName, group: newCatGroup, description: newCatDesc });
      setNewCatName('');
      setNewCatDesc('');
      flash('Category created.');
      await loadDashboard();
      onCatalogMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Category error.');
    }
  };

  const handleDeleteCategory = async (id: string) => {
    try {
      await api.deleteCategory(id);
      flash('Category deleted.');
      await loadDashboard();
      onCatalogMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Cannot delete category.');
    }
  };

  const handleReportStatus = async (reportId: string, status: ReportRecord['status']) => {
    try {
      await api.updateReport(reportId, status);
      flash(`Report marked ${status}.`);
      await loadDashboard(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Report update failed.');
    }
  };

  const maxCatDownloads = Math.max(
    1,
    ...(stats?.downloadsByCategory.map((c) => c.downloads) || [1]),
  );

  return (
    <div
      className="fixed inset-0 z-50 bg-black flex flex-col overflow-hidden"
      role="dialog"
      aria-modal="true"
      aria-label="MORRISON Super Admin Dashboard"
    >
      {/* Header */}
      <header className="px-4 sm:px-6 py-4 border-b border-[#262626] flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <Shield size={20} className="text-[#FFD700] shrink-0" />
          <div className="min-w-0">
            <h1 className="text-base sm:text-lg font-bold text-white truncate">MORRISON Super Admin</h1>
            <p className="text-xs text-[#A0A0A0] truncate">Server-verified marketplace moderation</p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => loadDashboard(true, tab)}
            aria-label="Refresh dashboard"
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl bg-[#151515] hover:bg-[#222222] text-white cursor-pointer"
          >
            <RefreshCw size={18} />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="px-4 min-h-[44px] rounded-xl bg-[#FFD700] text-black font-semibold text-xs flex items-center gap-1.5 cursor-pointer"
          >
            <X size={16} />
            <span>Exit</span>
          </button>
        </div>
      </header>

      {/* Tabs */}
      <div className="px-4 sm:px-6 py-3 border-b border-[#262626] overflow-x-auto no-scrollbar shrink-0">
        <div className="flex items-center gap-2 min-w-max">
          {([
            ['apps', `Applications (${stats?.pendingApps ?? 0} pending)`],
            ['users', `Users (${stats?.totalUsers ?? 0})`],
            ['reports', `Reports (${stats?.openReports ?? 0} open)`],
            ['categories', `Categories (${categories.length})`],
            ['stats', 'Statistics'],
            ['ai', '✨ AI Importer'],
            ['bulk', 'Bulk APK Import'],
            ['auto', 'Auto App Importer'],
  ['bots', `🤖 Bots (${users.filter(u => u.isAutomatedPublisher).length})`],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`px-4 py-2 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                tab === key ? 'bg-[#FFD700] text-black' : 'bg-[#151515] text-[#A0A0A0] hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Notices */}
      {(notice || error) && (
        <div className="px-4 sm:px-6 py-2.5 bg-[#151515] border-b border-[#262626] text-xs">
          {error ? <span className="text-red-400">{error}</span> : <span className="text-[#FFD700]">{notice}</span>}
        </div>
      )}

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-6">
        <div className="max-w-6xl mx-auto">
          {loading ? (
            <p className="py-16 text-center text-sm text-[#A0A0A0]">Loading admin console…</p>
          ) : tab === 'apps' ? (
            <div className="space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 p-4 rounded-xl border border-red-900 bg-red-950/30">
                    <div>
                      <h3 className="text-sm font-bold text-red-400">Danger zone: Clear marketplace</h3>
                      <p className="text-xs text-gray-400 mt-1">Delete all app listings and related records. User accounts remain.</p>
                    </div>
                    <button onClick={handleDeleteAllApps} disabled={deletingAllApps || apps.length === 0}
                      className="px-4 py-2 rounded-lg bg-red-600 text-white text-xs font-bold disabled:opacity-40">
                      {deletingAllApps ? 'DELETING...' : 'DELETE ALL APPS'}
                    </button>
                  </div>
              {apps.length === 0 ? (
                <p className="text-sm text-[#A0A0A0]">No submissions found.</p>
              ) : (
                apps.map((app) => (
                  <div
                    key={app.id}
                    className="p-4 rounded-2xl bg-[#151515] border border-[#262626] space-y-3"
                  >
                    <div className="flex flex-col md:flex-row md:items-center gap-4">
                      <div className="flex items-center gap-3.5 min-w-0 flex-1">
                        <div className="w-14 h-14 rounded-xl overflow-hidden bg-black border border-[#262626] shrink-0">
                          <SafeImage src={app.iconUrl} alt={shortAppDisplayName(app.name, app.packageName)} className="w-full h-full object-cover" cropSquircle />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="text-sm font-semibold text-white truncate">{shortAppDisplayName(app.name, app.packageName)}</h3>
                            {app.uploaderVerified && <VerifiedBadge size={14} />}
                            <span
                              className={`text-[11px] font-semibold ${
                                app.status === 'approved'
                                  ? 'text-[#FFD700]'
                                  : app.status === 'pending'
                                    ? 'text-white'
                                    : 'text-red-400'
                              }`}
                            >
                              {statusLabel(app.status)}
                            </span>
                          </div>
                          <p className="text-xs text-[#A0A0A0] mt-0.5 tabular-nums">
                            @{app.uploaderUsername} · {app.categoryName} · v{app.version} · {formatBytes(app.apkSizeBytes)} · Scan:{' '}
                            <span className={app.scanReport.riskLevel === 'flagged' ? 'text-red-400' : 'text-[#FFD700]'}>
                              {app.scanReport.riskLevel}
                            </span>
                          </p>
                          <p className="text-[11px] font-mono text-[#707070] truncate mt-0.5">
                            SHA-256: {app.sha256}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 flex-wrap shrink-0">
                        <button
                          type="button"
                          onClick={() => api.inspectAdminApk(app.id, app.name).catch((e) => setError(e.message))}
                          className="px-3 py-2 rounded-lg bg-black border border-[#262626] hover:border-[#404040] text-xs text-white flex items-center gap-1 cursor-pointer"
                        >
                          <Download size={13} />
                          <span>Inspect</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleGenerateArtwork(app.id)}
                          className="px-3 py-2 rounded-lg bg-black border border-[#FFD700]/50 text-[#FFD700] text-xs font-semibold flex items-center gap-1 cursor-pointer"
                        >
                          <Sparkles size={14} />
                          <span>Generate Art</span>
                        </button>
                        {app.status !== 'approved' && (
                          <button
                            type="button"
                            onClick={() => handleApprove(app.id)}
                            className="px-3 py-2 rounded-lg bg-[#FFD700] hover:bg-[#f0c800] text-black text-xs font-semibold flex items-center gap-1 cursor-pointer"
                          >
                            <Check size={14} />
                            <span>Approve</span>
                          </button>
                        )}
                        {app.status === 'pending' && (
                          <button
                            type="button"
                            onClick={() => setRejectingId(rejectingId === app.id ? null : app.id)}
                            className="px-3 py-2 rounded-lg bg-black border border-red-500/40 text-red-400 text-xs flex items-center gap-1 cursor-pointer"
                          >
                            <X size={13} />
                            <span>Reject</span>
                          </button>
                        )}
                        {app.status === 'approved' && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleFeature(app)}
                              className={`px-3 py-2 rounded-lg text-xs flex items-center gap-1 cursor-pointer border ${
                                app.isFeatured
                                  ? 'bg-[#FFD700]/15 border-[#FFD700] text-[#FFD700]'
                                  : 'bg-black border-[#262626] text-[#A0A0A0] hover:text-white'
                              }`}
                            >
                              <Star size={13} className={app.isFeatured ? 'fill-[#FFD700]' : ''} />
                              <span>{app.isFeatured ? 'Featured' : 'Feature'}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setBumpingId(bumpingId === app.id ? null : app.id);
                                setBumpVersion('');
                                setBumpChangelog('');
                              }}
                              className="px-3 py-2 rounded-lg bg-black border border-[#262626] text-xs text-white cursor-pointer"
                            >
                              New Version
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemove(app.id)}
                              className="px-3 py-2 rounded-lg bg-black border border-red-500/40 text-red-400 text-xs flex items-center gap-1 cursor-pointer"
                            >
                              <Trash2 size={13} />
                              <span>Remove</span>
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {rejectingId === app.id && (
                      <div className="flex flex-col sm:flex-row gap-2 pt-3 border-t border-[#262626]">
                        <input
                          value={rejectReason}
                          onChange={(e) => setRejectReason(e.target.value)}
                          placeholder="Reason for rejection (sent to uploader)…"
                          className="flex-1 rounded-lg bg-black border border-[#262626] px-3 py-2 text-xs text-white focus:border-[#FFD700] focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => handleReject(app.id)}
                          className="px-4 py-2 rounded-lg bg-red-500 text-white text-xs font-semibold cursor-pointer"
                        >
                          Confirm Reject
                        </button>
                      </div>
                    )}

                    {bumpingId === app.id && (
                      <div className="flex flex-col sm:flex-row gap-2 pt-3 border-t border-[#262626]">
                        <input
                          value={bumpVersion}
                          onChange={(e) => setBumpVersion(e.target.value)}
                          placeholder="New version (e.g., 3.5.0)"
                          className="sm:w-40 rounded-lg bg-black border border-[#262626] px-3 py-2 text-xs font-mono text-white focus:border-[#FFD700] focus:outline-none"
                        />
                        <input
                          value={bumpChangelog}
                          onChange={(e) => setBumpChangelog(e.target.value)}
                          placeholder="Changelog for update notification…"
                          className="flex-1 rounded-lg bg-black border border-[#262626] px-3 py-2 text-xs text-white focus:border-[#FFD700] focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => handleBumpVersion(app.id)}
                          className="px-4 py-2 rounded-lg bg-[#FFD700] text-black text-xs font-semibold cursor-pointer"
                        >
                          Publish Update
                        </button>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          ) : tab === 'users' ? (
            <div className="space-y-3">
              {users.map((u) => (
                <div
                  key={u.id}
                  className="p-4 rounded-2xl bg-[#151515] border border-[#262626] flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-11 h-11 rounded-xl overflow-hidden bg-black border border-[#262626] shrink-0">
                      <SafeImage src={u.avatarUrl} alt={u.displayName} className="w-full h-full object-cover" cropSquircle />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-sm font-semibold text-white truncate">{u.displayName}</span>
                        {u.isVerifiedDeveloper && <VerifiedBadge size={14} />}
                        {u.isSuspended && <span className="text-[11px] font-semibold text-red-400">Suspended</span>}
                      </div>
                      <p className="text-xs text-[#A0A0A0] truncate">
                        @{u.username} · Joined {formatDate(u.createdAt)}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 flex-wrap">
                    <button
                      type="button"
                      onClick={() => handleToggleVerify(u)}
                      className={`px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer border ${
                        u.isVerifiedDeveloper
                          ? 'bg-[#FFD700]/15 border-[#FFD700] text-[#FFD700]'
                          : 'bg-black border-[#262626] text-white'
                      }`}
                    >
                      {u.isVerifiedDeveloper ? 'Unverify' : 'Verify Developer'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleSuspend(u)}
                      className="px-3 py-2 rounded-lg bg-black border border-red-500/40 text-red-400 text-xs flex items-center gap-1 cursor-pointer"
                    >
                      <Ban size={13} />
                      <span>{u.isSuspended ? 'Unsuspend' : 'Suspend'}</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : tab === 'reports' ? (
            <div className="space-y-3">
              {reports.length === 0 ? (
                <p className="text-sm text-[#A0A0A0]">No user or copyright reports submitted yet.</p>
              ) : (
                reports.map((rpt) => (
                  <div key={rpt.id} className="p-4 rounded-2xl bg-[#151515] border border-[#262626] space-y-2.5">
                    <div className="flex items-start justify-between gap-3 flex-wrap">
                      <div>
                        <div className="flex items-center gap-2">
                          <Flag size={14} className="text-[#FFD700]" />
                          <span className="text-sm font-semibold text-white">{rpt.appName}</span>
                          <span className="text-xs text-[#A0A0A0] uppercase font-mono">{rpt.kind}</span>
                        </div>
                        <p className="text-xs text-[#A0A0A0] mt-0.5">
                          By {rpt.reporterUsername} · {formatDate(rpt.createdAt)} · Status: <span className="text-[#FFD700]">{rpt.status}</span>
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleReportStatus(rpt.id, 'resolved')}
                          className="px-3 py-1.5 rounded-lg bg-[#FFD700] text-black text-xs font-semibold cursor-pointer"
                        >
                          Resolve
                        </button>
                        <button
                          type="button"
                          onClick={() => handleReportStatus(rpt.id, 'dismissed')}
                          className="px-3 py-1.5 rounded-lg bg-black border border-[#262626] text-xs text-[#A0A0A0] hover:text-white cursor-pointer"
                        >
                          Dismiss
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRemove(rpt.appId)}
                          className="px-3 py-1.5 rounded-lg bg-black border border-red-500/40 text-red-400 text-xs cursor-pointer"
                        >
                          Remove App
                        </button>
                      </div>
                    </div>
                    <p className="text-sm text-[#D0D0D0]">{rpt.details}</p>
                    {rpt.contactEmail && <p className="text-xs text-[#A0A0A0]">Contact: {rpt.contactEmail}</p>}
                  </div>
                ))
              )}
            </div>
          ) : tab === 'categories' ? (
            <div className="space-y-6">
              <form onSubmit={handleAddCategory} className="p-4 rounded-2xl bg-[#151515] border border-[#262626] grid grid-cols-1 sm:grid-cols-4 gap-3">
                <input
                  required
                  value={newCatName}
                  onChange={(e) => setNewCatName(e.target.value)}
                  placeholder="New category name"
                  className="rounded-xl bg-black border border-[#262626] px-3 py-2.5 text-sm text-white focus:border-[#FFD700] focus:outline-none"
                />
                <select
                  value={newCatGroup}
                  onChange={(e) => setNewCatGroup(e.target.value as 'games' | 'apps')}
                  className="rounded-xl bg-black border border-[#262626] px-3 py-2.5 text-sm text-white"
                >
                  <option value="apps">Apps tab</option>
                  <option value="games">Games tab</option>
                </select>
                <input
                  value={newCatDesc}
                  onChange={(e) => setNewCatDesc(e.target.value)}
                  placeholder="Short description"
                  className="rounded-xl bg-black border border-[#262626] px-3 py-2.5 text-sm text-white focus:border-[#FFD700] focus:outline-none"
                />
                <button
                  type="submit"
                  className="rounded-xl bg-[#FFD700] hover:bg-[#f0c800] text-black font-semibold text-sm flex items-center justify-center gap-1.5 py-2.5 cursor-pointer"
                >
                  <FolderPlus size={16} />
                  <span>Add</span>
                </button>
              </form>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {categories.map((cat) => (
                  <div key={cat.id} className="p-4 rounded-2xl bg-[#151515] border border-[#262626] flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-white truncate">{cat.name}</p>
                      <p className="text-xs text-[#A0A0A0] truncate mt-0.5">{cat.group} · {cat.description}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDeleteCategory(cat.id)}
                      aria-label={`Delete ${cat.name}`}
                      className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg bg-black border border-[#262626] hover:border-red-500/40 text-[#A0A0A0] hover:text-red-400 cursor-pointer"
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : tab === 'ai' ? (
            <div className="max-w-2xl mx-auto space-y-5">
              <div className="p-5 rounded-2xl bg-[#151515] border border-[#FFD700]/30">
                <h2 className="text-xl font-bold text-[#FFD700]">AI App Importer</h2>
                <p className="text-sm text-[#A0A0A0] mt-2">
                  Prepare app submissions for admin review. Every submission stays pending until you approve it.
                </p>
                <span className="inline-block mt-3 text-xs text-yellow-400">
                  AI service not connected yet
                </span>
              </div>

              <div className="p-5 rounded-2xl bg-[#151515] border border-[#262626] space-y-4">
                <div>
                  <label className="block text-sm text-white mb-2">App name</label>
                  <input
                    value={aiRequest}
                    onChange={(e) => setAiRequest(e.target.value)}
                    placeholder="Example: WhatsApp"
                    className="w-full rounded-xl bg-black border border-[#262626] px-3 py-3 text-sm text-white"
                  />
                </div>
                <div>
                  <label className="block text-sm text-white mb-2">Official source link</label>
                  <input
                    value={aiSource}
                    onChange={(e) => setAiSource(e.target.value)}
                    placeholder="https://..."
                    className="w-full rounded-xl bg-black border border-[#262626] px-3 py-3 text-sm text-white"
                  />
                </div>
                <p className="text-xs text-[#A0A0A0]">
                  Only apps with legitimate distribution permission can be imported.
                  APKs must be checked and quarantined before approval.
                </p>
                <button
                  type="button"
                  disabled={aiLoading || !aiRequest.trim()}
                  onClick={async () => {
                    setAiLoading(true);
                    setAiError('');
                    setAiResult(null);
                    try {
                      const response = await api.prepareAiApp(aiRequest.trim(), aiSource.trim());
                      setAiResult(response.result);
                    } catch (err) {
                      setAiError(err instanceof Error ? err.message : 'Gemini request failed.');
                    } finally {
                      setAiLoading(false);
                    }
                  }}
                  className="w-full rounded-xl bg-[#FFD700] disabled:opacity-50 text-black font-semibold py-3 text-sm"
                >
                  {aiLoading ? 'Preparing app details...' : '✨ Prepare with Gemini'}
                </button>
                {aiError && <p className="text-sm text-red-400">{aiError}</p>}
                {aiResult && (
                  <div className="p-4 rounded-xl bg-black border border-[#FFD700]/30 space-y-2 text-sm text-white">
                    <h3 className="text-lg font-bold text-[#FFD700]">{aiResult.name}</h3>
                    <p>{aiResult.shortDescription}</p>
                    <p>{aiResult.description}</p>
                    <p><b>Developer:</b> {aiResult.developer}</p>
                    <p><b>Version:</b> {aiResult.version}</p>
                    <p><b>Package:</b> {aiResult.packageName}</p>
                    <p><b>Category:</b> {aiResult.category}</p>
                    <p><b>Verification:</b> {aiResult.verificationNotes}</p>
                    <p className="text-yellow-400">Draft only — no app has been uploaded or approved.</p>
                  </div>
                )}
              </div>
            </div>
          ) : tab === 'bulk' ? (
            <div className="max-w-3xl mx-auto space-y-5">
              <section className="p-5 rounded-2xl bg-[#151515] border border-[#FFD700]/30 space-y-2">
                <h2 className="text-xl font-bold text-[#FFD700]">Bulk APK Import</h2>
                <p className="text-sm text-[#A0A0A0]">Select up to 8 APK files. Add one metadata object for each file in the same order. Files are quarantined for security review and are NOT published automatically.</p>
                <p className="text-xs text-yellow-300">Only import apps you own or have permission to redistribute.</p>
              </section>
              <section className="p-5 rounded-2xl bg-[#151515] border border-[#262626] space-y-4">
                <label className="block text-sm font-semibold text-white">APK files (maximum 8, 50 MB each)</label>
                <input type="file" accept=".apk,application/vnd.android.package-archive" multiple
                  onChange={(e) => setBulkFiles(Array.from(e.target.files || []).slice(0, 8))}
                  className="block w-full text-sm text-white file:mr-3 file:rounded-lg file:border-0 file:bg-[#FFD700] file:px-4 file:py-2 file:font-semibold file:text-black" />
                {bulkFiles.length > 0 && <div className="text-xs text-[#A0A0A0] space-y-1">{bulkFiles.map((f, i) => <p key={i}>{i + 1}. {f.name} · {(f.size / 1048576).toFixed(1)} MB</p>)}</div>}
                <label className="block text-sm font-semibold text-white">Metadata JSON (same order as selected APKs)</label>
                <textarea value={bulkManifest} onChange={(e) => setBulkManifest(e.target.value)} rows={14}
                  placeholder={'[\n  {\n    "name": "Example App",\n    "version": "1.0.0",\n    "packageName": "org.example.app",\n    "developerName": "Example Developer",\n    "categorySlug": "utilities",\n    "description": "A useful application for Android users.",\n    "ownershipDeclared": true\n  }\n]'}
                  className="w-full rounded-xl bg-black border border-[#262626] p-3 text-xs font-mono text-white focus:border-[#FFD700] focus:outline-none" />
                <p className="text-xs text-[#888]">Required: name, version, packageName, developerName, categorySlug, description (at least 10 characters), ownershipDeclared: true. Optional: minAndroid, versionCode, changelog.</p>
                <button type="button" onClick={handleBulkImport} disabled={bulkBusy || bulkFiles.length === 0}
                  className="w-full rounded-xl bg-[#FFD700] px-5 py-3 text-sm font-bold text-black disabled:opacity-40">
                  {bulkBusy ? 'UPLOADING & SCANNING…' : 'UPLOAD APKs FOR REVIEW'}
                </button>
              </section>
            </div>
          ) : tab === 'auto' ? (
            <div className="max-w-4xl mx-auto space-y-4">
              <section className="p-5 rounded-2xl bg-[#151515] border border-[#FFD700]/30 space-y-2">
                <h2 className="text-xl font-bold text-[#FFD700]">Auto App Importer</h2>
                <p className="text-sm text-[#A0A0A0]">Discover apps from the official F-Droid catalogue. Select up to 8 to download into private quarantine. Every app still requires your individual approval before publication.</p>
                <p className="text-xs text-yellow-300">Only catalogue entries with recognized open-source licences are shown. Downloads are checked against repository SHA-256 metadata and basic APK structure. This is not a full malware scan.</p>
                <button type="button" disabled={autoBusy} onClick={async () => { setAutoBusy(true); setError(''); try { const r = await api.getAutoImportCatalog(); setAutoApps(r.apps); setAutoLoaded(true); setAutoSelected([]); flash('F-Droid catalogue refreshed.'); } catch (e) { setError(e instanceof Error ? e.message : 'Could not load app catalogue.'); } finally { setAutoBusy(false); } }} className="rounded-xl bg-[#FFD700] px-4 py-2.5 text-sm font-bold text-black disabled:opacity-50">{autoBusy ? 'LOADING…' : autoLoaded ? 'REFRESH CATALOGUE' : 'DISCOVER APPS'}</button>
              </section>
              {autoLoaded && (
                <section className="p-4 rounded-2xl bg-[#151515] border border-[#262626] space-y-3">
                  <input value={autoSearch} onChange={e => setAutoSearch(e.target.value)} placeholder="Search apps or package names…" className="w-full rounded-xl bg-black border border-[#262626] px-3 py-3 text-sm text-white" />
                  <div className="flex items-center justify-between gap-2 text-xs text-[#A0A0A0]"><span>{autoApps.filter(a => (a.name + ' ' + a.packageName).toLowerCase().includes(autoSearch.toLowerCase())).length} apps shown</span><span>{autoSelected.length}/8 selected</span></div>
                  <div className="space-y-2 max-h-[48vh] overflow-y-auto">
                    {autoApps.filter(a => (a.name + ' ' + a.packageName).toLowerCase().includes(autoSearch.toLowerCase())).map(a => (
                      <label key={a.packageName} className="flex items-start gap-3 rounded-xl border border-[#292929] bg-black p-3">
                        <input type="checkbox" className="mt-1 accent-yellow-400" disabled={a.alreadyImported || (!autoSelected.includes(a.packageName) && autoSelected.length >= 8)} checked={autoSelected.includes(a.packageName)} onChange={e => setAutoSelected(old => e.target.checked ? [...old, a.packageName] : old.filter(x => x !== a.packageName))} />
                        <span className="min-w-0 flex-1"><span className="block text-sm font-semibold text-white">{a.name} {a.alreadyImported && <span className="text-xs text-green-400">Already imported</span>}</span><span className="block text-xs text-[#A0A0A0] break-all">{a.packageName} · v{a.version} · {(a.size / 1048576).toFixed(1)} MB</span><span className="block text-xs text-[#A0A0A0] mt-1">{a.summary || a.description}</span><span className="block text-[11px] text-[#777] mt-1">Licence: {a.license} · {a.categorySlug}</span></span>
                      </label>
                    ))}
                  </div>
                  <button type="button" disabled={autoBusy || autoSelected.length === 0} onClick={async () => { setAutoBusy(true); setError(''); try { const r = await api.importAutoApps(autoSelected); flash(`Imported ${r.createdCount}; ${r.rejectedCount} rejected. Imported apps are pending review.`); if (r.rejected.length) setError(r.rejected.map(x => x.packageName + ': ' + x.reason).join(' | ')); setAutoSelected([]); await loadDashboard(); onCatalogMutated(); } catch (e) { setError(e instanceof Error ? e.message : 'Automatic import failed.'); } finally { setAutoBusy(false); } }} className="w-full rounded-xl bg-[#FFD700] px-5 py-3 text-sm font-bold text-black disabled:opacity-40">{autoBusy ? 'DOWNLOADING & CHECKING…' : `IMPORT SELECTED APPS (${autoSelected.length})`}</button>
                </section>
              )}
            </div>
          ) : tab === 'bots' ? (
            <div className="space-y-5">
              <div className="p-5 rounded-2xl bg-[#151515] border border-[#262626] space-y-3">
                <h3 className="text-lg font-bold text-[#FFD700]">Automated Publishers</h3>
                <p className="text-sm text-[#A0A0A0]">
                  Manage your 30 automated publisher accounts. All app submissions require security scanning and administrator approval.
                </p>
                <p className="text-sm text-white">
                  Total: {users.filter(u => u.isAutomatedPublisher).length} · Active: {users.filter(u => u.isAutomatedPublisher && u.botStatus === 'active').length} · Paused: {users.filter(u => u.isAutomatedPublisher && u.botStatus === 'paused').length}
                </p>
                <button
                  onClick={async () => {
                    try {
                      const result = await api.seedBots();
                      alert(result.message);
                      await loadDashboard();
                    } catch (err) {
                      alert(err instanceof Error ? err.message : 'Could not create bots.');
                    }
                  }}
                  className="rounded-xl bg-[#FFD700] text-black font-semibold px-5 py-3 text-sm"
                >
                  + Create 30 Bots
                </button>
              </div>

              <div className="space-y-3">
                {users.filter(u => u.isAutomatedPublisher).map(bot => (
                  <div key={bot.id} className="p-4 rounded-xl bg-[#151515] border border-[#262626] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-semibold text-white">{bot.displayName}</p>
                      <p className="text-xs text-[#A0A0A0]">@{bot.username}</p>
                      <p className="text-xs text-[#FFD700] mt-1">{bot.botSpecialty}</p>
                      <p className={`text-xs mt-1 ${bot.botStatus === 'active' ? 'text-green-400' : 'text-orange-400'}`}>
                        {bot.botStatus === 'active' ? '● Active' : '● Paused'}
                      </p>
                    </div>
                    <div className="flex gap-2">
                      <button
                        onClick={async () => {
                          try {
                            await api.setBotStatus(bot.id, bot.botStatus === 'active' ? 'paused' : 'active');
                            await loadDashboard();
                          } catch (err) {
                            alert(err instanceof Error ? err.message : 'Could not update bot.');
                          }
                        }}
                        className="rounded-lg border border-[#FFD700]/50 text-[#FFD700] px-3 py-2 text-xs"
                      >
                        {bot.botStatus === 'active' ? 'Pause' : 'Activate'}
                      </button>
                      <button
                        onClick={async () => {
                          if (!window.confirm(`Remove ${bot.displayName}?`)) return;
                          try {
                            await api.removeBot(bot.id);
                            await loadDashboard();
                          } catch (err) {
                            alert(err instanceof Error ? err.message : 'Could not remove bot.');
                          }
                        }}
                        className="rounded-lg border border-red-500/50 text-red-400 px-3 py-2 text-xs"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
                {users.filter(u => u.isAutomatedPublisher).length === 0 && (
                  <p className="text-sm text-[#A0A0A0] text-center py-8">
                    No bots created yet. Select Create 30 Bots to add them.
                  </p>
                )}
              </div>
            </div>
          ) : stats ? (
            <div className="space-y-6">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 tabular-nums">
                <div className="p-4 rounded-2xl bg-[#151515] border border-[#262626]">
                  <p className="text-xs text-[#A0A0A0]">Total Downloads</p>
                  <p className="text-2xl font-bold text-[#FFD700] mt-1">{formatCount(stats.totalDownloads)}</p>
                </div>
                <div className="p-4 rounded-2xl bg-[#151515] border border-[#262626]">
                  <p className="text-xs text-[#A0A0A0]">Approved Apps</p>
                  <p className="text-2xl font-bold text-white mt-1">{stats.approvedApps}</p>
                </div>
                <div className="p-4 rounded-2xl bg-[#151515] border border-[#262626]">
                  <p className="text-xs text-[#A0A0A0]">Pending Review</p>
                  <p className="text-2xl font-bold text-white mt-1">{stats.pendingApps}</p>
                </div>
                <div className="p-4 rounded-2xl bg-[#151515] border border-[#262626]">
                  <p className="text-xs text-[#A0A0A0]">Verified Developers</p>
                  <p className="text-2xl font-bold text-white mt-1">{stats.verifiedDevelopers}</p>
                </div>
              </div>

              <div className="p-5 rounded-2xl bg-[#151515] border border-[#262626] space-y-3">
                <h3 className="text-sm font-semibold text-white">Downloads by Category</h3>
                <div className="space-y-3">
                  {stats.downloadsByCategory.map((row) => (
                    <div key={row.categoryName} className="space-y-1">
                      <div className="flex justify-between text-xs tabular-nums">
                        <span className="text-white">{row.categoryName} ({row.count})</span>
                        <span className="text-[#A0A0A0]">{formatCount(row.downloads)} downloads</span>
                      </div>
                      <div className="h-2 rounded-full bg-black overflow-hidden">
                        <div
                          className="h-full bg-[#FFD700] rounded-full"
                          style={{ width: `${Math.max(2, (row.downloads / maxCatDownloads) * 100)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
};
