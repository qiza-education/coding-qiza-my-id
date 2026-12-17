import { neon } from '@neondatabase/serverless';
import { Hono, type Context, type Next } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

export interface CloudflareEnv {
  DATABASE_URL?: string;
  SESSION_SECRET?: string;
  QIZA_PORTAL_URL?: string;
  ALLOW_DEMO_LOGIN?: string;
  APP_URL?: string;
}

interface StudentProfile {
  user_id: string;
  name: string;
  jenjang: 'SD' | 'SMP';
  kelas: string | number;
  email_verified: boolean;
  plan: 'FREE_TRIAL' | 'PRO_AKTIF';
  credits: number;
}

interface SessionPayload {
  student: StudentProfile;
  ssoToken?: string;
  isDemo: boolean;
  levelFromSso?: number;
  issuedAt: number;
  exp: number;
}

interface StoredProgress {
  user_id: string;
  lastLevel: number;
  lastMission?: number;
  completedLevels: number[];
  completedMissionsByLevel?: Record<number, number[]>;
  starsByLevel: Record<number, number>;
  blocksByLevel: Record<string, unknown[]>;
  fase1BadgeEarned?: boolean;
  fase1BadgeEarnedAt?: string;
  updatedAt: string;
}

interface StoredGameRecord {
  id: string;
  user_id: string;
  title: string;
  templateId: string;
  backdrop: string;
  spriteCount: number;
  updatedAt: string;
  project: Record<string, unknown>;
}

const SSO_ISS = 'portal.qiza.my.id';
const SSO_AUD = 'coding.qiza.my.id';
const APP_SLUG = 'coding-blok';
const SESSION_COOKIE_NAME = 'qiza_coding_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours
const SESSION_TTL_SEC = 60 * 60 * 12;
const STUDIO_CREDIT_COST = 10;
const PREMIUM_TEMPLATE_IDS = new Set(['space_shooter', 'sky_jumper']);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Fallback ephemeral secret per isolate only when SESSION_SECRET env var is missing
let fallbackIsolateSecret: string | null = null;
function getSessionSecret(env: CloudflareEnv): string {
  const configured = env.SESSION_SECRET?.trim();
  if (configured && configured.length >= 16) {
    return configured;
  }
  if (!fallbackIsolateSecret) {
    fallbackIsolateSecret = randomHex(32);
  }
  return fallbackIsolateSecret;
}

function getPortalUrl(env: CloudflareEnv): string {
  return (env.QIZA_PORTAL_URL || 'https://qiza.my.id').trim().replace(/\/$/, '');
}

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const base64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function utf8ToBase64Url(text: string): string {
  return bytesToBase64Url(encoder.encode(text));
}

function base64UrlToUtf8(b64url: string): string {
  return decoder.decode(base64UrlToBytes(b64url));
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

async function signSession(payload: SessionPayload, secret: string): Promise<string> {
  const encoded = utf8ToBase64Url(JSON.stringify(payload));
  const key = await importHmacKey(secret);
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(encoded));
  const sig = bytesToBase64Url(new Uint8Array(sigBuf));
  return `${encoded}.${sig}`;
}

async function verifySession(
  token: string | undefined,
  secret: string
): Promise<SessionPayload | null> {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  try {
    const key = await importHmacKey(secret);
    const sigBytes = base64UrlToBytes(sig);
    const validSig = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      encoder.encode(encoded)
    );
    if (!validSig) return null;

    const parsed = JSON.parse(base64UrlToUtf8(encoded)) as SessionPayload;
    if (!parsed || typeof parsed !== 'object' || !parsed.student?.user_id) {
      return null;
    }
    if (typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function sanitizeUserId(raw: unknown): string {
  const str = String(raw ?? '').trim();
  if (!str || str.length > 64 || !/^[A-Za-z0-9_.-]+$/.test(str)) {
    throw new Error('Format user_id siswa tidak valid');
  }
  return str;
}

function normalizeStudent(raw: Record<string, unknown>): StudentProfile {
  const userId = sanitizeUserId(raw.user_id ?? raw.id);
  const name = String(raw.name ?? 'Siswa QIZA').trim().slice(0, 80) || 'Siswa QIZA';
  const rawJenjang = String(raw.jenjang ?? 'SD').toUpperCase();
  const jenjang: 'SD' | 'SMP' = rawJenjang === 'SMP' ? 'SMP' : 'SD';
  const kelas =
    raw.kelas !== undefined && raw.kelas !== null
      ? String(raw.kelas).slice(0, 48)
      : jenjang === 'SD'
        ? '5'
        : '7';
  const email_verified = Boolean(raw.email_verified ?? true);
  const rawPlan = String(raw.plan ?? 'FREE_TRIAL').toUpperCase();
  const plan: 'FREE_TRIAL' | 'PRO_AKTIF' = rawPlan === 'PRO_AKTIF' ? 'PRO_AKTIF' : 'FREE_TRIAL';
  const creditsNum = Number(raw.credits ?? 0);
  const credits = Number.isFinite(creditsNum) && creditsNum >= 0 ? Math.floor(creditsNum) : 0;

  return {
    user_id: userId,
    name,
    jenjang,
    kelas,
    email_verified,
    plan,
    credits,
  };
}

function sanitizeMissionsMap(input: unknown): Record<number, number[]> {
  const out: Record<number, number[]> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [k, v] of Object.entries(input)) {
    const lvl = Number(k);
    if (Number.isInteger(lvl) && lvl >= 1 && lvl <= 20 && Array.isArray(v)) {
      const cleaned = Array.from(
        new Set(v.map((m) => Number(m)).filter((m) => Number.isInteger(m) && m >= 1 && m <= 3))
      ).sort((a, b) => a - b);
      if (cleaned.length > 0) {
        out[lvl] = cleaned;
      }
    }
  }
  return out;
}

function sanitizeStarsMap(input: unknown): Record<number, number> {
  const out: Record<number, number> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [k, v] of Object.entries(input)) {
    const lvl = Number(k);
    const stars = Number(v);
    if (
      Number.isInteger(lvl) &&
      lvl >= 1 &&
      lvl <= 20 &&
      Number.isInteger(stars) &&
      stars >= 1 &&
      stars <= 3
    ) {
      out[lvl] = stars;
    }
  }
  return out;
}

function sanitizeBlocksMap(input: unknown): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [k, v] of Object.entries(input)) {
    if (/^([1-9]|1[0-9]|20)(:[1-3])?$/.test(k) && Array.isArray(v)) {
      out[k] = v.slice(0, 80);
    }
  }
  return out;
}

function createDefaultProgress(safeId: string): StoredProgress {
  return {
    user_id: safeId,
    lastLevel: 1,
    lastMission: 1,
    completedLevels: [],
    completedMissionsByLevel: {},
    starsByLevel: {},
    blocksByLevel: {},
    fase1BadgeEarned: false,
    updatedAt: new Date().toISOString(),
  };
}

function mapPgRowToProgress(row: Record<string, unknown>, fallbackUserId: string): StoredProgress {
  const completedRaw = Array.isArray(row.completed_levels) ? row.completed_levels : [];
  const completedLevels = completedRaw
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 20)
    .sort((a, b) => a - b);

  return {
    user_id: String(row.user_id ?? fallbackUserId),
    lastLevel:
      typeof row.last_level === 'number' && row.last_level >= 1 && row.last_level <= 20
        ? row.last_level
        : 1,
    lastMission:
      typeof row.last_mission === 'number' && row.last_mission >= 1 && row.last_mission <= 3
        ? row.last_mission
        : 1,
    completedLevels,
    completedMissionsByLevel: sanitizeMissionsMap(row.completed_missions_by_level),
    starsByLevel: sanitizeStarsMap(row.stars_by_level),
    blocksByLevel: sanitizeBlocksMap(row.blocks_by_level),
    fase1BadgeEarned: Boolean(row.fase1_badge_earned),
    fase1BadgeEarnedAt:
      typeof row.fase1_badge_earned_at === 'string' && row.fase1_badge_earned_at
        ? row.fase1_badge_earned_at
        : undefined,
    updatedAt:
      typeof row.updated_at === 'string' && row.updated_at
        ? row.updated_at
        : new Date().toISOString(),
  };
}

const schemaInitByUrl = new Map<string, Promise<void>>();
const memoryProgressStore = new Map<string, StoredProgress>();
const memoryGamesStore = new Map<string, StoredGameRecord[]>();
const memoryUnlockedTemplatesStore = new Map<string, string[]>();

async function ensureNeonSchema(databaseUrl: string) {
  const sql = neon(databaseUrl);
  let pending = schemaInitByUrl.get(databaseUrl);
  if (!pending) {
    pending = sql
      .transaction([
        sql`
          CREATE TABLE IF NOT EXISTS qiza_coding_progress (
            user_id TEXT PRIMARY KEY,
            last_level INTEGER NOT NULL DEFAULT 1,
            last_mission INTEGER NOT NULL DEFAULT 1,
            completed_levels JSONB NOT NULL DEFAULT '[]'::jsonb,
            completed_missions_by_level JSONB NOT NULL DEFAULT '{}'::jsonb,
            stars_by_level JSONB NOT NULL DEFAULT '{}'::jsonb,
            blocks_by_level JSONB NOT NULL DEFAULT '{}'::jsonb,
            fase1_badge_earned BOOLEAN NOT NULL DEFAULT FALSE,
            fase1_badge_earned_at TEXT,
            updated_at TEXT NOT NULL
          )
        `,
        sql`ALTER TABLE qiza_coding_progress ADD COLUMN IF NOT EXISTS last_mission INTEGER NOT NULL DEFAULT 1`,
        sql`ALTER TABLE qiza_coding_progress ADD COLUMN IF NOT EXISTS completed_missions_by_level JSONB NOT NULL DEFAULT '{}'::jsonb`,
        sql`
          CREATE TABLE IF NOT EXISTS qiza_coding_games (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            title TEXT NOT NULL,
            template_id TEXT NOT NULL,
            backdrop TEXT NOT NULL,
            sprite_count INTEGER NOT NULL DEFAULT 1,
            project_json JSONB NOT NULL,
            updated_at TEXT NOT NULL
          )
        `,
        sql`CREATE INDEX IF NOT EXISTS idx_qiza_coding_games_user_id ON qiza_coding_games (user_id)`,
        sql`
          CREATE TABLE IF NOT EXISTS qiza_coding_unlocked_templates (
            user_id TEXT NOT NULL,
            template_id TEXT NOT NULL,
            unlocked_at TEXT NOT NULL,
            PRIMARY KEY (user_id, template_id)
          )
        `,
      ])
      .then(() => undefined)
      .catch((err) => {
        schemaInitByUrl.delete(databaseUrl);
        throw err;
      });
    schemaInitByUrl.set(databaseUrl, pending);
  }
  await pending;
  return sql;
}

async function getStudentProgress(env: CloudflareEnv, userId: string): Promise<StoredProgress> {
  const safeId = sanitizeUserId(userId);
  const dbUrl = env.DATABASE_URL?.trim();
  if (dbUrl) {
    const sql = await ensureNeonSchema(dbUrl);
    const rows = await sql.query(
      `SELECT user_id, last_level, last_mission, completed_levels, completed_missions_by_level,
              stars_by_level, blocks_by_level, fase1_badge_earned, fase1_badge_earned_at, updated_at
       FROM qiza_coding_progress
       WHERE user_id = $1`,
      [safeId]
    );
    if (rows.length > 0) {
      return mapPgRowToProgress(rows[0] as Record<string, unknown>, safeId);
    }
    return createDefaultProgress(safeId);
  }

  return memoryProgressStore.get(safeId) ?? createDefaultProgress(safeId);
}

async function saveStudentProgress(
  env: CloudflareEnv,
  progress: StoredProgress
): Promise<StoredProgress> {
  const safeId = sanitizeUserId(progress.user_id);
  const existing = await getStudentProgress(env, safeId);
  const completedLevels = Array.isArray(progress.completedLevels)
    ? Array.from(
        new Set(progress.completedLevels.filter((n) => Number.isInteger(n) && n >= 1 && n <= 20))
      ).sort((a, b) => a - b)
    : [];
  const badgeEarned = Boolean(
    existing.fase1BadgeEarned || progress.fase1BadgeEarned || completedLevels.includes(10)
  );
  const badgeAt = badgeEarned
    ? existing.fase1BadgeEarnedAt || progress.fase1BadgeEarnedAt || new Date().toISOString()
    : undefined;

  const next: StoredProgress = {
    user_id: safeId,
    lastLevel:
      Number.isInteger(progress.lastLevel) && progress.lastLevel >= 1 && progress.lastLevel <= 20
        ? progress.lastLevel
        : 1,
    lastMission:
      Number.isInteger(progress.lastMission) &&
      Number(progress.lastMission) >= 1 &&
      Number(progress.lastMission) <= 3
        ? Number(progress.lastMission)
        : 1,
    completedLevels,
    completedMissionsByLevel: sanitizeMissionsMap(progress.completedMissionsByLevel),
    starsByLevel: sanitizeStarsMap(progress.starsByLevel),
    blocksByLevel: sanitizeBlocksMap(progress.blocksByLevel),
    fase1BadgeEarned: badgeEarned,
    fase1BadgeEarnedAt: badgeAt,
    updatedAt: new Date().toISOString(),
  };

  const dbUrl = env.DATABASE_URL?.trim();
  if (dbUrl) {
    const sql = await ensureNeonSchema(dbUrl);
    await sql.query(
      `INSERT INTO qiza_coding_progress (
         user_id, last_level, last_mission, completed_levels, completed_missions_by_level,
         stars_by_level, blocks_by_level, fase1_badge_earned, fase1_badge_earned_at, updated_at
       )
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10)
       ON CONFLICT (user_id) DO UPDATE SET
         last_level = EXCLUDED.last_level,
         last_mission = EXCLUDED.last_mission,
         completed_levels = EXCLUDED.completed_levels,
         completed_missions_by_level = EXCLUDED.completed_missions_by_level,
         stars_by_level = EXCLUDED.stars_by_level,
         blocks_by_level = EXCLUDED.blocks_by_level,
         fase1_badge_earned = EXCLUDED.fase1_badge_earned,
         fase1_badge_earned_at = EXCLUDED.fase1_badge_earned_at,
         updated_at = EXCLUDED.updated_at`,
      [
        next.user_id,
        next.lastLevel,
        next.lastMission ?? 1,
        JSON.stringify(next.completedLevels),
        JSON.stringify(next.completedMissionsByLevel ?? {}),
        JSON.stringify(next.starsByLevel),
        JSON.stringify(next.blocksByLevel),
        next.fase1BadgeEarned ?? false,
        next.fase1BadgeEarnedAt ?? null,
        next.updatedAt,
      ]
    );
    return next;
  }

  memoryProgressStore.set(safeId, next);
  return next;
}

async function getStudioLibraryForUser(
  env: CloudflareEnv,
  userId: string
): Promise<{ unlockedTemplates: string[]; savedGames: StoredGameRecord[] }> {
  const safeId = sanitizeUserId(userId);
  const dbUrl = env.DATABASE_URL?.trim();
  if (dbUrl) {
    const sql = await ensureNeonSchema(dbUrl);
    const [tplRows, gameRows] = await Promise.all([
      sql.query(
        `SELECT template_id FROM qiza_coding_unlocked_templates WHERE user_id = $1 ORDER BY unlocked_at DESC`,
        [safeId]
      ),
      sql.query(
        `SELECT id, user_id, title, template_id, backdrop, sprite_count, project_json, updated_at
         FROM qiza_coding_games
         WHERE user_id = $1
         ORDER BY updated_at DESC`,
        [safeId]
      ),
    ]);
    return {
      unlockedTemplates: tplRows.map((r) => String(r.template_id)),
      savedGames: gameRows.map((r) => ({
        id: String(r.id),
        user_id: String(r.user_id),
        title: String(r.title),
        templateId: String(r.template_id),
        backdrop: String(r.backdrop),
        spriteCount: Number(r.sprite_count ?? 1),
        updatedAt: String(r.updated_at),
        project: (r.project_json && typeof r.project_json === 'object'
          ? r.project_json
          : {}) as Record<string, unknown>,
      })),
    };
  }

  return {
    unlockedTemplates: memoryUnlockedTemplatesStore.get(safeId) ?? [],
    savedGames: memoryGamesStore.get(safeId) ?? [],
  };
}

async function recordUnlockedTemplateForUser(
  env: CloudflareEnv,
  userId: string,
  templateId: string
): Promise<string[]> {
  const safeId = sanitizeUserId(userId);
  const now = new Date().toISOString();
  const dbUrl = env.DATABASE_URL?.trim();
  if (dbUrl) {
    const sql = await ensureNeonSchema(dbUrl);
    await sql.query(
      `INSERT INTO qiza_coding_unlocked_templates (user_id, template_id, unlocked_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, template_id) DO NOTHING`,
      [safeId, templateId, now]
    );
    const lib = await getStudioLibraryForUser(env, safeId);
    return lib.unlockedTemplates;
  }

  const cur = memoryUnlockedTemplatesStore.get(safeId) ?? [];
  if (!cur.includes(templateId)) {
    const next = [...cur, templateId];
    memoryUnlockedTemplatesStore.set(safeId, next);
    return next;
  }
  return cur;
}

async function saveStudioGameForUser(
  env: CloudflareEnv,
  userId: string,
  project: Record<string, unknown>,
  resolvedGameId?: string
): Promise<StoredGameRecord> {
  const safeId = sanitizeUserId(userId);
  const now = new Date().toISOString();
  const existingId =
    typeof project.id === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(project.id) ? project.id : null;
  const gameId = resolvedGameId || existingId || `gm_${randomHex(6)}`;
  const title = String(project.title ?? 'Game Kreasiku').trim().slice(0, 60) || 'Game Kreasiku';
  const templateId = String(project.templateId ?? 'blank_canvas').slice(0, 40);
  const backdrop = String(project.backdrop ?? 'meadow').slice(0, 30);
  const sprites = Array.isArray(project.sprites) ? project.sprites : [];
  const cleanProject = {
    ...project,
    id: gameId,
    title,
    updatedAt: now,
  };

  const record: StoredGameRecord = {
    id: gameId,
    user_id: safeId,
    title,
    templateId,
    backdrop,
    spriteCount: sprites.length || 1,
    updatedAt: now,
    project: cleanProject,
  };

  const dbUrl = env.DATABASE_URL?.trim();
  if (dbUrl) {
    const sql = await ensureNeonSchema(dbUrl);
    await sql.query(
      `INSERT INTO qiza_coding_games (
         id, user_id, title, template_id, backdrop, sprite_count, project_json, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         template_id = EXCLUDED.template_id,
         backdrop = EXCLUDED.backdrop,
         sprite_count = EXCLUDED.sprite_count,
         project_json = EXCLUDED.project_json,
         updated_at = EXCLUDED.updated_at
       WHERE qiza_coding_games.user_id = EXCLUDED.user_id`,
      [
        record.id,
        record.user_id,
        record.title,
        record.templateId,
        record.backdrop,
        record.spriteCount,
        JSON.stringify(record.project),
        record.updatedAt,
      ]
    );
    return record;
  }

  const prev = memoryGamesStore.get(safeId) ?? [];
  memoryGamesStore.set(safeId, [record, ...prev.filter((g) => g.id !== record.id)]);
  return record;
}

type SsoErrorCode =
  | 'LOCKED_NEEDS_UPGRADE'
  | 'SSO_TOKEN_EXPIRED'
  | 'SSO_INVALID'
  | 'PORTAL_UNREACHABLE';

interface PortalValidationOutcome {
  ok: boolean;
  allowed: boolean;
  code?: SsoErrorCode;
  student?: StudentProfile;
  message?: string;
  requiredPlan?: 'PRO_AKTIF';
  statusCode: number;
}

async function callPortalValidate(
  portalUrl: string,
  ssoToken: string,
  levelNumber: number
): Promise<PortalValidationOutcome> {
  try {
    const response = await fetch(`${portalUrl}/api/sso/validate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'QizaCodingBlok/1.0 (+https://coding.qiza.my.id)',
        Authorization: `Bearer ${ssoToken}`,
      },
      body: JSON.stringify({
        ssoToken,
        requestedAppSlug: APP_SLUG,
        requestedLevel: levelNumber,
      }),
      signal: AbortSignal.timeout(8000),
    });

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json') && response.status >= 500) {
      return {
        ok: false,
        allowed: false,
        code: 'PORTAL_UNREACHABLE',
        statusCode: 502,
        message: `Server Portal QIZA (${portalUrl}) merespons HTTP ${response.status} non-JSON.`,
      };
    }

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const rawCode = String(data.code ?? data.reason ?? data.error ?? '').toUpperCase();
    const portalReason =
      (typeof data.reason === 'string' && data.reason.trim()) ||
      (typeof data.error === 'string' && data.error.trim()) ||
      (typeof data.message === 'string' && data.message.trim()) ||
      '';

    if (!response.ok) {
      if (response.status >= 500) {
        return {
          ok: false,
          allowed: false,
          code: 'PORTAL_UNREACHABLE',
          statusCode: 502,
          message: portalReason || `Portal QIZA mengembalikan galat server (${response.status}).`,
        };
      }
      const isLocked =
        response.status === 403 || rawCode.includes('LOCKED') || rawCode.includes('UPGRADE');
      const isExpired = response.status === 401 || rawCode.includes('EXPIRED');
      return {
        ok: false,
        allowed: false,
        code: isLocked ? 'LOCKED_NEEDS_UPGRADE' : isExpired ? 'SSO_TOKEN_EXPIRED' : 'SSO_INVALID',
        statusCode: response.status,
        message:
          portalReason ||
          (isLocked
            ? 'Level ini terkunci (LOCKED_NEEDS_UPGRADE). Tingkatkan ke paket PRO_AKTIF di Portal QIZA.'
            : 'Tiket SSO tidak valid atau sudah kedaluwarsa. Silakan masuk ulang dari Portal QIZA.'),
        requiredPlan: isLocked ? 'PRO_AKTIF' : undefined,
      };
    }

    if (data.valid === false || data.allowed === false) {
      const isExpired = rawCode.includes('EXPIRED');
      return {
        ok: false,
        allowed: false,
        code: isExpired ? 'SSO_TOKEN_EXPIRED' : 'LOCKED_NEEDS_UPGRADE',
        statusCode: isExpired ? 401 : 403,
        message:
          portalReason ||
          (isExpired
            ? 'Tiket SSO Anda sudah kedaluwarsa. Silakan kembali ke Portal QIZA.'
            : 'Level ini terkunci (LOCKED_NEEDS_UPGRADE) dan memerlukan paket PRO_AKTIF di Portal QIZA.'),
        requiredPlan: isExpired ? undefined : 'PRO_AKTIF',
      };
    }

    const target =
      data.target && typeof data.target === 'object'
        ? (data.target as Record<string, unknown>)
        : undefined;

    if (data.iss && data.iss !== SSO_ISS) {
      return {
        ok: false,
        allowed: false,
        code: 'SSO_INVALID',
        statusCode: 401,
        message: 'Issuer SSO tidak sesuai.',
      };
    }
    if (data.aud && data.aud !== SSO_AUD) {
      return {
        ok: false,
        allowed: false,
        code: 'SSO_INVALID',
        statusCode: 401,
        message: 'Audience SSO tidak sesuai.',
      };
    }
    const resolvedAppSlug = target?.app_slug ?? data.app_slug;
    if (resolvedAppSlug && resolvedAppSlug !== APP_SLUG) {
      return {
        ok: false,
        allowed: false,
        code: 'SSO_INVALID',
        statusCode: 401,
        message: 'App slug SSO tidak sesuai.',
      };
    }
    if (target?.subdomain) {
      const normalizedSubdomain = String(target.subdomain)
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, '');
      if (normalizedSubdomain !== SSO_AUD && normalizedSubdomain !== 'coding') {
        return {
          ok: false,
          allowed: false,
          code: 'SSO_INVALID',
          statusCode: 401,
          message: 'Subdomain target SSO tidak sesuai.',
        };
      }
    }

    const rawStudent =
      (data.student as Record<string, unknown> | undefined) ||
      (data.user as Record<string, unknown> | undefined) ||
      ((data.data as Record<string, unknown> | undefined)?.student as
        | Record<string, unknown>
        | undefined);

    if (!rawStudent || (!rawStudent.user_id && !rawStudent.id)) {
      return {
        ok: false,
        allowed: false,
        statusCode: 502,
        message: 'Respon Portal QIZA tidak menyertakan profil siswa.',
      };
    }

    return {
      ok: true,
      allowed: true,
      statusCode: 200,
      student: normalizeStudent(rawStudent),
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Gagal menghubungi Portal QIZA';
    return {
      ok: false,
      allowed: false,
      statusCode: 502,
      code: 'PORTAL_UNREACHABLE',
      message: `Tidak dapat menghubungi server validasi Portal QIZA (qiza.my.id): ${errMsg}`,
    };
  }
}

async function syncProgressToPortal(
  portalUrl: string,
  ssoToken: string,
  completedLevels: number[]
): Promise<void> {
  try {
    await fetch(`${portalUrl}/api/sso/progress`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${ssoToken}`,
      },
      body: JSON.stringify({
        token: ssoToken,
        app_slug: APP_SLUG,
        completedLevels,
      }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    console.warn(
      'Non-blocking portal progress sync failed:',
      err instanceof Error ? err.message : err
    );
  }
}

async function deductCreditsWithPortal(
  env: CloudflareEnv,
  session: SessionPayload,
  amount: number,
  reason: string,
  referenceId: string
): Promise<{
  ok: boolean;
  statusCode: number;
  remainingCredits?: number;
  code?: string;
  message?: string;
}> {
  if (session.student.credits < amount) {
    return {
      ok: false,
      statusCode: 402,
      code: 'INSUFFICIENT_CREDITS',
      message: `Saldo kredit tidak mencukupi (tersedia ${session.student.credits}, dibutuhkan ${amount} kredit).`,
    };
  }

  if (session.isDemo || !session.ssoToken) {
    if (env.ALLOW_DEMO_LOGIN !== 'true') {
      return {
        ok: false,
        statusCode: 401,
        code: 'SSO_REQUIRED',
        message: 'Diperlukan sesi SSO Portal QIZA yang valid untuk menggunakan kredit.',
      };
    }
    return {
      ok: true,
      statusCode: 200,
      remainingCredits: Math.max(0, session.student.credits - amount),
    };
  }

  const portalUrl = getPortalUrl(env);
  try {
    const response = await fetch(`${portalUrl}/api/credits/deduct`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${session.ssoToken}`,
      },
      body: JSON.stringify({
        ssoToken: session.ssoToken,
        user_id: session.student.user_id,
        app_slug: APP_SLUG,
        amount,
        reason,
        reference_id: referenceId,
      }),
      signal: AbortSignal.timeout(8000),
    });

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || data.ok === false || data.allowed === false) {
      const code = String(
        data.code || (response.status === 402 ? 'INSUFFICIENT_CREDITS' : 'CREDIT_DEDUCT_FAILED')
      );
      const defaultMsg =
        response.status === 404
          ? 'Endpoint potong kredit (/api/credits/deduct) di Portal QIZA belum aktif.'
          : response.status === 402
            ? 'Saldo kredit Anda di Portal QIZA tidak mencukupi.'
            : 'Gagal memotong kredit di Portal QIZA.';
      return {
        ok: false,
        statusCode: response.status >= 400 ? response.status : 400,
        code,
        message: (typeof data.message === 'string' && data.message) || defaultMsg,
      };
    }

    const rawRemaining =
      data.remainingCredits ??
      data.credits ??
      (data.student as Record<string, unknown> | undefined)?.credits;
    const remainingCredits =
      typeof rawRemaining === 'number' && Number.isFinite(rawRemaining)
        ? Math.max(0, Math.floor(rawRemaining))
        : Math.max(0, session.student.credits - amount);

    return {
      ok: true,
      statusCode: 200,
      remainingCredits,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Koneksi ke Portal QIZA gagal';
    return {
      ok: false,
      statusCode: 502,
      code: 'PORTAL_UNREACHABLE',
      message: `Tidak dapat menghubungi Portal QIZA untuk memotong kredit: ${errMsg}`,
    };
  }
}

function setSessionCookieOnResponse(c: Context, signedToken: string): void {
  setCookie(c, SESSION_COOKIE_NAME, signedToken, {
    httpOnly: true,
    secure: true,
    sameSite: 'None',
    partitioned: true,
    maxAge: SESSION_TTL_SEC,
    path: '/',
  });
}

async function extractSessionFromContext(
  c: Context<{ Bindings: CloudflareEnv; Variables: { qizaSession?: SessionPayload } }>
): Promise<SessionPayload | null> {
  const secret = getSessionSecret(c.env);
  const authHeader = c.req.header('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const verified = await verifySession(authHeader.slice(7).trim(), secret);
    if (verified) return verified;
  }
  const cookieToken = getCookie(c, SESSION_COOKIE_NAME);
  return verifySession(cookieToken, secret);
}

async function verifyMutationOrigin(
  c: Context<{ Bindings: CloudflareEnv }>,
  next: Next
): Promise<Response | void> {
  const customHeader = c.req.header('x-requested-with');
  if (customHeader === 'QizaCodingClient') {
    await next();
    return;
  }

  const hostCandidates = new Set<string>([SSO_AUD]);
  const forwardedHost = c.req.header('x-forwarded-host');
  if (forwardedHost) {
    for (const part of forwardedHost.split(',')) {
      const trimmed = part.trim().toLowerCase();
      if (trimmed) hostCandidates.add(trimmed);
    }
  }
  const hostHeader = c.req.header('host');
  if (hostHeader) {
    hostCandidates.add(hostHeader.trim().toLowerCase());
  }

  const origin = c.req.header('origin');
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (hostCandidates.has(originHost)) {
        await next();
        return;
      }
    } catch {
      // fall through
    }
  }

  return c.json(
    {
      ok: false,
      message: 'Permintaan tidak diizinkan (verifikasi origin gagal).',
    },
    403
  );
}

export function createApiApp() {
  const app = new Hono<{
    Bindings: CloudflareEnv;
    Variables: { qizaSession?: SessionPayload };
  }>();

  const requireAuth = async (
    c: Context<{ Bindings: CloudflareEnv; Variables: { qizaSession?: SessionPayload } }>,
    next: Next
  ): Promise<Response | void> => {
    const session = await extractSessionFromContext(c);
    if (!session) {
      return c.json(
        {
          ok: false,
          code: 'SSO_EXPIRED',
          message:
            'Sesi belajar QIZA tidak ditemukan atau sudah berakhir. Silakan masuk ulang dari Portal Utama.',
        },
        401
      );
    }
    c.set('qizaSession', session);
    await next();
  };

  app.get('/api/health', async (c) => {
    const dbUrl = c.env.DATABASE_URL?.trim();
    if (dbUrl) {
      try {
        const sql = await ensureNeonSchema(dbUrl);
        await sql.query('SELECT 1');
        return c.json({
          status: 'ok',
          runtime: 'cloudflare',
          service: 'coding-blok-visual',
          storage: 'postgresql',
          domain: SSO_AUD,
        });
      } catch (err) {
        return c.json(
          {
            status: 'error',
            runtime: 'cloudflare',
            service: 'coding-blok-visual',
            storage: 'postgresql',
            domain: SSO_AUD,
            message: err instanceof Error ? err.message : 'Database connection check failed',
          },
          503
        );
      }
    }

    return c.json({
      status: 'ok',
      runtime: 'cloudflare',
      service: 'coding-blok-visual',
      storage: 'memory',
      domain: SSO_AUD,
    });
  });

  app.post('/api/sso/validate', verifyMutationOrigin, async (c) => {
    const portalUrl = getPortalUrl(c.env);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const rawLevel = Number(body.level ?? 1);
    const levelNumber =
      Number.isInteger(rawLevel) && rawLevel >= 1 && rawLevel <= 10 ? rawLevel : 1;

    if (!token || token.length < 8 || token.length > 4096) {
      return c.json(
        {
          ok: false,
          code: 'SSO_INVALID',
          message: 'Parameter token SSO wajib disertakan dan valid.',
          portalUrl,
        },
        400
      );
    }

    const outcome = await callPortalValidate(portalUrl, token, levelNumber);
    if (!outcome.ok || !outcome.allowed || !outcome.student) {
      const status =
        outcome.statusCode === 401 || outcome.statusCode === 403 || outcome.statusCode === 502
          ? outcome.statusCode
          : 401;
      return c.json(
        {
          ok: false,
          allowed: false,
          code: outcome.code ?? 'SSO_INVALID',
          message: outcome.message ?? 'Validasi SSO gagal.',
          requiredPlan: outcome.requiredPlan,
          portalUrl,
        },
        status
      );
    }

    const now = Date.now();
    const sessionPayload: SessionPayload = {
      student: outcome.student,
      ssoToken: token,
      isDemo: false,
      levelFromSso: levelNumber,
      issuedAt: now,
      exp: now + SESSION_TTL_MS,
    };

    const signedToken = await signSession(sessionPayload, getSessionSecret(c.env));
    setSessionCookieOnResponse(c, signedToken);
    const progress = await getStudentProgress(c.env, outcome.student.user_id);

    return c.json({
      ok: true,
      allowed: true,
      isDemo: false,
      student: outcome.student,
      level: levelNumber,
      sessionToken: signedToken,
      portalUrl,
      progress,
    });
  });

  app.post('/api/sso/demo-login', verifyMutationOrigin, async (c) => {
    const portalUrl = getPortalUrl(c.env);
    if (c.env.ALLOW_DEMO_LOGIN !== 'true') {
      return c.json(
        {
          ok: false,
          code: 'DEMO_LOGIN_DISABLED',
          portalUrl,
          message:
            'Mode latihan demo dinonaktifkan. Silakan masuk melalui Portal Utama QIZA (qiza.my.id).',
        },
        403
      );
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const preset = typeof body.preset === 'string' ? body.preset : 'sd_pro';
    const presets: Record<string, StudentProfile> = {
      sd_pro: {
        user_id: 'QZ-SD-2026-105',
        name: 'Alya Putri',
        jenjang: 'SD',
        kelas: '5',
        email_verified: true,
        plan: 'PRO_AKTIF',
        credits: 25,
      },
      smp_pro: {
        user_id: 'QZ-SMP-2026-208',
        name: 'Raka Pratama',
        jenjang: 'SMP',
        kelas: '8',
        email_verified: true,
        plan: 'PRO_AKTIF',
        credits: 40,
      },
      sd_trial: {
        user_id: 'QZ-SD-2026-312',
        name: 'Bima Santoso',
        jenjang: 'SD',
        kelas: '4',
        email_verified: true,
        plan: 'FREE_TRIAL',
        credits: 3,
      },
    };

    const student = presets[preset] ?? presets.sd_pro;
    const now = Date.now();
    const sessionPayload: SessionPayload = {
      student,
      isDemo: true,
      levelFromSso: 1,
      issuedAt: now,
      exp: now + SESSION_TTL_MS,
    };

    const signedToken = await signSession(sessionPayload, getSessionSecret(c.env));
    setSessionCookieOnResponse(c, signedToken);
    const progress = await getStudentProgress(c.env, student.user_id);

    return c.json({
      ok: true,
      allowed: true,
      isDemo: true,
      student,
      level: progress.lastLevel || 1,
      sessionToken: signedToken,
      portalUrl,
      progress,
    });
  });

  app.get('/api/session', async (c) => {
    const portalUrl = getPortalUrl(c.env);
    const session = await extractSessionFromContext(c);
    if (!session) {
      return c.json({
        ok: true,
        authenticated: false,
        portalUrl,
      });
    }

    const progress = await getStudentProgress(c.env, session.student.user_id);
    const refreshedToken = await signSession(session, getSessionSecret(c.env));
    return c.json({
      ok: true,
      authenticated: true,
      isDemo: session.isDemo,
      student: session.student,
      levelFromSso: session.levelFromSso ?? progress.lastLevel ?? 1,
      sessionToken: refreshedToken,
      portalUrl,
      progress,
    });
  });

  app.post('/api/levels/validate', verifyMutationOrigin, requireAuth, async (c) => {
    const session = c.get('qizaSession')!;
    const portalUrl = getPortalUrl(c.env);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const levelNumber = Number(body.level);

    if (!Number.isInteger(levelNumber) || levelNumber < 1 || levelNumber > 10) {
      return c.json(
        {
          ok: false,
          allowed: false,
          message: 'Nomor level harus antara 1 sampai 10.',
        },
        400
      );
    }

    if (!session.isDemo && session.ssoToken) {
      const outcome = await callPortalValidate(portalUrl, session.ssoToken, levelNumber);
      if (!outcome.ok || !outcome.allowed) {
        const httpStatus =
          outcome.statusCode === 502 ? 502 : outcome.statusCode === 401 ? 401 : 403;
        return c.json(
          {
            ok: false,
            allowed: false,
            code:
              outcome.code ?? (httpStatus === 401 ? 'SSO_TOKEN_EXPIRED' : 'LOCKED_NEEDS_UPGRADE'),
            message: outcome.message ?? `Level ${levelNumber} belum dapat diakses.`,
            requiredPlan: outcome.requiredPlan,
            portalUrl,
          },
          httpStatus
        );
      }

      const updatedSession: SessionPayload = {
        ...session,
        student: outcome.student ?? session.student,
        levelFromSso: levelNumber,
      };
      const signedToken = await signSession(updatedSession, getSessionSecret(c.env));
      setSessionCookieOnResponse(c, signedToken);

      return c.json({
        ok: true,
        allowed: true,
        level: levelNumber,
        student: updatedSession.student,
        sessionToken: signedToken,
      });
    }

    if (session.student.plan === 'FREE_TRIAL' && levelNumber > 3) {
      return c.json(
        {
          ok: false,
          allowed: false,
          code: 'LOCKED_NEEDS_UPGRADE',
          level: levelNumber,
          requiredPlan: 'PRO_AKTIF',
          portalUrl,
          message: `Level ${levelNumber} terkunci (LOCKED_NEEDS_UPGRADE). Akun FREE_TRIAL hanya dapat mengakses Level 1–3. Tingkatkan ke PRO_AKTIF di Portal QIZA untuk membuka seluruh level.`,
        },
        403
      );
    }

    return c.json({
      ok: true,
      allowed: true,
      level: levelNumber,
      student: session.student,
    });
  });

  app.get('/api/progress', requireAuth, async (c) => {
    const session = c.get('qizaSession')!;
    const progress = await getStudentProgress(c.env, session.student.user_id);
    return c.json({ ok: true, progress });
  });

  app.post('/api/progress', verifyMutationOrigin, requireAuth, async (c) => {
    const session = c.get('qizaSession')!;
    const student = session.student;
    const portalUrl = getPortalUrl(c.env);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const existing = await getStudentProgress(c.env, student.user_id);

    const saved = await saveStudentProgress(c.env, {
      user_id: student.user_id,
      lastLevel: typeof body.lastLevel === 'number' ? body.lastLevel : existing.lastLevel,
      lastMission: typeof body.lastMission === 'number' ? body.lastMission : existing.lastMission,
      completedLevels: Array.isArray(body.completedLevels)
        ? (body.completedLevels as number[])
        : existing.completedLevels,
      completedMissionsByLevel:
        body.completedMissionsByLevel && typeof body.completedMissionsByLevel === 'object'
          ? (body.completedMissionsByLevel as Record<number, number[]>)
          : existing.completedMissionsByLevel,
      starsByLevel:
        body.starsByLevel && typeof body.starsByLevel === 'object'
          ? (body.starsByLevel as Record<number, number>)
          : existing.starsByLevel,
      blocksByLevel:
        body.blocksByLevel && typeof body.blocksByLevel === 'object'
          ? (body.blocksByLevel as Record<string, unknown[]>)
          : existing.blocksByLevel,
      fase1BadgeEarned:
        typeof body.fase1BadgeEarned === 'boolean'
          ? body.fase1BadgeEarned
          : existing.fase1BadgeEarned,
      fase1BadgeEarnedAt:
        typeof body.fase1BadgeEarnedAt === 'string'
          ? body.fase1BadgeEarnedAt
          : existing.fase1BadgeEarnedAt,
      updatedAt: new Date().toISOString(),
    });

    if (!session.isDemo && session.ssoToken && saved.completedLevels.length > 0) {
      const syncPromise = syncProgressToPortal(portalUrl, session.ssoToken, saved.completedLevels);
      try {
        c.executionCtx.waitUntil(syncPromise);
      } catch {
        void syncPromise;
      }
    }

    return c.json({ ok: true, progress: saved });
  });

  app.get('/api/studio/library', requireAuth, async (c) => {
    const session = c.get('qizaSession')!;
    if (session.student.plan !== 'PRO_AKTIF') {
      return c.json(
        {
          ok: false,
          code: 'PRO_REQUIRED',
          message: 'Studio Game hanya tersedia untuk akun QIZA PRO.',
        },
        403
      );
    }
    const lib = await getStudioLibraryForUser(c.env, session.student.user_id);
    return c.json({
      ok: true,
      unlockedTemplates: lib.unlockedTemplates,
      savedGames: lib.savedGames,
      credits: session.student.credits,
    });
  });

  app.post('/api/studio/unlock-template', verifyMutationOrigin, requireAuth, async (c) => {
    const session = c.get('qizaSession')!;
    if (session.student.plan !== 'PRO_AKTIF') {
      return c.json(
        {
          ok: false,
          code: 'PRO_REQUIRED',
          message: 'Studio Game khusus untuk akun QIZA PRO.',
        },
        403
      );
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const templateId = typeof body.templateId === 'string' ? body.templateId.trim() : '';
    if (!PREMIUM_TEMPLATE_IDS.has(templateId)) {
      return c.json({ ok: false, message: 'Template spesial tidak ditemukan.' }, 400);
    }

    const currentLib = await getStudioLibraryForUser(c.env, session.student.user_id);
    if (currentLib.unlockedTemplates.includes(templateId)) {
      return c.json({
        ok: true,
        alreadyUnlocked: true,
        remainingCredits: session.student.credits,
        unlockedTemplates: currentLib.unlockedTemplates,
      });
    }

    const deduction = await deductCreditsWithPortal(
      c.env,
      session,
      STUDIO_CREDIT_COST,
      'unlock_game_template',
      `tpl_${templateId}`
    );
    if (!deduction.ok) {
      const errStatus =
        deduction.statusCode === 401 ||
        deduction.statusCode === 402 ||
        deduction.statusCode === 403 ||
        deduction.statusCode === 404 ||
        deduction.statusCode === 502
          ? deduction.statusCode
          : 400;
      return c.json(
        {
          ok: false,
          code: deduction.code,
          message: deduction.message,
        },
        errStatus
      );
    }

    const unlockedTemplates = await recordUnlockedTemplateForUser(
      c.env,
      session.student.user_id,
      templateId
    );
    const updatedCredits =
      deduction.remainingCredits ?? Math.max(0, session.student.credits - STUDIO_CREDIT_COST);
    const updatedSession: SessionPayload = {
      ...session,
      student: { ...session.student, credits: updatedCredits },
    };
    const signedToken = await signSession(updatedSession, getSessionSecret(c.env));
    setSessionCookieOnResponse(c, signedToken);

    return c.json({
      ok: true,
      remainingCredits: updatedCredits,
      unlockedTemplates,
      sessionToken: signedToken,
    });
  });

  app.post('/api/studio/games/save', verifyMutationOrigin, requireAuth, async (c) => {
    const session = c.get('qizaSession')!;
    if (session.student.plan !== 'PRO_AKTIF') {
      return c.json(
        {
          ok: false,
          code: 'PRO_REQUIRED',
          message: 'Menyimpan game di Studio Game khusus untuk akun QIZA PRO.',
        },
        403
      );
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const project = body.project;
    if (!project || typeof project !== 'object' || Array.isArray(project)) {
      return c.json({ ok: false, message: 'Data proyek game tidak valid.' }, 400);
    }

    const projectObj = project as Record<string, unknown>;
    const existingGameId =
      typeof projectObj.id === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(projectObj.id)
        ? projectObj.id
        : null;
    const resolvedGameId = existingGameId || `gm_${randomHex(6)}`;
    const refId = `save_${resolvedGameId}_${Date.now()}_${randomHex(3)}`;

    const deduction = await deductCreditsWithPortal(
      c.env,
      session,
      STUDIO_CREDIT_COST,
      'save_game_project',
      refId
    );
    if (!deduction.ok) {
      const errStatus =
        deduction.statusCode === 401 ||
        deduction.statusCode === 402 ||
        deduction.statusCode === 403 ||
        deduction.statusCode === 404 ||
        deduction.statusCode === 502
          ? deduction.statusCode
          : 400;
      return c.json(
        {
          ok: false,
          code: deduction.code,
          message: deduction.message,
        },
        errStatus
      );
    }

    const savedGame = await saveStudioGameForUser(
      c.env,
      session.student.user_id,
      projectObj,
      resolvedGameId
    );
    const updatedCredits =
      deduction.remainingCredits ?? Math.max(0, session.student.credits - STUDIO_CREDIT_COST);
    const updatedSession: SessionPayload = {
      ...session,
      student: { ...session.student, credits: updatedCredits },
    };
    const signedToken = await signSession(updatedSession, getSessionSecret(c.env));
    setSessionCookieOnResponse(c, signedToken);

    return c.json({
      ok: true,
      remainingCredits: updatedCredits,
      savedGame,
      sessionToken: signedToken,
    });
  });

  app.post('/api/logout', verifyMutationOrigin, (c) => {
    deleteCookie(c, SESSION_COOKIE_NAME, {
      httpOnly: true,
      secure: true,
      sameSite: 'None',
      partitioned: true,
      path: '/',
    });
    return c.json({ ok: true });
  });

  return app;
}
