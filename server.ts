import crypto from 'crypto';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import type { AdminStats, DeveloperProfileResponse } from './shared/types.ts';
import {
  createSessionToken,
  hashPassword,
  sanitizeFilename,
  verifyAdminPasscode,
  verifyPassword,
  verifySessionToken,
} from './server/auth.ts';
import { computeSha256, isValidImageMagic, scanApkBuffer, SECURITY_DISCLAIMER } from './server/scanner.ts';
import {
  downloadStorageFile,
  moveStorageFile,
  uploadStorageFile,
  ensureDirectories,
  getOrCreatePasscodeAdminUser,
  getStore,
  ensureBotPublishers,
  initializeStore,
  PRIVATE_APK_DIR,
  PUBLIC_APK_DIR,
  PUBLIC_MEDIA_DIR,
  resolveConfined,
  saveStore,
  toPublicApp,
  toPublicUser,
  type StoredUser,
} from './server/store.ts';

dotenv.config();
ensureDirectories();

const PORT = Number(process.env.PORT) || 3000;
const app = express();

app.disable('x-powered-by');

// Allow the Android Capacitor app to communicate with the hosted API
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowedOrigins = [
    'https://morrisons-mod-store.vercel.app',
    'https://localhost',
    'capacitor://localhost',
    'http://localhost',
  ];

  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }

  next();
});
app.use(express.json({ limit: '1mb' }));

// Security headers
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Serve images stored in private Supabase Storage
app.get('/uploads/media/:filename', async (req, res) => {
  try {
    const filename = req.params.filename;

    if (!/^[a-zA-Z0-9_-]+\.(png|jpg|jpeg|webp|svg)$/i.test(filename)) {
      res.status(400).send('Invalid image filename.');
      return;
    }

    const buffer = await downloadStorageFile(`media/${filename}`);
    const ext = filename.split('.').pop()?.toLowerCase();

    const contentType = ext === 'png' ? 'image/png'
      : ext === 'webp' ? 'image/webp'
      : ext === 'svg' ? 'image/svg+xml' : 'image/jpeg';

    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=604800');
    res.send(buffer);
  } catch (error) {
    console.error('Image retrieval failed:', error);
    res.status(404).send('Image not found.');
  }
});

// Multer in-memory upload for strict magic-byte validation & scanning before disk write
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024, // 50 MB max APK
    files: 8,
  },
});

interface AuthedRequest extends Request {
  user?: StoredUser;
}

function getBearerUser(req: Request): StoredUser | undefined {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return undefined;
  const token = header.slice(7).trim();
  const payload = verifySessionToken(token);
  if (!payload) return undefined;
  const store = getStore();
  return store.users.find((u) => u.id === payload.userId);
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const user = getBearerUser(req);
  if (!user) {
    res.status(401).json({ error: 'Authentication required. Please sign in.' });
    return;
  }
  if (user.isSuspended) {
    res.status(403).json({ error: 'Your account has been suspended by an administrator.' });
    return;
  }
  req.user = user;
  next();
}

function requireSuperAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
  const user = getBearerUser(req);
  if (!user) {
    res.status(401).json({ error: 'Administrator sign-in required.' });
    return;
  }
  if (user.role !== 'super_admin') {
    res.status(403).json({ error: 'Super Administrator (MORRISON) access required.' });
    return;
  }
  req.user = user;
  next();
}

async function saveValidatedImage(file: Express.Multer.File, prefix: string): Promise<string> {
  if (file.size > 5 * 1024 * 1024) {
    throw new Error('Image files must be 5 MB or smaller.');
  }
  const magic = isValidImageMagic(file.buffer);
  if (!magic.valid) {
    throw new Error('Only valid PNG, JPEG, or WebP images are accepted.');
  }
  const filename = `${prefix}-${crypto.randomUUID()}${magic.ext}`;
  const contentType = magic.ext === '.png' ? 'image/png'
    : magic.ext === '.webp' ? 'image/webp' : 'image/jpeg';

  await uploadStorageFile(`media/${filename}`, file.buffer, contentType);
  return `/uploads/media/${filename}`;
}

function recalculateAppRatings(appId: string) {
  const store = getStore();
  const target = store.apps.find((a) => a.id === appId);
  if (!target) return;
  const revs = store.reviews.filter((r) => r.appId === appId);
  if (revs.length === 0) {
    target.ratingAverage = 0;
    target.ratingCount = 0;
    return;
  }
  const sum = revs.reduce((acc, r) => acc + r.rating, 0);
  target.ratingAverage = Math.round((sum / revs.length) * 10) / 10;
  target.ratingCount = revs.length;
}

function addNotification(
  userId: string,
  type: 'approval' | 'rejection' | 'update' | 'security' | 'system',
  title: string,
  message: string,
  appId?: string,
) {
  const store = getStore();
  store.notifications.unshift({
    id: `notif-${crypto.randomUUID()}`,
    userId,
    type,
    title,
    message,
    appId,
    read: false,
    createdAt: new Date().toISOString(),
  });
}

// ============================================================
// PUBLIC HEALTH & CATALOG ROUTES
// ============================================================

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, name: 'MORRISONS MOD STORE' });
});

app.get('/api/categories', (_req, res) => {
  const store = getStore();
  res.json({ categories: store.categories });
});

app.get('/api/apps', (req, res) => {
  const store = getStore();
  const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
  const category = typeof req.query.category === 'string' ? req.query.category.trim().toLowerCase() : '';
  const group = typeof req.query.group === 'string' ? req.query.group.trim().toLowerCase() : '';
  const sort = typeof req.query.sort === 'string' ? req.query.sort.trim().toLowerCase() : 'popular';
  const verifiedOnly = req.query.verified === 'true';
  const featuredOnly = req.query.featured === 'true';
  const minRating = Number(req.query.minRating) || 0;

  // Strictly approved applications only in public listing
  let list = store.apps.filter((a) => a.status === 'approved');

  if (q) {
    list = list.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.developerName.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q) ||
        a.categoryName.toLowerCase().includes(q) ||
        a.packageName.toLowerCase().includes(q),
    );
  }
  if (category && category !== 'all') {
    list = list.filter((a) => a.categorySlug === category);
  }
  if (group === 'games' || group === 'apps') {
    list = list.filter((a) => a.group === group);
  }
  if (verifiedOnly) {
    list = list.filter((a) => a.uploaderVerified);
  }
  if (featuredOnly) {
    list = list.filter((a) => a.isFeatured);
  }
  if (minRating > 0) {
    list = list.filter((a) => a.ratingAverage >= minRating);
  }

  switch (sort) {
    case 'latest':
      list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      break;
    case 'rating':
      list.sort((a, b) => b.ratingAverage - a.ratingAverage || b.downloadsCount - a.downloadsCount);
      break;
    case 'name':
      list.sort((a, b) => a.name.localeCompare(b.name));
      break;
    case 'popular':
    default:
      list.sort((a, b) => b.downloadsCount - a.downloadsCount);
      break;
  }

  res.json({
    apps: list.map(toPublicApp),
    disclaimer: SECURITY_DISCLAIMER,
  });
});

app.get('/api/wishlist', requireAuth, (req: AuthedRequest, res) => {
  const store = getStore();
  store.wishlist ??= [];
  const savedIds = store.wishlist
    .filter((item) => item.userId === req.user!.id)
    .map((item) => item.appId);
  const apps = store.apps
    .filter((item) => savedIds.includes(item.id) && item.status === 'approved')
    .map(toPublicApp);
  res.json({ apps });
});

app.post('/api/wishlist/:id', requireAuth, (req: AuthedRequest, res) => {
  const store = getStore();
  store.wishlist ??= [];
  const item = store.apps.find((app) => app.id === req.params.id && app.status === 'approved');
  if (!item) {
    res.status(404).json({ error: 'Application not found.' });
    return;
  }
  const exists = store.wishlist.some(
    (entry) => entry.userId === req.user!.id && entry.appId === item.id
  );
  if (!exists) {
    store.wishlist.push({
      userId: req.user!.id,
      appId: item.id,
      createdAt: new Date().toISOString(),
    });
    saveStore(store);
  }
  res.json({ success: true });
});

app.delete('/api/wishlist/:id', requireAuth, (req: AuthedRequest, res) => {
  const store = getStore();
  store.wishlist ??= [];
  store.wishlist = store.wishlist.filter(
    (entry) => !(entry.userId === req.user!.id && entry.appId === req.params.id)
  );
  saveStore(store);
  res.json({ success: true });
});

app.get('/api/apps/:id', (req, res) => {
  const store = getStore();
  const item = store.apps.find((a) => a.id === req.params.id);
  if (!item) {
    res.status(404).json({ error: 'Application not found.' });
    return;
  }
  const viewer = getBearerUser(req);
  const canViewPrivate = viewer && (viewer.role === 'super_admin' || viewer.id === item.uploaderId);
  if (item.status !== 'approved' && !canViewPrivate) {
    res.status(404).json({ error: 'Application is not publicly available.' });
    return;
  }

  const reviews = store.reviews
    .filter((r) => r.appId === item.id)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  let updateAvailable: { installedVersion: string; latestVersion: string } | null = null;
  if (viewer) {
    const userDownloads = store.downloads
      .filter((d) => d.userId === viewer.id && d.appId === item.id)
      .sort((a, b) => new Date(b.downloadedAt).getTime() - new Date(a.downloadedAt).getTime());
    if (userDownloads.length > 0 && userDownloads[0].versionDownloaded !== item.version) {
      updateAvailable = {
        installedVersion: userDownloads[0].versionDownloaded,
        latestVersion: item.version,
      };
    }
  }

  res.json({
    app: toPublicApp(item),
    reviews,
    updateAvailable,
  });
});

app.get('/api/developers/:username', (req, res) => {
  const store = getStore();
  const target = store.users.find(
    (u) => u.username.toLowerCase() === req.params.username.toLowerCase() && u.role !== 'super_admin',
  );
  if (!target) {
    res.status(404).json({ error: 'Developer profile not found.' });
    return;
  }
  const apps = store.apps
    .filter((a) => a.uploaderId === target.id && a.status === 'approved')
    .sort((a, b) => b.downloadsCount - a.downloadsCount)
    .map(toPublicApp);

  const totalDownloads = apps.reduce((sum, a) => sum + a.downloadsCount, 0);
  const rated = apps.filter((a) => a.ratingCount > 0);
  const averageRating =
    rated.length > 0
      ? Math.round((rated.reduce((sum, a) => sum + a.ratingAverage, 0) / rated.length) * 10) / 10
      : 0;

  const payload: DeveloperProfileResponse = {
    developer: {
      id: target.id,
      username: target.username,
      displayName: target.displayName,
      avatarUrl: target.avatarUrl,
      bio: target.bio,
      isVerifiedDeveloper: target.isVerifiedDeveloper,
      createdAt: target.createdAt,
    },
    apps,
    totalDownloads,
    averageRating,
  };
  res.json(payload);
});

// ============================================================
// AUTHENTICATION & USER ACCOUNT ROUTES
// ============================================================

app.post('/api/auth/register', (req, res) => {
  const store = getStore();
  const username = String(req.body?.username || '').trim().replace(/[^a-zA-Z0-9._-]/g, '');
  const displayName = String(req.body?.displayName || username).trim().slice(0, 60);
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 120);
  const password = String(req.body?.password || '');

  if (username.length < 3 || username.length > 32) {
    res.status(400).json({ error: 'Username must be between 3 and 32 characters (letters, numbers, ., _, -).' });
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: 'Please provide a valid email address.' });
    return;
  }
  if (password.length < 8) {
    res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    return;
  }
  if (username.toLowerCase() === 'morrison') {
    res.status(403).json({ error: 'This username is reserved for the marketplace administrator.' });
    return;
  }
  if (store.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    res.status(409).json({ error: 'Username is already taken.' });
    return;
  }
  if (store.users.some((u) => u.email === email)) {
    res.status(409).json({ error: 'An account with this email already exists.' });
    return;
  }

  const newUser: StoredUser = {
    id: `usr-${crypto.randomUUID()}`,
    username,
    displayName: displayName || username,
    email,
    role: 'user',
    avatarUrl: '/icon.svg',
    bio: '',
    isVerifiedDeveloper: false,
    isSuspended: false,
    createdAt: new Date().toISOString(),
    passwordHash: hashPassword(password),
  };

  store.users.push(newUser);
  addNotification(
    newUser.id,
    'system',
    'Welcome to MORRISONS MOD STORE',
    'Your free account is active. You can browse, review, download verified APKs, or submit your own apps for review.',
  );
  saveStore(store);

  const token = createSessionToken(newUser.id, newUser.role);
  res.status(201).json({ user: toPublicUser(newUser), token });
});

app.post('/api/auth/login', (req, res) => {
  const store = getStore();
  const identifier = String(req.body?.identifier || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  if (!identifier || !password) {
    res.status(400).json({ error: 'Enter your email or username and password.' });
    return;
  }

  const user = store.users.find(
    (u) => u.email.toLowerCase() === identifier || u.username.toLowerCase() === identifier,
  );
  if (!user) {
    res.status(401).json({ error: 'Invalid credentials.' });
    return;
  }
  if (user.passwordHash.startsWith('locked:')) {
    res.status(401).json({ error: 'Invalid credentials.' });
    return;
  }
  if (!verifyPassword(password, user.passwordHash)) {
    res.status(401).json({ error: 'Invalid credentials.' });
    return;
  }
  if (user.isSuspended) {
    res.status(403).json({ error: 'Your account has been suspended by an administrator.' });
    return;
  }

  const token = createSessionToken(user.id, user.role);
  res.json({ user: toPublicUser(user), token });
});

app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => {
  res.json({ user: toPublicUser(req.user!) });
});

app.patch('/api/profile', requireAuth, (req: AuthedRequest, res) => {
  const store = getStore();
  const user = store.users.find((u) => u.id === req.user!.id);
  if (!user) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  if (typeof req.body?.displayName === 'string') {
    const nextName = req.body.displayName.trim().slice(0, 60);
    if (nextName.length >= 2) user.displayName = nextName;
  }
  if (typeof req.body?.bio === 'string') {
    user.bio = req.body.bio.trim().slice(0, 280);
  }
  if (typeof req.body?.username === 'string' && user.role !== 'super_admin') {
    const nextUsername = req.body.username.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32);
    if (nextUsername.length < 3) {
      res.status(400).json({ error: 'Username must be at least 3 characters.' });
      return;
    }
    if (nextUsername.toLowerCase() === 'morrison') {
      res.status(403).json({ error: 'This username is reserved.' });
      return;
    }
    const taken = store.users.some(
      (u) => u.id !== user.id && u.username.toLowerCase() === nextUsername.toLowerCase(),
    );
    if (taken) {
      res.status(409).json({ error: 'Username is already in use.' });
      return;
    }
    user.username = nextUsername;
    for (const a of store.apps) {
      if (a.uploaderId === user.id) a.uploaderUsername = nextUsername;
    }
    for (const r of store.reviews) {
      if (r.userId === user.id) r.username = nextUsername;
    }
  }

  saveStore(store);
  res.json({ user: toPublicUser(user) });
});

app.post('/api/profile/avatar', requireAuth, upload.single('avatar'), async (req: AuthedRequest, res) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'Select an image file to upload.' });
      return;
    }
    const avatarUrl = await saveValidatedImage(req.file, 'avatar');
    const store = getStore();
    const user = store.users.find((u) => u.id === req.user!.id);
    if (!user) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    user.avatarUrl = avatarUrl;
    for (const r of store.reviews) {
      if (r.userId === user.id) r.userAvatarUrl = avatarUrl;
    }
    saveStore(store);
    res.json({ user: toPublicUser(user) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save avatar.' });
  }
});

app.get('/api/profile/uploads', requireAuth, (req: AuthedRequest, res) => {
  const store = getStore();
  const mine = store.apps
    .filter((a) => a.uploaderId === req.user!.id)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .map(toPublicApp);
  res.json({ apps: mine });
});

app.get('/api/profile/downloads', requireAuth, (req: AuthedRequest, res) => {
  const store = getStore();
  const history = store.downloads
    .filter((d) => d.userId === req.user!.id)
    .sort((a, b) => new Date(b.downloadedAt).getTime() - new Date(a.downloadedAt).getTime())
    .slice(0, 100);

  const enriched = history.map((entry) => {
    const current = store.apps.find((a) => a.id === entry.appId && a.status === 'approved');
    return {
      ...entry,
      latestVersion: current?.version || entry.versionDownloaded,
      updateAvailable: Boolean(current && current.version !== entry.versionDownloaded),
    };
  });
  res.json({ downloads: enriched });
});

app.get('/api/notifications', requireAuth, (req: AuthedRequest, res) => {
  const store = getStore();
  const list = store.notifications
    .filter((n) => n.userId === req.user!.id)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 60);
  res.json({
    notifications: list,
    unreadCount: list.filter((n) => !n.read).length,
  });
});

app.post('/api/notifications/read-all', requireAuth, (req: AuthedRequest, res) => {
  const store = getStore();
  for (const n of store.notifications) {
    if (n.userId === req.user!.id) n.read = true;
  }
  saveStore(store);
  res.json({ ok: true });
});

// ============================================================
// APPLICATION SUBMISSION, REVIEWS, DOWNLOADS & REPORTS
// ============================================================

app.post(
  '/api/apps/submit',
  requireAuth,
  upload.fields([
    { name: 'apk', maxCount: 1 },
    { name: 'icon', maxCount: 1 },
    { name: 'screenshots', maxCount: 4 },
  ]),
  async (req: AuthedRequest, res) => {
    try {
      const store = getStore();
      const files = req.files as Record<string, Express.Multer.File[]> | undefined;
      const apkFile = files?.apk?.[0];
      const iconFile = files?.icon?.[0];
      const screenshotFiles = files?.screenshots || [];

      const name = String(req.body?.name || '').trim().slice(0, 80);
      const developerName = String(req.body?.developerName || req.user!.displayName).trim().slice(0, 80);
      const version = String(req.body?.version || '').trim().slice(0, 24);
      const categorySlug = String(req.body?.categorySlug || '').trim().toLowerCase();
      const description = String(req.body?.description || '').trim().slice(0, 2500);
      const minAndroid = String(req.body?.minAndroid || 'Android 9+').trim().slice(0, 30);
      const changelog = String(req.body?.changelog || '').trim().slice(0, 600);
      const ownershipDeclared = req.body?.ownershipDeclared === 'true' || req.body?.ownershipDeclared === true;
      const rawPkg = String(req.body?.packageName || '').trim().toLowerCase();

      if (!name || name.length < 2) {
        res.status(400).json({ error: 'Application name is required.' });
        return;
      }
      if (!version) {
        res.status(400).json({ error: 'Version number is required.' });
        return;
      }
      if (!description || description.length < 10) {
        res.status(400).json({ error: 'Please write a description (at least 10 characters).' });
        return;
      }
      if (!ownershipDeclared) {
        res.status(400).json({ error: 'You must confirm the developer ownership & rights declaration.' });
        return;
      }

      const category = store.categories.find((c) => c.slug === categorySlug);
      if (!category) {
        res.status(400).json({ error: 'Please choose a valid application category.' });
        return;
      }

      if (!apkFile) {
        res.status(400).json({ error: 'An .apk file is required.' });
        return;
      }
      if (!apkFile.originalname.toLowerCase().endsWith('.apk')) {
        res.status(400).json({ error: 'Only .apk package files are permitted.' });
        return;
      }

      // Run real static malware & integrity scan before saving to PRIVATE quarantine
      const scanReport = scanApkBuffer(apkFile.buffer);
      if (!scanReport.isValidZipContainer) {
        res.status(400).json({
          error: 'Upload rejected: File is not a valid APK/ZIP archive container.',
          scanReport,
        });
        return;
      }

      const appId = `app-${crypto.randomUUID()}`;
      const apkFilename = `${appId}.apk`;
      const apkStoragePath = `private/apks/${apkFilename}`;
      await uploadStorageFile(
        apkStoragePath,
        apkFile.buffer,
        'application/vnd.android.package-archive',
      );

      let iconUrl = '/icon.svg';
      if (iconFile) {
        iconUrl = await saveValidatedImage(iconFile, 'icon');
      }

      const screenshotUrls: string[] = [];
      for (const shot of screenshotFiles.slice(0, 4)) {
        screenshotUrls.push(await saveValidatedImage(shot, 'shot'));
      }

      const cleanPkg =
        rawPkg && /^[a-z0-9._-]+$/.test(rawPkg)
          ? rawPkg
          : `com.${req.user!.username.toLowerCase().replace(/[^a-z0-9]/g, '')}.${name.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20) || 'app'}`;

      const nowIso = new Date().toISOString();
      const record = {
        id: appId,
        name,
        packageName: cleanPkg,
        developerName: developerName || req.user!.displayName,
        uploaderId: req.user!.id,
        uploaderUsername: req.user!.username,
        uploaderVerified: req.user!.isVerifiedDeveloper,
        categorySlug: category.slug,
        categoryName: category.name,
        group: category.group,
        version,
        versionCode: Math.max(1, Number(version.replace(/[^0-9]/g, '').slice(0, 6)) || 100),
        changelog: changelog || undefined,
        description,
        iconUrl,
        screenshotUrls,
        apkSizeBytes: apkFile.size,
        apkOriginalName: sanitizeFilename(apkFile.originalname),
        sha256: scanReport.sha256,
        status: 'pending' as const,
        isFeatured: false,
        downloadsCount: 0,
        ratingAverage: 0,
        ratingCount: 0,
        minAndroid,
        ownershipDeclared: true,
        scanReport,
        createdAt: nowIso,
        updatedAt: nowIso,
        apkStoragePath: apkStoragePath,
        apkStorageZone: 'private' as const,
      };

      store.apps.unshift(record);
      addNotification(
        req.user!.id,
        'security',
        'Submission received — Pending Admin Approval',
        `${name} v${version} passed initial container check and is quarantined privately until MORRISON reviews it.`,
        appId,
      );
      saveStore(store);

      res.status(201).json({
        statusMessage: 'PENDING ADMIN APPROVAL',
        app: toPublicApp(record),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
    }
  },
);


const FDROID_INDEX_URL = 'https://f-droid.org/repo/index-v1.json';
const FDROID_ALLOWED_LICENSES = new Set([
  'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'GPL-2.0-only', 'GPL-2.0-or-later',
  'GPL-3.0-only', 'GPL-3.0-or-later', 'LGPL-2.1-only', 'LGPL-2.1-or-later',
  'LGPL-3.0-only', 'LGPL-3.0-or-later', 'MIT', 'MPL-2.0', 'ISC', 'CC0-1.0',
  'Unlicense', 'EUPL-1.1', 'EUPL-1.2', 'AGPL-3.0-only', 'AGPL-3.0-or-later',
]);

async function loadFdroidIndex() {
  const response = await fetch(FDROID_INDEX_URL, { headers: { 'User-Agent': 'MorrisonsModStore/1.0 (F-Droid catalogue importer)' }, signal: AbortSignal.timeout(25000) });
  if (!response.ok) throw new Error(`F-Droid catalogue request failed (${response.status}).`);
  const index = await response.json() as any;
  if (!index || !Array.isArray(index.apps) || !index.packages || typeof index.packages !== 'object') {
    throw new Error('F-Droid returned an unexpected catalogue format.');
  }
  return index;
}

function fdroidCategorySlug(categories: unknown, store: ReturnType<typeof getStore>) {
  const values = Array.isArray(categories) ? categories.map(v => String(v).toLowerCase()) : [];
  const preferred = values.some(v => /game/.test(v)) ? 'games'
    : values.some(v => /multimedia|music|video|audio/.test(v)) ? 'entertainment'
    : values.some(v => /internet|communication|social/.test(v)) ? 'social-media'
    : values.some(v => /development|science|system|security/.test(v)) ? 'tools'
    : values.some(v => /reading|education|writing|office/.test(v)) ? 'education'
    : 'productivity';
  return store.categories.find(c => c.slug === preferred) || store.categories.find(c => c.group === 'apps');
}

function fdroidLatestPackage(packages: any[]) {
  return packages.filter(p => p && typeof p.apkName === 'string' && /^[a-zA-Z0-9._+-]+\.apk$/.test(p.apkName))
    .sort((a, b) => Number(b.versionCode || 0) - Number(a.versionCode || 0))[0];
}

function cleanImportedAppName(rawName: unknown, packageName: string): string {
  const raw = String(rawName || '').trim().replace(/\\s+/g, ' ');
  const packageLike = /^[a-zA-Z_$][a-zA-Z0-9_$]*(\\.[a-zA-Z_$][a-zA-Z0-9_$]*)+$/.test(raw);
  let candidate = raw;
  if (!candidate || packageLike || candidate.toLowerCase() === packageName.toLowerCase()) {
    candidate = packageName.split('.').pop() || packageName;
  }
  candidate = candidate.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[._]+/g, ' ').replace(/\\s+/g, ' ').trim();
  const knownWords: Record<string, string> = {
    textlauncher: 'Text Launcher', filemanager: 'File Manager', fileexplorer: 'File Explorer',
    adfree: 'Ad-Free', adblock: 'Ad Block', webbrowser: 'Web Browser', musicplayer: 'Music Player',
    videoplayer: 'Video Player', passwordmanager: 'Password Manager', openvpn: 'OpenVPN'
  };
  const compact = candidate.toLowerCase().replace(/\\s+/g, '');
  if (knownWords[compact]) return knownWords[compact];
  return candidate.split(' ').map(word => {
    if (/^(fdroid|vpn|wifi|sms|gps|usb|pdf|ai|3d)$/i.test(word)) return word.toUpperCase();
    return word.charAt(0).toUpperCase() + word.slice(1);
  }).join(' ').slice(0, 48);
}

function escapeSvgText(value: string): string {
  return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch]!));
}

async function createAutoImportArtwork(packageName: string, appName: string, summary: string, categoryName: string) {
  const digest = crypto.createHash('sha256').update(packageName).digest('hex');
  const hue = parseInt(digest.slice(0, 6), 16) % 360;
  const hue2 = (hue + 70) % 360;
  const safeName = escapeSvgText(appName.slice(0, 42));
  const safeSummary = escapeSvgText(summary.slice(0, 110));
  const safeCategory = escapeSvgText(categoryName.slice(0, 30));
  const base = 'auto-' + digest.slice(0, 24);
  const category = categoryName.toLowerCase();
  const symbol = /game/.test(category) ? '<path d="M150 215c-24 0-42 18-48 43l-15 65c-7 31 28 48 48 24l35-42h72l35 42c20 24 55 7 48-24l-15-65c-6-25-24-43-48-43z" fill="none" stroke="#fff" stroke-width="20"/><path d="M150 252v48m-24-24h48" stroke="#fff" stroke-width="17" stroke-linecap="round"/><circle cx="268" cy="255" r="12" fill="#fff"/><circle cx="294" cy="281" r="12" fill="#fff"/>'
    : /security|tool/.test(category) ? '<path d="M256 82 374 128v91c0 82-48 142-118 184-70-42-118-102-118-184v-91z" fill="none" stroke="#fff" stroke-width="22"/><path d="m204 252 36 36 72-78" fill="none" stroke="#fff" stroke-width="24" stroke-linecap="round" stroke-linejoin="round"/>'
    : /social|communication/.test(category) ? '<path d="M105 145h190a42 42 0 0 1 42 42v86a42 42 0 0 1-42 42h-82l-64 50v-50h-44a42 42 0 0 1-42-42v-86a42 42 0 0 1 42-42z" fill="none" stroke="#fff" stroke-width="20"/><circle cx="157" cy="230" r="10" fill="#fff"/><circle cx="205" cy="230" r="10" fill="#fff"/><circle cx="253" cy="230" r="10" fill="#fff"/>'
    : /music|entertainment/.test(category) ? '<path d="M290 112v192a55 55 0 1 1-25-46V165l-105 26v146a55 55 0 1 1-25-46V150z" fill="#fff"/>'
    : /education|reading/.test(category) ? '<path d="M256 145c-62-43-124-40-174-16v198c55-23 116-24 174 17 58-41 119-40 174-17V129c-50-24-112-27-174 16z" fill="none" stroke="#fff" stroke-width="20"/><path d="M256 145v199m-125-142c34-8 66-4 94 11m125-11c-34-8-66-4-94 11" stroke="#fff" stroke-width="14"/>'
    : /productivity|file|storage/.test(category) ? '<path d="M145 105h150l76 76v218H145z" fill="none" stroke="#fff" stroke-width="20"/><path d="M295 105v82h76M190 255h136m-136 52h136" stroke="#fff" stroke-width="18" stroke-linecap="round"/>'
    : '<circle cx="256" cy="256" r="132" fill="none" stroke="#fff" stroke-width="20"/><path d="M256 158v196m-98-98h196m-167-69 138 138m0-138L187 325" stroke="#fff" stroke-width="17" stroke-linecap="round"/>';
  const iconSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="hsl(' + hue + ',88%,62%)"/><stop offset="1" stop-color="hsl(' + hue2 + ',82%,34%)"/></linearGradient><radialGradient id="shine"><stop stop-color="#fff" stop-opacity=".35"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient></defs><rect width="512" height="512" rx="116" fill="#101018"/><rect x="18" y="18" width="476" height="476" rx="104" fill="url(#g)"/><circle cx="120" cy="92" r="180" fill="url(#shine)"/><circle cx="414" cy="405" r="116" fill="#fff" opacity=".07"/>' + symbol + '<path d="M58 430h396" stroke="#fff" stroke-opacity=".16" stroke-width="3"/></svg>';
  const previewSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920" viewBox="0 0 1080 1920"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#090b14"/><stop offset="1" stop-color="hsl(' + hue + ',50%,19%)"/></linearGradient><linearGradient id="accent"><stop stop-color="hsl(' + hue + ',88%,62%)"/><stop offset="1" stop-color="hsl(' + hue2 + ',82%,40%)"/></linearGradient></defs><rect width="1080" height="1920" fill="url(#bg)"/><text x="72" y="105" fill="#ffd84d" font-family="Arial" font-size="32" font-weight="700">MORRISON MOD STORE / FEATURED</text><rect x="64" y="210" width="952" height="1180" rx="58" fill="#151824" stroke="#fff" stroke-opacity=".12" stroke-width="3"/><rect x="320" y="330" width="440" height="440" rx="105" fill="url(#accent)"/><g transform="translate(284 330) scale(.86)">' + symbol + '</g><text x="540" y="880" text-anchor="middle" fill="#fff" font-family="Arial" font-size="64" font-weight="800">' + safeName + '</text><text x="540" y="958" text-anchor="middle" fill="#cbd0df" font-family="Arial" font-size="34">' + safeCategory + '</text><text x="540" y="1060" text-anchor="middle" fill="#e6e8f0" font-family="Arial" font-size="30">' + safeSummary + '</text><rect x="190" y="1170" width="700" height="104" rx="52" fill="#ffd84d"/><text x="540" y="1237" text-anchor="middle" fill="#101018" font-family="Arial" font-size="36" font-weight="800">DISCOVER THE EXPERIENCE</text><text x="540" y="1490" text-anchor="middle" fill="#aeb4c5" font-family="Arial" font-size="28">AI-designed promotional concept</text><text x="540" y="1540" text-anchor="middle" fill="#aeb4c5" font-family="Arial" font-size="24">Not a capture of the running application</text></svg>';
  const iconPath = 'media/' + base + '-icon.svg';
  const previewPath = 'media/' + base + '-preview.svg';
  await Promise.all([uploadStorageFile(iconPath, Buffer.from(iconSvg), 'image/svg+xml'), uploadStorageFile(previewPath, Buffer.from(previewSvg), 'image/svg+xml')]);
  return { iconUrl: '/uploads/' + iconPath, previewUrls: ['/uploads/' + previewPath] };
}

// Rebuild branding for an already-imported app without changing its APK or review status.
app.post('/api/admin/apps/:id/generate-artwork', requireSuperAdmin, async (req: AuthedRequest, res) => {
  try {
    const store = getStore();
    const item = store.apps.find(a => a.id === req.params.id);
    if (!item) { res.status(404).json({ error: 'Application not found.' }); return; }
    const summary = String(item.description || '').slice(0, 240);
    const artwork = await createAutoImportArtwork(item.packageName, item.name, summary, item.categoryName);
    item.iconUrl = artwork.iconUrl;
    item.screenshotUrls = artwork.previewUrls;
    item.updatedAt = new Date().toISOString();
    saveStore(store);
    res.json({ app: toPublicApp(item), message: 'New app branding generated.' });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Could not generate app artwork.' });
  }
});

// Browse redistributable F-Droid catalogue entries. Nothing is downloaded or published by this route.
app.get('/api/admin/auto-import/catalog', requireSuperAdmin, async (_req, res) => {
  try {
    const index = await loadFdroidIndex();
    const store = getStore();
    const apps = (index.apps as any[]).flatMap(meta => {
      const license = String(meta.license || '').trim();
      if (!FDROID_ALLOWED_LICENSES.has(license)) return [];
      const versions = index.packages[String(meta.packageName || meta.package || '')] || index.packages[String(meta.packageName || '')] || [];
      const latest = fdroidLatestPackage(versions);
      if (!latest || Number(latest.size || 0) > 50 * 1024 * 1024) return [];
      const packageName = String(meta.packageName || meta.package || '');
      if (!/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+$/.test(packageName)) return [];
      const category = fdroidCategorySlug(meta.categories, store);
      return [{
        packageName, name: String(meta.name || packageName).slice(0, 80),
        summary: String(meta.summary || '').slice(0, 240),
        description: String(meta.description || meta.summary || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1800),
        developerName: String(meta.authorName || meta.authorEmail || 'F-Droid contributor').slice(0, 80),
        license, version: String(latest.versionName || '1.0').slice(0, 24),
        versionCode: Number(latest.versionCode || 1), size: Number(latest.size || 0),
        apkName: latest.apkName, sha256: String(latest.hash || ''),
        categorySlug: category?.slug || 'productivity',
        alreadyImported: store.apps.some(a => a.packageName === packageName && a.version === String(latest.versionName || '1.0') && a.status !== 'removed'),
      }];
    }).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 300);
    res.json({ apps, source: 'F-Droid official repository', totalShown: apps.length });
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Could not load F-Droid catalogue.' });
  }
});

// Import selected F-Droid packages into private quarantine. Approval is always manual.
app.post('/api/admin/auto-import/import', requireSuperAdmin, async (req: AuthedRequest, res) => {
  const packageNames = Array.isArray(req.body?.packageNames) ? req.body.packageNames.slice(0, 8).map(String) : [];
  if (!packageNames.length) { res.status(400).json({ error: 'Select at least one app to import.' }); return; }
  try {
    const index = await loadFdroidIndex();
    const store = getStore();
    const created: string[] = [];
    const rejected: Array<{ packageName: string; reason: string }> = [];
    for (const packageName of packageNames) {
      try {
        if (!/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+$/.test(packageName)) throw new Error('Invalid package name.');
        const meta = (index.apps as any[]).find(a => String(a.packageName || a.package || '') === packageName);
        if (!meta || !FDROID_ALLOWED_LICENSES.has(String(meta.license || '').trim())) throw new Error('App is not listed with an approved open-source licence in the official F-Droid catalogue.');
        const latest = fdroidLatestPackage(index.packages[packageName] || []);
        if (!latest) throw new Error('No downloadable APK version was found.');
        const version = String(latest.versionName || '1.0').slice(0, 24);
        if (store.apps.some(a => a.packageName === packageName && a.version === version && a.status !== 'removed')) throw new Error('This app version is already in the store.');
        const size = Number(latest.size || 0);
        if (!size || size > 50 * 1024 * 1024) throw new Error('APK exceeds the current 50 MB import limit or has no valid size.');
        const apkName = String(latest.apkName || '');
        if (!/^[a-zA-Z0-9._+-]+\.apk$/.test(apkName)) throw new Error('Invalid repository APK filename.');
        const apkResponse = await fetch('https://f-droid.org/repo/' + encodeURIComponent(apkName), { headers: { 'User-Agent': 'MorrisonsModStore/1.0' }, signal: AbortSignal.timeout(60000) });
        if (!apkResponse.ok) throw new Error(`APK download failed (${apkResponse.status}).`);
        const bytes = Buffer.from(await apkResponse.arrayBuffer());
        if (bytes.length !== size) throw new Error('Downloaded APK size does not match the signed repository metadata.');
        const digest = crypto.createHash('sha256').update(bytes).digest('hex');
        if (latest.hash && digest.toLowerCase() !== String(latest.hash).toLowerCase()) throw new Error('APK SHA-256 does not match F-Droid repository metadata.');
        const scanReport = scanApkBuffer(bytes);
        if (!scanReport.isValidZipContainer || !scanReport.hasManifestEntry || !scanReport.hasDexEntry) throw new Error('APK failed basic package structure checks.');
        const category = fdroidCategorySlug(meta.categories, store);
        if (!category) throw new Error('No suitable store category exists.');
        const id = 'app-' + crypto.randomUUID();
        const apkStoragePath = 'private/apks/' + id + '.apk';
        await uploadStorageFile(apkStoragePath, bytes, 'application/vnd.android.package-archive');
        const name = cleanImportedAppName(meta.name, packageName);
        const summary = String(meta.summary || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
        const description = String(meta.description || meta.summary || name).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1800);
        const artwork = await createAutoImportArtwork(packageName, name, summary, category.name);
        const now = new Date().toISOString();
        store.apps.unshift({
          id, name, packageName, developerName: String(meta.authorName || 'F-Droid contributor').slice(0, 80),
          uploaderId: req.user!.id, uploaderUsername: req.user!.username, uploaderVerified: req.user!.isVerifiedDeveloper,
          categorySlug: category.slug, categoryName: category.name, group: category.group,
          version, versionCode: Math.max(1, Number(latest.versionCode || 1)), description,
          iconUrl: artwork.iconUrl, screenshotUrls: artwork.previewUrls, apkSizeBytes: bytes.length, apkOriginalName: apkName,
          sha256: digest, status: 'pending', isFeatured: false, downloadsCount: 0, ratingAverage: 0,
          ratingCount: 0, minAndroid: 'See F-Droid compatibility details', ownershipDeclared: true,
          scanReport, createdAt: now, updatedAt: now, apkStoragePath, apkStorageZone: 'private',
        } as any);
        created.push(id);
      } catch (error) {
        rejected.push({ packageName, reason: error instanceof Error ? error.message : 'Import failed.' });
      }
    }
    if (created.length) saveStore(store);
    res.status(created.length ? 201 : 422).json({ createdCount: created.length, rejectedCount: rejected.length, createdAppIds: created, rejected, statusMessage: 'Imported apps remain private and pending individual administrator approval.' });
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'F-Droid import failed.' });
  }
});

// Administrator-only bulk APK importer. Files are quarantined and remain pending review.
app.post(
  '/api/admin/bulk-import',
  requireSuperAdmin,
  upload.array('apks', 8),
  async (req: AuthedRequest, res) => {
    const files = (req.files as Express.Multer.File[] | undefined) || [];
    const created: string[] = [];
    const rejected: Array<{ filename: string; reason: string }> = [];
    try {
      if (files.length === 0) {
        res.status(400).json({ error: 'Attach one or more APK files using the apks field.' });
        return;
      }

      let manifest: any;
      try {
        manifest = JSON.parse(String(req.body?.manifest || '[]'));
      } catch {
        res.status(400).json({ error: 'Manifest must be valid JSON.' });
        return;
      }
      if (!Array.isArray(manifest) || manifest.length !== files.length) {
        res.status(400).json({ error: 'Manifest must contain exactly one metadata entry per APK, in the same order.' });
        return;
      }

      const store = getStore();
      const seen = new Set<string>();
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const meta = manifest[i] || {};
        const reject = (reason: string) => rejected.push({ filename: sanitizeFilename(file.originalname), reason });

        if (!file.originalname.toLowerCase().endsWith('.apk')) { reject('Only .apk files are accepted.'); continue; }
        const name = String(meta.name || '').trim().slice(0, 80);
        const version = String(meta.version || '').trim().slice(0, 24);
        const packageName = String(meta.packageName || '').trim().toLowerCase();
        const developerName = String(meta.developerName || '').trim().slice(0, 80);
        const categorySlug = String(meta.categorySlug || '').trim().toLowerCase();
        const description = String(meta.description || '').trim().slice(0, 2500);
        const minAndroid = String(meta.minAndroid || 'Android 9+').trim().slice(0, 30);
        const ownershipDeclared = meta.ownershipDeclared === true;
        const category = store.categories.find(c => c.slug === categorySlug);

        if (!name || !version || !developerName || description.length < 10 ||
            !/^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(packageName) || !category || !ownershipDeclared) {
          reject('Required metadata is missing or invalid, category is unknown, or redistribution rights were not confirmed.');
          continue;
        }
        const key = packageName + '@' + version;
        if (seen.has(key) || store.apps.some(a => a.packageName === packageName && a.version === version && a.status !== 'removed')) {
          reject('This package name and version already exists in the catalogue.');
          continue;
        }
        seen.add(key);

        const scanReport = scanApkBuffer(file.buffer);
        if (!scanReport.isValidZipContainer || !scanReport.hasManifestEntry || !scanReport.hasDexEntry) {
          reject('APK failed basic package structure checks.');
          continue;
        }

        const appId = 'app-' + crypto.randomUUID();
        const apkStoragePath = 'private/apks/' + appId + '.apk';
        await uploadStorageFile(apkStoragePath, file.buffer, 'application/vnd.android.package-archive');

        const now = new Date().toISOString();
        const record = {
          id: appId, name, packageName, developerName,
          uploaderId: req.user!.id, uploaderUsername: req.user!.username,
          uploaderVerified: req.user!.isVerifiedDeveloper,
          categorySlug: category.slug, categoryName: category.name, group: category.group,
          version, versionCode: Math.max(1, Number(String(meta.versionCode || '').replace(/[^0-9]/g, '')) || 1),
          changelog: String(meta.changelog || '').trim().slice(0, 600) || undefined,
          description, iconUrl: '/icon.svg', screenshotUrls: [],
          apkSizeBytes: file.size, apkOriginalName: sanitizeFilename(file.originalname),
          sha256: scanReport.sha256, status: 'pending' as const, isFeatured: false,
          downloadsCount: 0, ratingAverage: 0, ratingCount: 0, minAndroid,
          ownershipDeclared: true, scanReport, createdAt: now, updatedAt: now,
          apkStoragePath, apkStorageZone: 'private' as const,
        };
        store.apps.unshift(record);
        addNotification(
          req.user!.id, 'security', 'Bulk import awaiting review',
          name + ' v' + version + ' was quarantined privately pending admin review.', appId,
        );
        created.push(appId);
      }

      if (created.length) saveStore(store);
      res.status(created.length ? 201 : 422).json({
        statusMessage: 'Imported APKs are quarantined pending individual admin review.',
        createdCount: created.length,
        rejectedCount: rejected.length,
        createdAppIds: created,
        rejected,
      });
    } catch (error) {
      console.error('Bulk APK import failed:', error);
      res.status(500).json({
        error: 'Bulk import stopped. Some earlier files may already be quarantined; check the admin submissions list before retrying.',
        createdAppIds: created,
        rejected,
      });
    }
  },
);

// Push a new version of an existing app owned by the uploader (triggers update notifications after approval)
app.post('/api/apps/:id/reviews', requireAuth, (req: AuthedRequest, res) => {
  const store = getStore();
  const target = store.apps.find((a) => a.id === req.params.id && a.status === 'approved');
  if (!target) {
    res.status(404).json({ error: 'Application not found.' });
    return;
  }
  const rating = Number(req.body?.rating);
  const comment = String(req.body?.comment || '').trim().slice(0, 800);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    res.status(400).json({ error: 'Rating must be between 1 and 5 stars.' });
    return;
  }
  if (comment.length < 3) {
    res.status(400).json({ error: 'Please enter a short review comment.' });
    return;
  }

  const existing = store.reviews.find((r) => r.appId === target.id && r.userId === req.user!.id);
  if (existing) {
    existing.rating = rating;
    existing.comment = comment;
    existing.createdAt = new Date().toISOString();
  } else {
    store.reviews.unshift({
      id: `rev-${crypto.randomUUID()}`,
      appId: target.id,
      userId: req.user!.id,
      username: req.user!.username,
      userAvatarUrl: req.user!.avatarUrl,
      isVerifiedDeveloper: req.user!.isVerifiedDeveloper,
      rating,
      comment,
      createdAt: new Date().toISOString(),
    });
  }

  recalculateAppRatings(target.id);
  saveStore(store);

  const reviews = store.reviews
    .filter((r) => r.appId === target.id)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  res.status(201).json({ app: toPublicApp(target), reviews });
});

app.get('/api/apps/:id/download', async (req, res) => {
  try {
    const store = getStore();
    const target = store.apps.find((a) => a.id === req.params.id);

    if (!target) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

    if (target.status !== 'approved' || target.apkStorageZone !== 'public') {
      res.status(403).json({ error: 'Only approved applications may be downloaded.' });
      return;
    }

    if (!target.apkStoragePath.startsWith('public/apks/')) {
      res.status(400).json({ error: 'Invalid file reference.' });
      return;
    }

    const fileBuf = await downloadStorageFile(target.apkStoragePath);
    const actualHash = computeSha256(fileBuf);

    if (actualHash !== target.sha256) {
      res.status(500).json({ error: 'Integrity check failed. Download halted for safety.' });
      return;
    }

    target.downloadsCount += 1;
    const viewer = getBearerUser(req);

    if (viewer) {
      store.downloads.unshift({
        id: `dl-${crypto.randomUUID()}`,
        userId: viewer.id,
        appId: target.id,
        appName: target.name,
        appIconUrl: target.iconUrl,
        categoryName: target.categoryName,
        versionDownloaded: target.version,
        downloadedAt: new Date().toISOString(),
      });
    }

    saveStore(store);

    const safeDownloadName = sanitizeFilename(
      `${target.name.replace(/\\s+/g, '-')}-v${target.version}.apk`
    );

    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Integrity-SHA256', actualHash);
    res.setHeader('Cache-Control', 'no-store');
    res.send(fileBuf);
  } catch (error) {
    console.error('APK download failed:', error);
    res.status(404).json({ error: 'APK file is unavailable.' });
  }
});

app.post('/api/apps/:id/report', (req, res) => {
  const store = getStore();
  const target = store.apps.find((a) => a.id === req.params.id);
  if (!target) {
    res.status(404).json({ error: 'Application not found.' });
    return;
  }
  const viewer = getBearerUser(req);
  const kindRaw = String(req.body?.kind || 'other');
  const allowedKinds = ['malware', 'copyright', 'broken', 'misleading', 'other'] as const;
  const kind = allowedKinds.includes(kindRaw as (typeof allowedKinds)[number])
    ? (kindRaw as (typeof allowedKinds)[number])
    : 'other';
  const details = String(req.body?.details || '').trim().slice(0, 1200);
  const contactEmail = String(req.body?.contactEmail || '').trim().slice(0, 120);

  if (details.length < 8) {
    res.status(400).json({ error: 'Please include brief details describing the issue.' });
    return;
  }

  store.reports.unshift({
    id: `rpt-${crypto.randomUUID()}`,
    appId: target.id,
    appName: target.name,
    reporterId: viewer?.id,
    reporterUsername: viewer?.username || 'Anonymous visitor',
    kind,
    details,
    contactEmail: contactEmail || viewer?.email || undefined,
    status: 'open',
    createdAt: new Date().toISOString(),
  });
  saveStore(store);

  res.status(201).json({ ok: true, message: 'Report submitted for MORRISON super admin review.' });
});

// ============================================================
// SUPER ADMIN (MORRISON) SETUP & PROTECTED ROUTES
// ============================================================

app.get('/api/admin/status', (_req, res) => {
  const store = getStore();
  res.json({
    claimed: store.adminClaimed,
    passcodeConfigured: Boolean(process.env.ADMIN_PASSCODE?.trim()),
    adminDisplayName: 'MORRISON',
  });
});

// One-time first-run claim when ADMIN_PASSCODE is unset and no super admin has been claimed yet
app.post('/api/admin/claim', (req, res) => {
  if (process.env.ADMIN_PASSCODE?.trim()) {
    res.status(403).json({ error: 'Super Admin access is managed by server ADMIN_PASSCODE.' });
    return;
  }
  const store = getStore();
  if (store.adminClaimed) {
    res.status(403).json({ error: 'Super Admin account has already been claimed. Please sign in.' });
    return;
  }

  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 120);
  const password = String(req.body?.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: 'Enter a valid administrator email.' });
    return;
  }
  if (password.length < 10) {
    res.status(400).json({ error: 'Administrator password must be at least 10 characters.' });
    return;
  }

  const adminUser: StoredUser = {
    id: 'admin-morrison',
    username: 'MORRISON',
    displayName: 'MORRISON (Super Admin)',
    email,
    role: 'super_admin',
    avatarUrl: '/icon.svg',
    bio: 'Founder & Super Administrator of MORRISONS MOD STORE.',
    isVerifiedDeveloper: true,
    isSuspended: false,
    createdAt: new Date().toISOString(),
    passwordHash: hashPassword(password),
  };

  store.users = store.users.filter((u) => u.role !== 'super_admin');
  store.users.unshift(adminUser);
  store.adminClaimed = true;
  saveStore(store);

  const token = createSessionToken(adminUser.id, 'super_admin');
  res.status(201).json({ user: toPublicUser(adminUser), token });
});

app.post('/api/admin/passcode-login', (req, res) => {
  const passcode = String(req.body?.passcode || '');
  if (!verifyAdminPasscode(passcode)) {
    res.status(401).json({ error: 'Invalid administrator passcode.' });
    return;
  }
  const store = getStore();
  const adminUser = getOrCreatePasscodeAdminUser(store);
  const token = createSessionToken(adminUser.id, 'super_admin');
  res.json({ user: toPublicUser(adminUser), token });
});

app.delete('/api/admin/apps', requireSuperAdmin, (_req, res) => {
  const store = getStore();

  const deletedCounts = {
    apps: store.apps.length,
    reviews: store.reviews.length,
    downloads: store.downloads.length,
    reports: store.reports.length,
  };

  store.apps = [];
  store.reviews = [];
  store.downloads = [];
  store.reports = [];

  saveStore(store);
  res.json({ message: 'All app listings and related records deleted.', deletedCounts });
});

app.get('/api/admin/dashboard', requireSuperAdmin, (req, res) => {
  const requestedSection = String(req.query.section || 'apps');
  const section = ['apps', 'users', 'reports', 'categories', 'stats', 'ai', 'bots', 'bulk', 'auto'].includes(requestedSection)
    ? requestedSection
    : 'apps';
  const store = getStore();
  const catTotals = new Map<string, { categoryName: string; downloads: number; count: number }>();
  for (const cat of store.categories) {
    catTotals.set(cat.slug, { categoryName: cat.name, downloads: 0, count: 0 });
  }
  for (const a of store.apps) {
    const entry = catTotals.get(a.categorySlug) || { categoryName: a.categoryName, downloads: 0, count: 0 };
    entry.downloads += a.downloadsCount;
    if (a.status === 'approved') entry.count += 1;
    catTotals.set(a.categorySlug, entry);
  }

  const approvedApps = store.apps.filter((a) => a.status === 'approved');
  const stats: AdminStats = {
    totalApps: store.apps.length,
    approvedApps: approvedApps.length,
    pendingApps: store.apps.filter((a) => a.status === 'pending').length,
    rejectedApps: store.apps.filter((a) => a.status === 'rejected').length,
    totalDownloads: store.apps.reduce((sum, a) => sum + a.downloadsCount, 0),
    totalUsers: store.users.filter((u) => u.role !== 'super_admin').length,
    verifiedDevelopers: store.users.filter((u) => u.role !== 'super_admin' && u.isVerifiedDeveloper).length,
    suspendedUsers: store.users.filter((u) => u.isSuspended).length,
    openReports: store.reports.filter((r) => r.status === 'open').length,
    downloadsByCategory: Array.from(catTotals.values()).sort((a, b) => b.downloads - a.downloads),
    topApps: [...approvedApps]
      .sort((a, b) => b.downloadsCount - a.downloadsCount)
      .slice(0, 6)
      .map((a) => ({
        id: a.id,
        name: a.name,
        categoryName: a.categoryName,
        downloadsCount: a.downloadsCount,
        ratingAverage: a.ratingAverage,
      })),
  };

  // Return only the active section's records; sending every user, report and app
  // on every dashboard visit makes the admin console progressively slower.
  res.json({
    stats,
    ...(section === 'apps' ? { apps: store.apps.map(toPublicApp) } : {}),
    ...(['users', 'bots'].includes(section) ? { users: store.users.filter((u) => u.role !== 'super_admin').map(toPublicUser) } : {}),
    ...(section === 'categories' ? { categories: store.categories } : {}),
    ...(section === 'reports' ? { reports: store.reports } : {}),
  });
});


app.post('/api/admin/ai/prepare', requireSuperAdmin, async (req, res) => {
  console.log('[MORRISON AI] Request received');

  try {
    const appName = typeof req.body?.appName === 'string'
      ? req.body.appName.trim()
      : '';
    const sourceUrl = typeof req.body?.sourceUrl === 'string'
      ? req.body.sourceUrl.trim()
      : '';

    if (!appName || appName.length > 80) {
      res.status(400).json({ error: 'Enter an app name (maximum 80 characters).' });
      return;
    }

    if (sourceUrl) {
      try {
        const parsed = new URL(sourceUrl);
        if (parsed.protocol !== 'https:') throw new Error();
      } catch {
        res.status(400).json({ error: 'Source link must be a valid HTTPS URL.' });
        return;
      }
    }

    const prompt = `Prepare a draft app-store listing for: ${appName}
Official source supplied by the administrator: ${sourceUrl || 'Not supplied'}

Return ONLY valid JSON with these fields:
{
  "name": "App name",
  "shortDescription": "Short description",
  "description": "Detailed description",
  "developer": "Developer name or Unknown",
  "version": "Unknown unless verified",
  "packageName": "Unknown unless verified",
  "category": "Suggested category",
  "sourceUrl": "Supplied source URL or empty",
  "verificationNotes": "What still needs checking"
}

Important:
Do not invent version numbers, package names, developer details or download links.
Do not claim you visited or verified the source.
Mark uncertain information as Unknown.
This is a draft for human review, not an approval.`;

    let output = '';
    let provider = '';

    // Try Gemini first, with retries for temporary failures.
    const geminiKey = process.env.GEMINI_API_KEY;

    if (geminiKey) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch(
            'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': geminiKey
              },
              body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: { responseMimeType: 'application/json' }
              }),
              signal: AbortSignal.timeout(20000)
            }
          );

          const data: any = await response.json().catch(() => ({}));

          if (response.ok) {
            output = data.candidates?.[0]?.content?.parts
              ?.map((part: { text?: string }) => part.text || '')
              .join('') || '';
            if (output) provider = 'Gemini';
            break;
          }

          console.error('[MORRISON AI] Gemini error:', response.status, JSON.stringify(data));

          if (![429, 500, 502, 503, 504].includes(response.status)) break;

          if (attempt < 2) {
            const delay = [2000, 4000][attempt];
            console.log(`[MORRISON AI] Gemini retry ${attempt + 1} after HTTP ${response.status}`);
            await new Promise(resolve => setTimeout(resolve, delay));
          }
        } catch (error: any) {
          console.error('[MORRISON AI] Gemini connection error:', error);

          const timedOut =
            error?.name === 'TimeoutError' ||
            error?.name === 'AbortError' ||
            error?.cause?.code === 'UND_ERR_HEADERS_TIMEOUT';

          if (timedOut) {
            console.log('[MORRISON AI] Gemini timed out. Switching to backup immediately.');
            break;
          }

          if (attempt < 2) {
            await new Promise(resolve => setTimeout(resolve, [2000, 4000][attempt]));
          }
        }
      }
    }

    // If Gemini is unavailable, use OpenRouter's free-model router.
    if (!output && process.env.OPENROUTER_API_KEY) {
      console.log('[MORRISON AI] Switching to OpenRouter backup');

      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://morrisons-mod-hub.onrender.com',
          'X-Title': 'MORRISONS MOD STORE'
        },
        body: JSON.stringify({
          model: 'openrouter/free',
          messages: [
            { role: 'user', content: prompt }
          ]
        })
      });

      const data: any = await response.json().catch(() => ({}));

      if (response.ok) {
        const content = data.choices?.[0]?.message?.content;
        output = typeof content === 'string' ? content : '';
        if (output) provider = 'OpenRouter';
      } else {
        console.error('[MORRISON AI] OpenRouter error:', response.status, JSON.stringify(data));
      }
    }

    if (!output) {
      res.status(502).json({
        error: 'Both AI providers are unavailable or returned no response. Please try again later.'
      });
      return;
    }

    // Remove optional Markdown fences before parsing the JSON.
    const cleanedOutput = output
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();

    const result = JSON.parse(cleanedOutput);
    console.log(`[MORRISON AI] Listing prepared using ${provider}`);
    res.json({ result, status: 'draft_for_review', provider });
  } catch (error) {
    console.error('AI preparation error:', error);
    res.status(500).json({ error: 'Unable to prepare app information.' });
  }
});

app.get('/api/admin/apps/:id/inspect-apk', requireSuperAdmin, async (req, res) => {
  try {
    const store = getStore();
    const target = store.apps.find((a) => a.id === req.params.id);

    if (!target) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

    if (!['private', 'public'].includes(target.apkStorageZone) ||
        !target.apkStoragePath.startsWith(`${target.apkStorageZone}/apks/`)) {
      res.status(400).json({ error: 'Invalid file reference.' });
      return;
    }

    const fileBuf = await downloadStorageFile(target.apkStoragePath);
    const safeName = sanitizeFilename(
      `REVIEW-ONLY-${target.name}-v${target.version}.apk`
    );

    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.send(fileBuf);
  } catch (error) {
    console.error('APK inspection download failed:', error);
    res.status(404).json({ error: 'APK file not found.' });
  }
});

app.post('/api/admin/apps/:id/approve', requireSuperAdmin, async (req, res) => {
  try {
    const store = getStore();
    const target = store.apps.find((a) => a.id === req.params.id);

    if (!target) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

    if (target.apkStorageZone === 'private') {
      const filename = target.apkStoragePath.split('/').pop();

      if (!filename || target.apkStoragePath !== `private/apks/${filename}`) {
        res.status(400).json({ error: 'Invalid APK storage path.' });
        return;
      }

      const destinationPath = `public/apks/${filename}`;
      await moveStorageFile(target.apkStoragePath, destinationPath);
      target.apkStoragePath = destinationPath;
      target.apkStorageZone = 'public';
    }

    target.status = 'approved';
    target.rejectionReason = undefined;
    target.approvedAt = new Date().toISOString();
    target.updatedAt = new Date().toISOString();

    addNotification(
      target.uploaderId,
      'approval',
      'Application Approved',
      `Your submission "${target.name} v${target.version}" was approved by MORRISON and is now live for free download.`,
      target.id,
    );

    saveStore(store);
    res.json({ app: toPublicApp(target) });
  } catch (error) {
    console.error('APK approval failed:', error);
    res.status(500).json({ error: 'Could not approve application.' });
  }
});

app.post('/api/admin/apps/:id/reject', requireSuperAdmin, async (req, res) => {
  try {
    const store = getStore();
    const target = store.apps.find((a) => a.id === req.params.id);

    if (!target) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

    const reason = String(
      req.body?.reason || 'Did not meet store review or security requirements.'
    ).trim().slice(0, 400);

    if (target.apkStorageZone === 'public') {
      const filename = target.apkStoragePath.split('/').pop();

      if (!filename || target.apkStoragePath !== `public/apks/${filename}`) {
        res.status(400).json({ error: 'Invalid APK storage path.' });
        return;
      }

      const destinationPath = `private/apks/${filename}`;
      await moveStorageFile(target.apkStoragePath, destinationPath);
      target.apkStoragePath = destinationPath;
      target.apkStorageZone = 'private';
    }

    target.status = 'rejected';
    target.isFeatured = false;
    target.rejectionReason = reason;
    target.updatedAt = new Date().toISOString();

    addNotification(
      target.uploaderId,
      'rejection',
      'Application Rejected',
      `Your submission "${target.name} v${target.version}" was rejected: ${reason}`,
      target.id,
    );

    saveStore(store);
    res.json({ app: toPublicApp(target) });
  } catch (error) {
    console.error('APK rejection failed:', error);
    res.status(500).json({ error: 'Could not reject application.' });
  }
});

app.delete('/api/admin/apps/:id', requireSuperAdmin, async (req, res) => {
  try {
    const store = getStore();
    const target = store.apps.find((a) => a.id === req.params.id);

    if (!target) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

    if (target.apkStorageZone === 'public') {
      const filename = target.apkStoragePath.split('/').pop();

      if (!filename || target.apkStoragePath !== `public/apks/${filename}`) {
        res.status(400).json({ error: 'Invalid APK storage path.' });
        return;
      }

      const destinationPath = `private/apks/${filename}`;
      await moveStorageFile(target.apkStoragePath, destinationPath);
      target.apkStoragePath = destinationPath;
      target.apkStorageZone = 'private';
    }

    target.status = 'removed';
    target.isFeatured = false;
    target.updatedAt = new Date().toISOString();

    addNotification(
      target.uploaderId,
      'security',
      'Application Removed',
      `"${target.name}" was removed from public listing by MORRISON.`,
      target.id,
    );

    saveStore(store);
    res.json({ app: toPublicApp(target) });
  } catch (error) {
    console.error('APK removal failed:', error);
    res.status(500).json({ error: 'Could not remove application.' });
  }
});

app.patch('/api/admin/apps/:id/feature', requireSuperAdmin, (req, res) => {
  const store = getStore();
  const target = store.apps.find((a) => a.id === req.params.id);
  if (!target) {
    res.status(404).json({ error: 'Application not found.' });
    return;
  }
  target.isFeatured = Boolean(req.body?.isFeatured);
  target.updatedAt = new Date().toISOString();
  saveStore(store);
  res.json({ app: toPublicApp(target) });
});

// Publish a version update so users with previous downloads receive Update Available notifications
app.post('/api/admin/apps/:id/bump-version', requireSuperAdmin, (req, res) => {
  const store = getStore();
  const target = store.apps.find((a) => a.id === req.params.id);
  if (!target) {
    res.status(404).json({ error: 'Application not found.' });
    return;
  }
  const nextVersion = String(req.body?.version || '').trim().slice(0, 24);
  const changelog = String(req.body?.changelog || 'Maintenance and security update.').trim().slice(0, 400);
  if (!nextVersion) {
    res.status(400).json({ error: 'Enter a new version number.' });
    return;
  }
  target.previousVersion = target.version;
  target.version = nextVersion;
  target.versionCode += 1;
  target.changelog = changelog;
  target.updatedAt = new Date().toISOString();

  const notified = new Set<string>();
  for (const dl of store.downloads) {
    if (dl.appId === target.id && !notified.has(dl.userId)) {
      notified.add(dl.userId);
      addNotification(
        dl.userId,
        'update',
        `Update available for ${target.name}`,
        `Version ${nextVersion} is ready to download (previously v${target.previousVersion}). ${changelog}`,
        target.id,
      );
    }
  }
  saveStore(store);
  res.json({ app: toPublicApp(target) });
});

app.patch('/api/admin/users/:id/verify', requireSuperAdmin, (req, res) => {
  const store = getStore();
  const target = store.users.find((u) => u.id === req.params.id && u.role !== 'super_admin');
  if (!target) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }
  target.isVerifiedDeveloper = Boolean(req.body?.isVerifiedDeveloper);
  for (const a of store.apps) {
    if (a.uploaderId === target.id) a.uploaderVerified = target.isVerifiedDeveloper;
  }
  for (const r of store.reviews) {
    if (r.userId === target.id) r.isVerifiedDeveloper = target.isVerifiedDeveloper;
  }
  addNotification(
    target.id,
    'system',
    target.isVerifiedDeveloper ? 'Developer Badge Verified' : 'Developer Badge Updated',
    target.isVerifiedDeveloper
      ? 'MORRISON verified your developer profile. Your yellow badge now appears across listings.'
      : 'Your developer verification badge has been removed.',
  );
  saveStore(store);
  res.json({ user: toPublicUser(target) });
});

app.patch('/api/admin/users/:id/suspend', requireSuperAdmin, (req, res) => {
  const store = getStore();
  const target = store.users.find((u) => u.id === req.params.id && u.role !== 'super_admin');
  if (!target) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }
  target.isSuspended = Boolean(req.body?.isSuspended);
  saveStore(store);
  res.json({ user: toPublicUser(target) });
});


app.post('/api/admin/bots/seed', requireSuperAdmin, (req, res) => {
  const store = getStore();
  const created = ensureBotPublishers(store);
  if (created > 0) saveStore(store);

  res.json({
    message: `${created} new automated publisher accounts created.`,
    created,
    total: store.users.filter((u) => u.isAutomatedPublisher).length,
  });
});

app.patch('/api/admin/bots/:id/status', requireSuperAdmin, (req, res) => {
  const store = getStore();
  const bot = store.users.find(
    (u) => u.id === req.params.id && u.isAutomatedPublisher === true
  );

  if (!bot) {
    res.status(404).json({ error: 'Automated publisher not found.' });
    return;
  }

  const status = req.body?.status;
  if (status !== 'active' && status !== 'paused') {
    res.status(400).json({ error: 'Status must be active or paused.' });
    return;
  }

  bot.botStatus = status;
  bot.isSuspended = status === 'paused';
  saveStore(store);
  res.json({ user: toPublicUser(bot) });
});

app.delete('/api/admin/bots/:id', requireSuperAdmin, (req, res) => {
  const store = getStore();
  const index = store.users.findIndex(
    (u) => u.id === req.params.id && u.isAutomatedPublisher === true
  );

  if (index === -1) {
    res.status(404).json({ error: 'Automated publisher not found.' });
    return;
  }

  const bot = store.users[index];
  const hasApps = store.apps.some((app) => app.uploaderId === bot.id);

  if (hasApps) {
    res.status(409).json({
      error: 'This bot has app submissions. Remove or reassign its apps before deleting the account.',
    });
    return;
  }

  store.users.splice(index, 1);
  saveStore(store);
  res.json({ message: 'Automated publisher removed.' });
});

app.post('/api/admin/categories', requireSuperAdmin, (req, res) => {
  const store = getStore();
  const name = String(req.body?.name || '').trim().slice(0, 40);
  const group = req.body?.group === 'games' ? 'games' : 'apps';
  const description = String(req.body?.description || '').trim().slice(0, 140);
  if (name.length < 2) {
    res.status(400).json({ error: 'Category name is required.' });
    return;
  }
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (store.categories.some((c) => c.slug === slug)) {
    res.status(409).json({ error: 'Category already exists.' });
    return;
  }
  const cat = {
    id: `cat-${crypto.randomUUID().slice(0, 8)}`,
    name,
    slug,
    group: group as 'games' | 'apps',
    description: description || `${name} Android applications.`,
  };
  store.categories.push(cat);
  saveStore(store);
  res.status(201).json({ category: cat, categories: store.categories });
});

app.delete('/api/admin/categories/:id', requireSuperAdmin, (req, res) => {
  const store = getStore();
  const idx = store.categories.findIndex((c) => c.id === req.params.id);
  if (idx === -1) {
    res.status(404).json({ error: 'Category not found.' });
    return;
  }
  const slug = store.categories[idx].slug;
  if (store.apps.some((a) => a.categorySlug === slug && a.status === 'approved')) {
    res.status(409).json({ error: 'Remove or recategorize approved apps before deleting this category.' });
    return;
  }
  store.categories.splice(idx, 1);
  saveStore(store);
  res.json({ categories: store.categories });
});

app.patch('/api/admin/reports/:id', requireSuperAdmin, (req, res) => {
  const store = getStore();
  const report = store.reports.find((r) => r.id === req.params.id);
  if (!report) {
    res.status(404).json({ error: 'Report not found.' });
    return;
  }
  const nextStatus = req.body?.status === 'resolved' ? 'resolved' : req.body?.status === 'dismissed' ? 'dismissed' : 'open';
  report.status = nextStatus;
  report.adminNote = typeof req.body?.adminNote === 'string' ? req.body.adminNote.trim().slice(0, 400) : undefined;
  report.resolvedAt = nextStatus === 'open' ? undefined : new Date().toISOString();
  saveStore(store);
  res.json({ report });
});

// Safe error handler for Multer / JSON parsing
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof multer.MulterError) {
    res.status(400).json({ error: `Upload error: ${err.message}` });
    return;
  }
  res.status(500).json({ error: 'Unexpected server error.' });
});

async function startServer() {
  await initializeStore();
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'API route not found.' });
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MORRISONS MOD STORE running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
