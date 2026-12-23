// ==========================================
// IT Ticket Hub - Google Apps Script Backend
// ==========================================
// Required Script Properties (Project Settings -> Script Properties):
//   SUPABASE_URL        - e.g. https://xxxx.supabase.co
//   SUPABASE_KEY        - Supabase service_role or anon key (keep private in Script Properties)
//   Folder_ID           - Google Drive folder ID for ticket attachments
//   ADMIN_EMAIL         - Email address for admin notifications
//   HOD_EMAIL           - Email address for reopened ticket escalations
// Optional Script Properties:
//   APP_URL             - Public frontend URL (defaults to GitHub Pages URL below)
//   DAILY_REPORT_EMAILS - Optional extra comma-separated emails for daily >7d pending digest
//   TELEGRAM_BOT_TOKEN  - Bot token from @BotFather (rotate if previously committed)
//   TELEGRAM_CHAT_ID    - Telegram group/chat ID for new ticket alerts
//   SESSION_SECRET      - Auto-generated on first login if not set

const DEFAULT_APP_URL = "https://anup930.github.io/IT-Ticket-Hub/";
const DEFAULT_DAILY_REPORT_EMAIL = "arvind@gretexgroup.com";
const OVERDUE_PENDING_DAYS = 7;
const SESSION_TTL_SECONDS = 24 * 60 * 60; // 24 hours
const RESET_CODE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const RESET_MAX_ATTEMPTS = 5;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB
const PASSWORD_HASH_ROUNDS = 1000;
const MIN_PASSWORD_LENGTH = 8;

const ALLOWED_STATUSES = ['New', 'In Progress', 'Pending', 'Resolved', 'Closed', 'Reopened'];
const ALLOWED_PRIORITIES = ['Low', 'Medium', 'High'];
const ALLOWED_ROLES = ['User', 'Admin'];
const ALLOWED_USER_STATUSES = ['Active', 'Inactive'];
const ALLOWED_UPLOAD_MIMES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain'
];
const ALLOWED_UPLOAD_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'txt'];

// ==========================================
// CONFIGURATION & HELPERS
// ==========================================
function getConfig() {
  const props = PropertiesService.getScriptProperties();
  const rawUrl = props.getProperty('SUPABASE_URL') || '';
  return {
    supabaseUrl: rawUrl.replace(/\/+$/, ''),
    supabaseKey: props.getProperty('SUPABASE_KEY') || '',
    driveFolderId: props.getProperty('Folder_ID') || '',
    adminEmail: props.getProperty('ADMIN_EMAIL') || '',
    hodEmail: props.getProperty('HOD_EMAIL') || '',
    dailyReportEmails: props.getProperty('DAILY_REPORT_EMAILS') || '',
    appUrl: props.getProperty('APP_URL') || DEFAULT_APP_URL,
    telegramBotToken: props.getProperty('TELEGRAM_BOT_TOKEN') || '',
    telegramChatId: props.getProperty('TELEGRAM_CHAT_ID') || ''
  };
}

function getSessionSecret() {
  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty('SESSION_SECRET');
  if (secret) return secret;

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    secret = props.getProperty('SESSION_SECRET');
    if (!secret) {
      secret = Utilities.getUuid() + Utilities.getUuid();
      props.setProperty('SESSION_SECRET', secret);
    }
    return secret;
  } finally {
    lock.releaseLock();
  }
}

function escapeHtml(text) {
  if (text === null || text === undefined) return '';
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
  return String(text).replace(/[&<>"']/g, function(m) { return map[m]; });
}

function sanitizeFilename(name) {
  const raw = String(name || 'attachment').replace(/[\r\n\t\0\/\\|\[\]]+/g, '_').trim();
  if (!raw) return 'attachment';
  return raw.length > 100 ? raw.slice(0, 100) : raw;
}

function getFileExtension(name) {
  const clean = String(name || '');
  const idx = clean.lastIndexOf('.');
  if (idx === -1 || idx === clean.length - 1) return '';
  return clean.slice(idx + 1).toLowerCase();
}

function formatLogTimestamp(date) {
  const tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  return Utilities.formatDate(date, tz, 'dd/MM/yyyy HH:mm');
}

function formatDisplayDate(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (isNaN(d.getTime())) return String(isoString);
  const tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  return Utilities.formatDate(d, tz, 'dd/MM/yyyy, HH:mm:ss');
}

function parseLogDateToIso(ddmmyyyyHHmm) {
  if (!ddmmyyyyHHmm) return '';
  const m = String(ddmmyyyyHHmm).match(/^(\d{2})\/(\d{2})\/(\d{4})[,\s]+(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return '';
  const tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  const isoLocal = `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}:${m[6] || '00'}`;
  const d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6] || 0));
  if (isNaN(d.getTime())) return '';
  // Format with script timezone offset to avoid UTC drift
  try {
    const offsetStr = Utilities.formatDate(d, tz, 'XXX'); // e.g. +05:30
    const parsed = new Date(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:${m[6] || '00'}${offsetStr}`);
    if (!isNaN(parsed.getTime())) return parsed.toISOString();
  } catch (e) {
    console.warn('Timezone parse fallback for ' + isoLocal + ': ' + e);
  }
  return d.toISOString();
}

function bytesToHex(bytes) {
  return bytes.map(function(b) {
    return ('0' + (b & 0xff).toString(16)).slice(-2);
  }).join('');
}

function base64UrlEncodeBytes(bytes) {
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

function base64UrlEncodeString(str) {
  return Utilities.base64EncodeWebSafe(Utilities.newBlob(str, 'application/json').getBytes()).replace(/=+$/, '');
}

function base64UrlDecodeToString(str) {
  let padded = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (padded.length % 4 !== 0) padded += '=';
  const bytes = Utilities.base64Decode(padded);
  return Utilities.newBlob(bytes).getDataAsString('UTF-8');
}

function timingSafeEqual(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  const maxLen = Math.max(s1.length, s2.length);
  let diff = s1.length ^ s2.length;
  for (let i = 0; i < maxLen; i++) {
    const c1 = i < s1.length ? s1.charCodeAt(i) : 0;
    const c2 = i < s2.length ? s2.charCodeAt(i) : 0;
    diff |= c1 ^ c2;
  }
  return diff === 0;
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function isSafeHttpUrl(url) {
  return /^https?:\/\//i.test(String(url || '').trim());
}

function createJSONResponse(dataObj) {
  return ContentService
    .createTextOutput(JSON.stringify(dataObj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ==========================================
// CRYPTO: PASSWORD HASHING & TOKENS
// ==========================================
function generateRandomToken(length) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let result = '';
  let pool = [];
  while (result.length < length) {
    if (pool.length === 0) {
      const seed = Utilities.getUuid() + ':' + Date.now() + ':' + result.length;
      pool = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, seed, Utilities.Charset.UTF_8);
    }
    const byte = pool.pop() & 0xff;
    result += alphabet.charAt(byte % alphabet.length);
  }
  return result;
}

function generateStrongPassword(length) {
  const len = Math.max(12, length || 12);
  const core = generateRandomToken(len - 2);
  return core + '@9';
}

function derivePasswordHash(password, salt, rounds) {
  const input = String(password);
  let current = Utilities.computeHmacSha256Signature(salt + ':' + input, salt, Utilities.Charset.UTF_8);
  let hex = bytesToHex(current);
  for (let i = 1; i < rounds; i++) {
    current = Utilities.computeHmacSha256Signature(hex, salt, Utilities.Charset.UTF_8);
    hex = bytesToHex(current);
  }
  return hex;
}

function hashPassword(password) {
  const salt = bytesToHex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid() + ':' + Date.now())).slice(0, 32);
  const hash = derivePasswordHash(password, salt, PASSWORD_HASH_ROUNDS);
  return `hs256$${PASSWORD_HASH_ROUNDS}$${salt}$${hash}`;
}

function verifyPassword(plainPassword, storedPassword) {
  if (!plainPassword || !storedPassword) return { ok: false, needsUpgrade: false };
  const stored = String(storedPassword);
  if (stored.startsWith('hs256$')) {
    const parts = stored.split('$');
    if (parts.length !== 4) return { ok: false, needsUpgrade: false };
    const rounds = parseInt(parts[1], 10);
    const salt = parts[2];
    const expectedHash = parts[3];
    if (!rounds || rounds < 1 || !salt || !expectedHash) return { ok: false, needsUpgrade: false };
    const computed = derivePasswordHash(plainPassword, salt, rounds);
    return { ok: timingSafeEqual(computed, expectedHash), needsUpgrade: false };
  }
  // Legacy plaintext compatibility: auto-upgrade to salted hash on successful login
  const match = timingSafeEqual(String(plainPassword), stored);
  return { ok: match, needsUpgrade: match };
}

function createSessionToken(user) {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    u: user.user_id,
    iat: nowSec,
    exp: nowSec + SESSION_TTL_SECONDS
  };
  const payloadB64 = base64UrlEncodeString(JSON.stringify(payload));
  const sigBytes = Utilities.computeHmacSha256Signature(payloadB64, getSessionSecret(), Utilities.Charset.UTF_8);
  const sigB64 = base64UrlEncodeBytes(sigBytes);
  return `${payloadB64}.${sigB64}`;
}

function verifySession(token) {
  if (!token || typeof token !== 'string') {
    return { ok: false, code: 'AUTH_REQUIRED', message: 'Authentication token missing. Please login.' };
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { ok: false, code: 'AUTH_REQUIRED', message: 'Invalid session token. Please login again.' };
  }

  const payloadB64 = parts[0];
  const sigB64 = parts[1];
  const expectedSigBytes = Utilities.computeHmacSha256Signature(payloadB64, getSessionSecret(), Utilities.Charset.UTF_8);
  const expectedSigB64 = base64UrlEncodeBytes(expectedSigBytes);

  if (!timingSafeEqual(sigB64, expectedSigB64)) {
    return { ok: false, code: 'AUTH_REQUIRED', message: 'Invalid session signature. Please login again.' };
  }

  let payload;
  try {
    payload = JSON.parse(base64UrlDecodeToString(payloadB64));
  } catch (e) {
    return { ok: false, code: 'AUTH_REQUIRED', message: 'Corrupted session token. Please login again.' };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload || !payload.u || !payload.exp || payload.exp <= nowSec) {
    return { ok: false, code: 'AUTH_REQUIRED', message: 'Session expired. Please login again.' };
  }

  // Re-verify live account status & authoritative role from Supabase
  const users = callSupabase(`users?user_id=eq.${encodeURIComponent(payload.u)}&select=user_id,role,email,status&limit=1`);
  if (!Array.isArray(users) || users.length === 0) {
    return { ok: false, code: 'AUTH_REQUIRED', message: 'Account no longer exists. Please login again.' };
  }
  const u = users[0];
  if (u.status !== 'Active') {
    return { ok: false, code: 'AUTH_REQUIRED', message: 'Account is Inactive. Contact Admin.' };
  }

  return {
    ok: true,
    userId: u.user_id,
    role: u.role === 'Admin' ? 'Admin' : 'User',
    email: u.email || ''
  };
}

// ==========================================
// RATE LIMITING (BEST-EFFORT VIA CACHE)
// ==========================================
function rateLimitKey(prefix, identifier) {
  const hash = bytesToHex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(identifier || '').trim().toLowerCase())).slice(0, 24);
  return `rl_${prefix}_${hash}`;
}

function isRateLimited(prefix, identifier, maxAttempts) {
  try {
    const count = parseInt(CacheService.getScriptCache().get(rateLimitKey(prefix, identifier)) || '0', 10);
    return count >= maxAttempts;
  } catch (e) {
    return false;
  }
}

function recordRateLimitHit(prefix, identifier, windowSeconds) {
  try {
    const cache = CacheService.getScriptCache();
    const key = rateLimitKey(prefix, identifier);
    const count = parseInt(cache.get(key) || '0', 10);
    cache.put(key, String(count + 1), windowSeconds);
  } catch (e) {
    console.warn('Rate limit cache write skipped: ' + e);
  }
}

function clearRateLimit(prefix, identifier) {
  try {
    CacheService.getScriptCache().remove(rateLimitKey(prefix, identifier));
  } catch (e) {
    // Ignore
  }
}

// ==========================================
// SUPABASE API HELPER
// ==========================================
function callSupabase(endpoint, method, payload) {
  const cfg = getConfig();
  if (!cfg.supabaseUrl || !cfg.supabaseKey) {
    throw new Error('Server configuration error: Supabase credentials missing in Script Properties.');
  }

  const httpMethod = method || 'GET';
  const url = `${cfg.supabaseUrl}/rest/v1/${endpoint}`;
  const headers = {
    'apikey': cfg.supabaseKey,
    'Authorization': `Bearer ${cfg.supabaseKey}`,
    'Content-Type': 'application/json'
  };
  if (httpMethod !== 'GET') {
    headers['Prefer'] = 'return=representation';
  }

  const options = {
    method: httpMethod,
    headers: headers,
    muteHttpExceptions: true
  };
  if (payload !== undefined && payload !== null && (httpMethod === 'POST' || httpMethod === 'PATCH')) {
    options.payload = JSON.stringify(payload);
  }

  const response = UrlFetchApp.fetch(url, options);
  const status = response.getResponseCode();
  const content = response.getContentText();

  let parsed = null;
  if (content) {
    try {
      parsed = JSON.parse(content);
    } catch (e) {
      parsed = content;
    }
  }

  if (status < 200 || status >= 300) {
    const errMsg = parsed && typeof parsed === 'object'
      ? (parsed.message || parsed.error || parsed.details || JSON.stringify(parsed))
      : String(parsed || ('HTTP ' + status));
    const err = new Error(`Supabase error (${status}): ${errMsg}`);
    err.status = status;
    err.pgCode = parsed && typeof parsed === 'object' ? parsed.code : '';
    throw err;
  }

  return parsed;
}

function escapeLikeVal(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_').replace(/\*/g, '\\*');
}

function findUserByLoginId(rawId) {
  const id = String(rawId || '').trim();
  if (!id) return null;

  const lower = id.toLowerCase();
  const isExactMatch = function(u) {
    if (!u) return false;
    const fields = [u.user_id, u.email, u.emp_id, u.phone];
    return fields.some(function(f) {
      return f !== null && f !== undefined && String(f).trim() !== '' && String(f).toLowerCase() === lower;
    });
  };

  const tryLookup = function(endpoint) {
    try {
      const rows = callSupabase(endpoint);
      if (Array.isArray(rows)) {
        for (let i = 0; i < rows.length; i++) {
          if (isExactMatch(rows[i])) return rows[i];
        }
      }
    } catch (e) {
      // Ignore type mismatch errors (e.g. querying a numeric column with non-numeric input)
    }
    return null;
  };

  const escaped = encodeURIComponent(escapeLikeVal(id));
  const exact = encodeURIComponent(id);
  const queries = [];

  if (id.includes('@')) {
    queries.push(`users?email=ilike.${escaped}&limit=5`);
    queries.push(`users?user_id=ilike.${escaped}&limit=5`);
  } else {
    queries.push(`users?user_id=ilike.${escaped}&limit=5`);
    queries.push(`users?email=ilike.${escaped}&limit=5`);
    queries.push(`users?emp_id=ilike.${escaped}&limit=5`);
    if (/^\d+$/.test(id)) {
      queries.push(`users?emp_id=eq.${exact}&limit=5`);
      queries.push(`users?phone=eq.${exact}&limit=5`);
    } else {
      queries.push(`users?phone=eq.${exact}&limit=5`);
    }
  }

  for (let i = 0; i < queries.length; i++) {
    const found = tryLookup(queries[i]);
    if (found) return found;
  }
  return null;
}

function findUserByEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean) return null;
  const rows = callSupabase(`users?email=ilike.${encodeURIComponent(escapeLikeVal(clean))}&select=user_id,email&limit=10`);
  if (!Array.isArray(rows)) return null;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].email && String(rows[i].email).toLowerCase() === clean) return rows[i];
  }
  return null;
}

// ==========================================
// GOOGLE DRIVE FILE UPLOAD
// ==========================================
function uploadFileToDrive(base64Data, fileName, mimeType) {
  try {
    const cfg = getConfig();
    if (!cfg.driveFolderId) {
      return { success: false, message: 'Drive folder is not configured in Script Properties (Folder_ID).' };
    }
    if (!base64Data || typeof base64Data !== 'string') {
      return { success: false, message: 'No file data provided.' };
    }

    const safeName = sanitizeFilename(fileName);
    const ext = getFileExtension(safeName);
    const cleanMime = String(mimeType || '').toLowerCase().trim();

    if (!ALLOWED_UPLOAD_EXTS.includes(ext)) {
      return { success: false, message: 'Unsupported file extension.' };
    }
    if (!ALLOWED_UPLOAD_MIMES.includes(cleanMime)) {
      return { success: false, message: 'Unsupported file type.' };
    }

    // Rough size pre-check before decoding (base64 is ~4/3 of raw bytes)
    if (base64Data.length > Math.ceil(MAX_UPLOAD_BYTES * 1.4)) {
      return { success: false, message: 'File too large! Maximum size is 2MB.' };
    }

    const decoded = Utilities.base64Decode(base64Data);
    if (decoded.length > MAX_UPLOAD_BYTES) {
      return { success: false, message: 'File too large! Maximum size is 2MB.' };
    }

    const folder = DriveApp.getFolderById(cfg.driveFolderId);
    const blob = Utilities.newBlob(decoded, cleanMime, safeName);
    const file = folder.createFile(blob);

    // View-only link sharing so authenticated UI tabs can display uploaded images/files
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

    const fileId = file.getId();
    const isImage = cleanMime.startsWith('image/');
    const url = isImage
      ? `https://drive.google.com/thumbnail?id=${fileId}&sz=w1000`
      : `https://drive.google.com/file/d/${fileId}/view`;

    return { success: true, url: url, fileId: fileId, fileName: safeName, isImage: isImage };
  } catch (e) {
    return { success: false, message: 'Drive upload failed: ' + e.toString() };
  }
}

// ==========================================
// API ROUTING & SECURITY MIDDLEWARE
// ==========================================
function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const action = params.action;

    if (!action) {
      return HtmlService.createHtmlOutput('IT Ticket Hub API is running.');
    }

    const session = verifySession(params.token);
    if (!session.ok) {
      return createJSONResponse({ success: false, code: session.code, message: session.message });
    }

    const result = routeReadAction(action, params, session);
    return createJSONResponse(result);
  } catch (err) {
    console.error('doGet error: ' + err);
    return createJSONResponse({ success: false, message: 'Server Error: ' + err.message });
  }
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return createJSONResponse({ success: false, message: 'Empty request body.' });
    }

    const data = JSON.parse(e.postData.contents);
    const action = data.action;
    if (!action) {
      return createJSONResponse({ success: false, message: 'Missing action.' });
    }

    // Public (unauthenticated) actions
    if (action === 'login') return createJSONResponse(validateUser(data.id, data.password));
    if (action === 'forgotPassword') return createJSONResponse(handleForgotPassword(data.userId));
    if (action === 'confirmPasswordReset') return createJSONResponse(handleConfirmPasswordReset(data));
    if (action === 'changePassword') return createJSONResponse(handleChangePassword(data));
    if (action === 'registerUser') return createJSONResponse(registerNewUser(data));

    // All other actions require a valid signed session & live Active user
    const session = verifySession(data.token);
    if (!session.ok) {
      return createJSONResponse({ success: false, code: session.code, message: session.message });
    }

    // Read actions supported over POST so tokens never sit in URL query strings
    const readActions = ['getTickets', 'getAdminData', 'getUsers', 'getNotifications', 'getAllUsers', 'getPendingUsers', 'getCategories'];
    if (readActions.includes(action)) {
      return createJSONResponse(routeReadAction(action, data, session));
    }

    // Write actions with strict RBAC
    let result;
    if (action === 'createTicket') result = createTicket(data, session);
    else if (action === 'addUpdate') result = addTicketUpdate(data, session);
    else if (action === 'submitReview') result = submitReview(data, session);
    else if (action === 'reopenTicket') result = reopenTicket(data, session);
    else if (action === 'uploadFile') result = uploadFileToDrive(data.base64, data.fileName, data.mimeType);
    else if (action === 'adminUpdate') {
      if (session.role !== 'Admin') return createJSONResponse({ success: false, message: 'Forbidden: Admin access required.' });
      result = updateTicketByAdmin(data, session);
    } else if (action === 'manageUser') {
      if (session.role !== 'Admin') return createJSONResponse({ success: false, message: 'Forbidden: Admin access required.' });
      result = manageUser(data, session);
    } else if (action === 'processUser') {
      if (session.role !== 'Admin') return createJSONResponse({ success: false, message: 'Forbidden: Admin access required.' });
      result = processApproval(data);
    } else if (action === 'manageCategory') {
      if (session.role !== 'Admin') return createJSONResponse({ success: false, message: 'Forbidden: Admin access required.' });
      result = manageCategory(data);
    } else if (action === 'runSlaCheckNow') {
      if (session.role !== 'Admin') return createJSONResponse({ success: false, message: 'Forbidden: Admin access required.' });
      result = checkTicketSlaAndEscalations();
    } else if (action === 'sendDailyReportNow') {
      if (session.role !== 'Admin') return createJSONResponse({ success: false, message: 'Forbidden: Admin access required.' });
      result = sendDailyOverduePendingReport();
    } else {
      result = { success: false, message: 'Unknown action.' };
    }

    return createJSONResponse(result);
  } catch (err) {
    console.error('doPost error: ' + err);
    return createJSONResponse({ success: false, message: 'Server Error: ' + err.message });
  }
}

function routeReadAction(action, params, session) {
  if (action === 'getTickets') {
    const targetUserId = (session.role === 'Admin' && params.userId) ? params.userId : session.userId;
    return getTickets(targetUserId);
  }
  if (action === 'getNotifications') {
    const targetUserId = (session.role === 'Admin' && params.userId) ? params.userId : session.userId;
    const targetRole = session.role === 'Admin' ? (params.role === 'User' ? 'User' : 'Admin') : 'User';
    return getNotifications(targetUserId, targetRole);
  }
  if (action === 'getAdminData') {
    if (session.role !== 'Admin') return { success: false, message: 'Forbidden: Admin access required.' };
    return getAdminData();
  }
  if (action === 'getUsers') {
    if (session.role !== 'Admin') return { success: false, message: 'Forbidden: Admin access required.' };
    return getUsersList();
  }
  if (action === 'getAllUsers') {
    if (session.role !== 'Admin') return { success: false, message: 'Forbidden: Admin access required.' };
    return getAllUsersData();
  }
  if (action === 'getPendingUsers') {
    if (session.role !== 'Admin') return { success: false, message: 'Forbidden: Admin access required.' };
    return getPendingUsers();
  }
  if (action === 'getCategories') {
    const includeInactive = session.role === 'Admin' && (params.includeInactive === true || params.includeInactive === 'true');
    return getCategoriesData(session.role === 'Admin', includeInactive);
  }
  return { success: false, message: 'Unknown read action.' };
}

// ==========================================
// EMAIL & TELEGRAM HELPERS
// ==========================================
function sendEmail(to, subject, htmlBody) {
  if (!to || !isValidEmail(to)) return;
  try {
    MailApp.sendEmail({
      to: String(to).trim(),
      subject: String(subject || '').replace(/[\r\n]+/g, ' '),
      htmlBody: htmlBody
    });
  } catch (e) {
    console.error('Email send failed to ' + to + ': ' + e);
  }
}

function getUserEmail(userId) {
  const users = callSupabase(`users?user_id=eq.${encodeURIComponent(userId)}&select=email&limit=1`);
  if (Array.isArray(users) && users.length > 0) return users[0].email || '';
  return '';
}

function formatDescForEmail(desc) {
  return escapeHtml(desc).replace(/\[(IMAGE|FILE):([^\|]+)\|([^\]]+)\]/g, function(match, type, rawUrl, rawName) {
    // rawUrl & rawName were already HTML-escaped above; unescape only for href check
    const plainUrl = String(rawUrl).replace(/&amp;/g, '&');
    if (!isSafeHttpUrl(plainUrl)) return rawName;
    const label = type === 'IMAGE' ? 'View Image' : 'Download File';
    return `<br><a href="${rawUrl}" target="_blank" rel="noopener noreferrer">${label}: ${rawName}</a>`;
  }).replace(/\n/g, '<br>');
}

function sendTelegramNotification(ticketId, user, subject, priority, desc) {
  const cfg = getConfig();
  if (!cfg.telegramBotToken || !cfg.telegramChatId) return;

  const snippet = String(desc || '').replace(/\[(IMAGE|FILE):[^\]]+\]/g, '[Attachment]').trim();
  const shortDesc = snippet.length > 300 ? snippet.slice(0, 300) + '...' : snippet;

  const message =
    `<b>New IT Ticket Raised</b>\n\n` +
    `<b>Ticket ID:</b> #${escapeHtml(ticketId)}\n` +
    `<b>User:</b> ${escapeHtml(user)}\n` +
    `<b>Subject:</b> ${escapeHtml(subject)}\n` +
    `<b>Priority:</b> ${escapeHtml(priority)}\n` +
    (shortDesc ? `<b>Details:</b> ${escapeHtml(shortDesc)}\n` : '') +
    `\n<a href="${escapeHtml(cfg.appUrl)}">Manage in Dashboard</a>`;

  const url = `https://api.telegram.org/bot${cfg.telegramBotToken}/sendMessage`;
  const options = {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({
      chat_id: cfg.telegramChatId,
      text: message,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    }),
    muteHttpExceptions: true
  };

  try {
    const res = UrlFetchApp.fetch(url, options);
    if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) {
      console.error('Telegram API error (' + res.getResponseCode() + '): ' + res.getContentText());
    }
  } catch (e) {
    console.error('Telegram Error: ' + e.toString());
  }
}

// ==========================================
// TICKET LOG PARSING HELPERS
// ==========================================
function parseResolvedAtFromLogs(logsStr) {
  if (!logsStr) return '';
  const lines = String(logsStr).split('\n');
  let resolvedAt = '';
  const pattern = /^\[(.*?)\] \[System\]: Status changed to (Resolved|Closed)\b/i;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].trim().match(pattern);
    if (m && m[1]) {
      const iso = parseLogDateToIso(m[1]);
      if (iso) resolvedAt = iso;
    }
  }
  return resolvedAt;
}

function getLastConversationSender(logsStr) {
  if (!logsStr) return '';
  const lines = String(logsStr).split('\n');
  const fullPattern = /^\[(.*?)\] \[(.*?)\]: /;
  const legacySystemPattern = /^\[System\]: /;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    if (legacySystemPattern.test(line)) continue;
    const m = line.match(fullPattern);
    if (m) {
      const sender = (m[2] || '').trim();
      if (sender.toLowerCase() === 'system') continue;
      return sender;
    }
    // Continuation line (e.g. legacy "Reason: ..."): keep scanning upward
  }
  return '';
}

function generateTicketId() {
  const digits = bytesToHex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid())).slice(0, 8).toUpperCase();
  return 'TKT-' + digits;
}

// ==========================================
// CORE BUSINESS LOGIC
// ==========================================
function createTicket(data, session) {
  const cfg = getConfig();
  const targetUserId = (session.role === 'Admin' && data.userId) ? String(data.userId).trim() : session.userId;
  const creator = session.userId;
  const category = String(data.category || '').trim();
  const subcategory = String(data.subcategory || '').trim();
  let subject = String(data.subject || '').trim();
  if (!subject && category) {
    subject = subcategory ? `${category} - ${subcategory}` : category;
  }
  const priority = ALLOWED_PRIORITIES.includes(data.priority) ? data.priority : 'Medium';
  const rawDesc = String(data.desc || '').trim();

  if (!targetUserId || !subject || !rawDesc) {
    return { success: false, message: 'User, category/issue, and description are required.' };
  }

  // Verify target user exists (important when Admin creates on behalf of another user)
  const targetUsers = callSupabase(`users?user_id=eq.${encodeURIComponent(targetUserId)}&select=user_id,email&limit=1`);
  if (!Array.isArray(targetUsers) || targetUsers.length === 0) {
    return { success: false, message: 'Selected user does not exist.' };
  }
  const userEmail = targetUsers[0].email || '';

  // Look up category SLA metadata (if category table is present)
  const catRow = category ? findCategoryByName(category) : null;

  let descFinal = rawDesc;
  if (data.fileBase64 && data.fileName && data.fileMime) {
    const uploadResult = uploadFileToDrive(data.fileBase64, data.fileName, data.fileMime);
    if (!uploadResult.success) {
      return { success: false, message: uploadResult.message };
    }
    const tag = uploadResult.isImage ? 'IMAGE' : 'FILE';
    descFinal += `\n[${tag}:${uploadResult.url}|${uploadResult.fileName}]`;
  }

  const date = new Date();
  const timeString = formatLogTimestamp(date);
  const logMsg = creator !== targetUserId
    ? `[${timeString}] [System]: Ticket Created by Admin (${creator})`
    : `[${timeString}] [System]: Ticket Created by ${targetUserId}`;

  const firstRespDueAt = catRow && catRow.first_response_tat_minutes
    ? addTatMinutes(date, catRow.first_response_tat_minutes).toISOString()
    : null;
  const resolutionDueAt = catRow && catRow.resolution_tat_minutes
    ? addTatMinutes(date, catRow.resolution_tat_minutes).toISOString()
    : null;

  let createdId = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = generateTicketId();
    const basePayload = {
      id: id,
      user_id: targetUserId,
      subject: subject,
      description: descFinal,
      status: 'New',
      created_at: date.toISOString(),
      updated_at: date.toISOString(),
      logs: logMsg,
      creator: creator,
      priority: priority
    };
    const fullPayload = Object.assign({}, basePayload);
    if (category) fullPayload.category = category;
    if (subcategory) fullPayload.subcategory = subcategory;
    if (firstRespDueAt) fullPayload.first_response_due_at = firstRespDueAt;
    if (resolutionDueAt) fullPayload.resolution_due_at = resolutionDueAt;

    try {
      try {
        callSupabase('tickets', 'POST', fullPayload);
      } catch (colErr) {
        // Backwards compatibility if optional SLA columns have not been added in Supabase yet
        if (isMissingColumnError(colErr)) {
          callSupabase('tickets', 'POST', basePayload);
        } else {
          throw colErr;
        }
      }
      createdId = id;
      break;
    } catch (err) {
      if (err.pgCode === '23505' && attempt < 4) continue;
      throw err;
    }
  }

  if (!createdId) {
    return { success: false, message: 'Failed to generate unique Ticket ID. Please try again.' };
  }

  sendTelegramNotification(createdId, targetUserId, subject, priority, descFinal);

  const tatInfoHtml = catRow
    ? `<tr><td><strong>First Response TAT:</strong></td><td>${escapeHtml(catRow.first_response_tat)}</td></tr>
       <tr><td><strong>Resolution TAT:</strong></td><td>${escapeHtml(catRow.resolution_tat)}</td></tr>`
    : '';
  const appLink = escapeHtml(cfg.appUrl);
  if (cfg.adminEmail) {
    const adminHtml = `
      <div style="font-family: Arial, sans-serif; color: #333;">
        <h2 style="color: #d9534f;">New Ticket Alert</h2>
        <p>A new ticket has been raised.</p>
        <table style="width: 100%; border-collapse: collapse;">
          <tr><td><strong>Ticket ID:</strong></td><td>${escapeHtml(createdId)}</td></tr>
          <tr><td><strong>User:</strong></td><td>${escapeHtml(targetUserId)}</td></tr>
          ${category ? `<tr><td><strong>Category:</strong></td><td>${escapeHtml(category)}</td></tr>` : ''}
          ${subcategory ? `<tr><td><strong>Issue:</strong></td><td>${escapeHtml(subcategory)}</td></tr>` : ''}
          <tr><td><strong>Subject:</strong></td><td>${escapeHtml(subject)}</td></tr>
          <tr><td><strong>Priority:</strong></td><td>${escapeHtml(priority)}</td></tr>
          ${tatInfoHtml}
        </table>
        <br>
        <p><strong>Description:</strong><br>${formatDescForEmail(descFinal)}</p>
        <br>
        <a href="${appLink}" style="background: #333; color: #fff; padding: 10px 20px; text-decoration: none; border-radius: 5px;">Manage in Dashboard</a>
      </div>
    `;
    sendEmail(cfg.adminEmail, `[New Ticket] ${createdId} - ${subject}`, adminHtml);
  }

  if (userEmail) {
    const userHtml = `
      <div style="font-family: Arial, sans-serif; color: #333;">
        <h2 style="color: #0275d8;">Ticket Created Successfully</h2>
        <p>Dear ${escapeHtml(targetUserId)},</p>
        <p>Your ticket <strong>#${escapeHtml(createdId)}</strong> has been created. Our team will look into it shortly.</p>
        <p><strong>Subject:</strong> ${escapeHtml(subject)}</p>
        ${catRow ? `<p><strong>Expected First Response:</strong> ${escapeHtml(catRow.first_response_tat)}<br><strong>Expected Resolution:</strong> ${escapeHtml(catRow.resolution_tat)}</p>` : ''}
        <br>
        <a href="${appLink}" style="background: #0275d8; color: #fff; padding: 10px 20px; text-decoration: none; border-radius: 5px;">View Ticket Status</a>
      </div>
    `;
    sendEmail(userEmail, `Ticket #${createdId} Created`, userHtml);
  }

  return { success: true, ticketId: createdId };
}

function updateTicketByAdmin(data, session) {
  const cfg = getConfig();
  const ticketId = String(data.ticketId || '').trim();
  if (!ticketId) return { success: false, message: 'Ticket ID required.' };

  const tickets = callSupabase(`tickets?id=eq.${encodeURIComponent(ticketId)}&limit=1`);
  if (!Array.isArray(tickets) || tickets.length === 0) return { success: false, message: 'Ticket not found.' };

  const ticket = tickets[0];
  const requestedStatus = data.status ? String(data.status).trim() : '';
  if (requestedStatus && !ALLOWED_STATUSES.includes(requestedStatus)) {
    return { success: false, message: 'Invalid status value.' };
  }

  const timestamp = new Date();
  const timeString = formatLogTimestamp(timestamp);

  let finalMessage = String(data.message || '').trim();
  if (data.fileBase64 && data.fileName && data.fileMime) {
    const uploadResult = uploadFileToDrive(data.fileBase64, data.fileName, data.fileMime);
    if (!uploadResult.success) return { success: false, message: 'File upload failed: ' + uploadResult.message };
    const tag = uploadResult.isImage ? 'IMAGE' : 'FILE';
    finalMessage = `[${tag}:${uploadResult.url}|${uploadResult.fileName}]${finalMessage ? ' ' + finalMessage : ''}`;
  }

  const statusChanged = requestedStatus && requestedStatus !== ticket.status;
  if (!finalMessage && !statusChanged) {
    return { success: false, message: 'No changes to save.' };
  }

  const appended = [];
  const logEntry = finalMessage ? `[${timeString}] [Admin]: ${finalMessage}` : '';
  const systemEntry = statusChanged ? `[${timeString}] [System]: Status changed to ${requestedStatus}` : '';
  if (logEntry) appended.push(logEntry);
  if (systemEntry) appended.push(systemEntry);

  const currentLog = ticket.logs ? String(ticket.logs) : '';
  const newLog = currentLog ? (currentLog + '\n' + appended.join('\n')) : appended.join('\n');

  const basePayload = {
    logs: newLog,
    updated_at: timestamp.toISOString()
  };
  if (statusChanged) basePayload.status = requestedStatus;

  const fullPayload = Object.assign({}, basePayload);
  // Stamp first_responded_at once when IT first replies or moves ticket out of 'New'
  if (!ticket.first_responded_at && (finalMessage || (statusChanged && requestedStatus !== 'New'))) {
    fullPayload.first_responded_at = timestamp.toISOString();
  }
  if (statusChanged && (requestedStatus === 'Resolved' || requestedStatus === 'Closed')) {
    fullPayload.resolved_at = timestamp.toISOString();
  }

  try {
    callSupabase(`tickets?id=eq.${encodeURIComponent(ticketId)}`, 'PATCH', fullPayload);
  } catch (colErr) {
    if (isMissingColumnError(colErr)) {
      callSupabase(`tickets?id=eq.${encodeURIComponent(ticketId)}`, 'PATCH', basePayload);
    } else {
      throw colErr;
    }
  }

  const userEmail = getUserEmail(ticket.user_id);
  const appLink = escapeHtml(cfg.appUrl);
  if (userEmail && statusChanged && (requestedStatus === 'Resolved' || requestedStatus === 'Closed')) {
    const emailSubject = `Update: Your Ticket #${ticketId} is now ${requestedStatus}`;
    const remarksHtml = finalMessage ? formatDescForEmail(finalMessage) : 'The issue has been successfully resolved.';
    const htmlBody = `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; color: #334155; line-height: 1.6; max-width: 600px; margin: auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
        <div style="background-color: #4f46e5; padding: 20px; text-align: center;">
          <h2 style="color: #ffffff; margin: 0;">IT Support Update</h2>
        </div>
        <div style="padding: 30px;">
          <p>Dear ${escapeHtml(ticket.user_id)},</p>
          <p>Your support request <b>#${escapeHtml(ticketId)}</b> has been marked as <b>${escapeHtml(requestedStatus)}</b> by our IT team.</p>
          <div style="background-color: #f1f5f9; padding: 15px; border-left: 4px solid #4f46e5; margin: 20px 0;">
            <p style="margin: 0;"><b>Admin Remarks:</b> ${remarksHtml}</p>
          </div>
          <p><b>Feedback Requested:</b><br>
          If you are satisfied with the resolution, please log in to the portal and provide your rating. Your feedback helps us improve.</p>
          ${requestedStatus === 'Resolved' ? '<p><b>Not Resolved?</b><br>In case the problem persists, you can <b>Reopen</b> this ticket directly from your dashboard for further investigation.</p>' : ''}
          <div style="text-align: center; margin-top: 30px;">
            <a href="${appLink}" style="background-color: #4f46e5; color: #ffffff; padding: 12px 25px; text-decoration: none; border-radius: 6px; font-weight: 600; display: inline-block;">Access Dashboard</a>
          </div>
        </div>
        <div style="background-color: #f8fafc; padding: 15px; text-align: center; border-top: 1px solid #e2e8f0;">
          <p style="font-size: 12px; color: #64748b; margin: 0;">IT Ticket Hub - Automated System</p>
        </div>
      </div>
    `;
    sendEmail(userEmail, emailSubject, htmlBody);
  }

  return {
    success: true,
    status: statusChanged ? requestedStatus : ticket.status,
    fileTag: finalMessage,
    logEntry: logEntry,
    systemEntry: systemEntry,
    timestamp: timeString,
    updatedRaw: timestamp.toISOString(),
    resolvedAt: (statusChanged && (requestedStatus === 'Resolved' || requestedStatus === 'Closed')) ? timestamp.toISOString() : parseResolvedAtFromLogs(newLog)
  };
}

function addTicketUpdate(data, session) {
  const cfg = getConfig();
  const ticketId = String(data.ticketId || '').trim();
  if (!ticketId) return { success: false, message: 'Ticket ID required.' };

  const tickets = callSupabase(`tickets?id=eq.${encodeURIComponent(ticketId)}&limit=1`);
  if (!Array.isArray(tickets) || tickets.length === 0) return { success: false, message: 'Ticket not found.' };

  const ticket = tickets[0];
  const isOwner = String(ticket.user_id).toLowerCase() === session.userId.toLowerCase();
  if (session.role !== 'Admin' && !isOwner) {
    return { success: false, message: 'Forbidden: You can only reply to your own tickets.' };
  }
  if (session.role !== 'Admin' && (ticket.status === 'Closed' || ticket.status === 'Resolved')) {
    return { success: false, message: 'Cannot reply to a resolved or closed ticket.' };
  }

  const timestamp = new Date();
  const timeString = formatLogTimestamp(timestamp);

  let finalMessage = String(data.message || '').trim();
  if (data.fileBase64 && data.fileName && data.fileMime) {
    const uploadResult = uploadFileToDrive(data.fileBase64, data.fileName, data.fileMime);
    if (!uploadResult.success) return { success: false, message: 'File upload failed: ' + uploadResult.message };
    const tag = uploadResult.isImage ? 'IMAGE' : 'FILE';
    finalMessage = `[${tag}:${uploadResult.url}|${uploadResult.fileName}]${finalMessage ? ' ' + finalMessage : ''}`;
  }

  if (!finalMessage) {
    return { success: false, message: 'Message or attachment required.' };
  }

  const senderLabel = session.role === 'Admin' && !isOwner ? 'Admin' : session.userId;
  const newLogEntry = `[${timeString}] [${senderLabel}]: ${finalMessage}`;
  const currentLog = ticket.logs ? String(ticket.logs) : '';

  const payload = {
    logs: currentLog ? (currentLog + '\n' + newLogEntry) : newLogEntry,
    updated_at: timestamp.toISOString()
  };
  callSupabase(`tickets?id=eq.${encodeURIComponent(ticketId)}`, 'PATCH', payload);

  if (cfg.adminEmail && senderLabel !== 'Admin') {
    const htmlBody = `
      <div style="font-family: Arial, sans-serif;">
        <h3>User Reply on #${escapeHtml(ticketId)}</h3>
        <p><strong>User:</strong> ${escapeHtml(session.userId)}</p>
        <p><strong>Message:</strong> ${formatDescForEmail(finalMessage)}</p>
        <br>
        <a href="${escapeHtml(cfg.appUrl)}" style="background: #333; color: #fff; padding: 6px 12px; text-decoration: none; border-radius: 4px;">Reply in Admin Panel</a>
      </div>
    `;
    sendEmail(cfg.adminEmail, `[Reply] Ticket #${ticketId}`, htmlBody);
  }

  return { success: true, fileTag: finalMessage, logEntry: newLogEntry, timestamp: timeString };
}

function validateUser(id, password) {
  const cleanId = String(id || '').trim();
  const cleanPassword = String(password || '');
  if (!cleanId || !cleanPassword) {
    return { success: false, message: 'Please enter User ID and password.' };
  }

  if (isRateLimited('login', cleanId, 10)) {
    return { success: false, message: 'Too many failed attempts. Please wait 10 minutes and try again.' };
  }

  const u = findUserByLoginId(cleanId);
  if (!u) {
    recordRateLimitHit('login', cleanId, 600);
    return { success: false, message: 'Invalid Credentials' };
  }

  const check = verifyPassword(cleanPassword, u.password);
  if (!check.ok) {
    recordRateLimitHit('login', cleanId, 600);
    return { success: false, message: 'Invalid Credentials' };
  }

  if (u.status !== 'Active') {
    return { success: false, message: 'Account is Inactive. Contact Admin.' };
  }

  clearRateLimit('login', cleanId);

  // Seamless one-time migration from plaintext password to salted HMAC-SHA256 hash
  if (check.needsUpgrade) {
    try {
      callSupabase(`users?user_id=eq.${encodeURIComponent(u.user_id)}`, 'PATCH', {
        password: hashPassword(cleanPassword)
      });
    } catch (e) {
      console.warn('Password hash upgrade failed for ' + u.user_id + ': ' + e);
    }
  }

  const token = createSessionToken(u);
  return {
    success: true,
    token: token,
    userId: u.user_id,
    role: u.role === 'Admin' ? 'Admin' : 'User'
  };
}

function getTickets(userId) {
  const data = callSupabase(`tickets?user_id=eq.${encodeURIComponent(userId)}&order=created_at.desc`);
  if (!Array.isArray(data)) return [];

  return data.map(function(row) {
    const formatted = formatDisplayDate(row.created_at);
    return {
      id: row.id,
      userId: row.user_id,
      category: row.category || '',
      subcategory: row.subcategory || '',
      subject: row.subject,
      desc: row.description,
      status: row.status,
      date: formatted,
      fullCreated: formatted,
      createdRaw: row.created_at,
      updatedRaw: row.updated_at,
      firstResponseDueAt: row.first_response_due_at || '',
      resolutionDueAt: row.resolution_due_at || '',
      logs: row.logs || '',
      priority: row.priority,
      rating: row.rating || '',
      feedback: row.feedback || ''
    };
  });
}

function fetchAllSupabaseRows(baseEndpoint) {
  const pageSize = 1000;
  const maxPages = 20;
  const sep = baseEndpoint.includes('?') ? '&' : '?';
  const all = [];
  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize;
    const chunk = callSupabase(`${baseEndpoint}${sep}limit=${pageSize}&offset=${offset}`);
    if (!Array.isArray(chunk) || chunk.length === 0) break;
    for (let i = 0; i < chunk.length; i++) all.push(chunk[i]);
    if (chunk.length < pageSize) break;
  }
  return all;
}

function getAdminData() {
  const data = fetchAllSupabaseRows('tickets?order=created_at.desc');
  if (!Array.isArray(data)) return [];

  return data.map(function(row) {
    const formatted = formatDisplayDate(row.created_at);
    const logs = row.logs || '';
    const resolvedAt = row.resolved_at || parseResolvedAtFromLogs(logs) || '';
    return {
      id: row.id,
      user: row.user_id,
      category: row.category || '',
      subcategory: row.subcategory || '',
      subject: row.subject,
      desc: row.description,
      status: row.status,
      date: formatted,
      fullCreated: formatted,
      createdRaw: row.created_at,
      updatedRaw: row.updated_at,
      resolvedAt: resolvedAt,
      firstResponseDueAt: row.first_response_due_at || '',
      resolutionDueAt: row.resolution_due_at || '',
      firstRespondedAt: row.first_responded_at || '',
      firstResponseBreachSentAt: row.first_response_breach_sent_at || '',
      resolutionBreachSentAt: row.resolution_breach_sent_at || '',
      escalationSentAt: row.escalation_sent_at || '',
      logs: logs,
      priority: row.priority,
      rating: row.rating || '',
      feedback: row.feedback || ''
    };
  });
}

function getUsersList() {
  const data = callSupabase('users?select=user_id&order=user_id.asc');
  if (!Array.isArray(data)) return [];
  return data.map(function(u) { return u.user_id; }).filter(Boolean);
}

function getNotifications(userId, role) {
  const endpoint = role === 'Admin'
    ? 'tickets?order=created_at.desc'
    : `tickets?user_id=eq.${encodeURIComponent(userId)}&order=created_at.desc`;
  const data = callSupabase(endpoint);
  if (!Array.isArray(data)) return [];

  const notifs = [];
  data.forEach(function(row) {
    const tId = row.id;
    const tUser = String(row.user_id || '');
    const subject = row.subject || '';
    const status = row.status || '';
    const logs = String(row.logs || '');
    const rating = row.rating;
    const lastSender = getLastConversationSender(logs);

    if (role === 'Admin') {
      if (status === 'New') {
        notifs.push({ id: tId, title: 'New Ticket Created', msg: `${tUser} raised: ${subject}`, type: 'new', link: 'admin.html' });
      } else if (status === 'Reopened') {
        notifs.push({ id: tId, title: 'Ticket Reopened', msg: `${tUser} reopened #${tId}: ${subject}`, type: 'reopened', link: 'admin.html' });
      } else if (lastSender && lastSender.toLowerCase() !== 'admin' && status !== 'Closed' && status !== 'Resolved') {
        notifs.push({ id: tId, title: 'New Reply from User', msg: `${tUser} replied on #${tId}`, type: 'reply', link: 'admin.html' });
      }
    } else if (tUser.toLowerCase() === String(userId).toLowerCase()) {
      if (status === 'Resolved' && (!rating || rating === '' || Number(rating) === 0)) {
        notifs.push({ id: tId, title: 'Feedback Required', msg: `Ticket #${tId} is resolved. Please rate us.`, type: 'feedback', link: 'user.html' });
      }
      if (lastSender && lastSender.toLowerCase() === 'admin' && status !== 'Closed') {
        notifs.push({ id: tId, title: 'Admin Responded', msg: `New update on ticket #${tId}`, type: 'reply', link: 'user.html' });
      }
    }
  });

  return notifs;
}

function submitReview(data, session) {
  const ticketId = String(data.ticketId || '').trim();
  const rating = parseInt(data.rating, 10);
  const feedback = String(data.feedback || '').trim().slice(0, 1000);

  if (!ticketId || isNaN(rating) || rating < 1 || rating > 5) {
    return { success: false, message: 'Valid ticket ID and rating (1-5) are required.' };
  }

  const tickets = callSupabase(`tickets?id=eq.${encodeURIComponent(ticketId)}&limit=1`);
  if (!Array.isArray(tickets) || tickets.length === 0) {
    return { success: false, message: 'Ticket not found.' };
  }
  const ticket = tickets[0];
  if (String(ticket.user_id).toLowerCase() !== session.userId.toLowerCase()) {
    return { success: false, message: 'Forbidden: You can only rate your own tickets.' };
  }
  if (ticket.status !== 'Resolved' && ticket.status !== 'Closed') {
    return { success: false, message: 'Only resolved or closed tickets can be rated.' };
  }

  callSupabase(`tickets?id=eq.${encodeURIComponent(ticketId)}`, 'PATCH', {
    rating: rating,
    feedback: feedback
  });
  return { success: true };
}

function getAllUsersData() {
  // Never return password hashes/values to the client!
  const data = callSupabase('users?select=name,role,email,user_id,emp_id,phone,status&order=user_id.asc');
  if (!Array.isArray(data)) return [];
  return data.map(function(u) {
    return {
      name: u.name || u.user_id,
      role: u.role || 'User',
      email: u.email || '',
      userId: u.user_id,
      empId: u.emp_id || '',
      phone: u.phone || '',
      status: u.status || 'Active'
    };
  });
}

function manageUser(data, session) {
  const type = String(data.type || '');
  const targetUserId = String(data.userId || '').trim();

  if (type === 'add') {
    const email = String(data.email || '').trim().toLowerCase();
    const password = String(data.password || '');
    const role = ALLOWED_ROLES.includes(data.role) ? data.role : 'User';

    if (!targetUserId || !isValidEmail(email)) {
      return { success: false, message: 'Valid User Name/ID and Email are required.' };
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return { success: false, message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` };
    }

    const existingId = callSupabase(`users?user_id=eq.${encodeURIComponent(targetUserId)}&select=user_id&limit=1`);
    if (Array.isArray(existingId) && existingId.length > 0) {
      return { success: false, message: 'User ID already exists!' };
    }
    const existingEmail = findUserByEmail(email);
    if (existingEmail) {
      return { success: false, message: 'Email is already registered!' };
    }

    callSupabase('users', 'POST', {
      user_id: targetUserId,
      password: hashPassword(password),
      role: role,
      email: email,
      emp_id: String(data.empId || '').trim(),
      phone: String(data.phone || '').trim(),
      name: targetUserId,
      status: 'Active'
    });
    return { success: true, message: 'User Added Successfully' };
  }

  if (!targetUserId) {
    return { success: false, message: 'User ID is required.' };
  }

  if (type === 'status') {
    if (!ALLOWED_USER_STATUSES.includes(data.newStatus)) {
      return { success: false, message: 'Invalid status.' };
    }
    if (targetUserId.toLowerCase() === session.userId.toLowerCase() && data.newStatus !== 'Active') {
      return { success: false, message: 'You cannot deactivate your own account.' };
    }
    const updated = callSupabase(`users?user_id=eq.${encodeURIComponent(targetUserId)}`, 'PATCH', { status: data.newStatus });
    if (!Array.isArray(updated) || updated.length === 0) return { success: false, message: 'User not found.' };
    return { success: true, message: 'Status Updated' };
  }

  if (type === 'delete') {
    if (targetUserId.toLowerCase() === session.userId.toLowerCase()) {
      return { success: false, message: 'You cannot delete your own account.' };
    }
    const deleted = callSupabase(`users?user_id=eq.${encodeURIComponent(targetUserId)}`, 'DELETE');
    if (!Array.isArray(deleted) || deleted.length === 0) return { success: false, message: 'User not found.' };
    return { success: true, message: 'User Deleted' };
  }

  if (type === 'resetPassword') {
    const newPassword = String(data.newPassword || '');
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      return { success: false, message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` };
    }
    const updated = callSupabase(`users?user_id=eq.${encodeURIComponent(targetUserId)}`, 'PATCH', { password: hashPassword(newPassword) });
    if (!Array.isArray(updated) || updated.length === 0) return { success: false, message: 'User not found.' };
    return { success: true, message: 'Password Reset Successfully' };
  }

  if (type === 'role') {
    if (!ALLOWED_ROLES.includes(data.newRole)) {
      return { success: false, message: 'Invalid role.' };
    }
    if (targetUserId.toLowerCase() === session.userId.toLowerCase() && data.newRole !== 'Admin') {
      return { success: false, message: 'You cannot remove your own Admin role.' };
    }
    const updated = callSupabase(`users?user_id=eq.${encodeURIComponent(targetUserId)}`, 'PATCH', { role: data.newRole });
    if (!Array.isArray(updated) || updated.length === 0) return { success: false, message: 'User not found.' };
    return { success: true, message: 'Role Updated Successfully' };
  }

  return { success: false, message: 'Invalid action' };
}

// ==========================================
// 2-STEP PASSWORD RESET (NO LOCKOUT DoS)
// ==========================================
function getResetPropertyKey(userId) {
  const hash = bytesToHex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(userId).toLowerCase())).slice(0, 24);
  return 'PWD_RESET_' + hash;
}

function cleanupExpiredResets() {
  const props = PropertiesService.getScriptProperties();
  const all = props.getProperties();
  const now = Date.now();
  Object.keys(all).forEach(function(k) {
    if (!k.startsWith('PWD_RESET_')) return;
    try {
      const rec = JSON.parse(all[k]);
      if (!rec || !rec.exp || rec.exp <= now) props.deleteProperty(k);
    } catch (e) {
      props.deleteProperty(k);
    }
  });
}

function handleForgotPassword(inputBox) {
  const cleanInput = String(inputBox || '').trim();
  if (!cleanInput) {
    return { success: false, message: 'Please enter your User ID or Email.' };
  }

  const genericMsg = 'If an account matches that User ID / Email with a valid email address, a reset code has been sent.';
  if (isRateLimited('forgot', cleanInput, 2)) {
    return { success: true, message: genericMsg };
  }
  recordRateLimitHit('forgot', cleanInput, 300);

  cleanupExpiredResets();
  const u = findUserByLoginId(cleanInput);
  if (!u || !isValidEmail(u.email)) {
    return { success: true, message: genericMsg };
  }

  const resetCode = generateRandomToken(8).toUpperCase();
  const codeHash = bytesToHex(Utilities.computeHmacSha256Signature(resetCode, getSessionSecret() + ':' + u.user_id, Utilities.Charset.UTF_8));
  PropertiesService.getScriptProperties().setProperty(
    getResetPropertyKey(u.user_id),
    JSON.stringify({ codeHash: codeHash, exp: Date.now() + RESET_CODE_TTL_MS, attempts: 0 })
  );

  const htmlBody = `
    <div style="font-family: Arial, sans-serif; color: #333;">
      <h2 style="color: #6366f1;">Password Reset Code</h2>
      <p>Hello ${escapeHtml(u.user_id)},</p>
      <p>We received a request to reset your password. Your existing password remains active until you complete this reset.</p>
      <p>Your verification code is: <strong style="background: #f1f5f9; padding: 6px 12px; border-radius: 4px; letter-spacing: 2px;">${escapeHtml(resetCode)}</strong></p>
      <p>This code expires in <strong>15 minutes</strong>. If you did not request this, you can safely ignore this email.</p>
      <br>
      <p>Regards,<br>IT Ticket Hub System</p>
    </div>
  `;
  sendEmail(u.email, 'Password Reset Code - IT Ticket Hub', htmlBody);

  return { success: true, message: genericMsg };
}

function handleConfirmPasswordReset(data) {
  const cleanId = String(data.userId || '').trim();
  const resetCode = String(data.resetCode || '').trim().toUpperCase();
  const newPassword = String(data.newPassword || '');

  if (!cleanId || !resetCode || !newPassword) {
    return { success: false, message: 'All fields are required.' };
  }
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    return { success: false, message: `New password must be at least ${MIN_PASSWORD_LENGTH} characters.` };
  }

  const u = findUserByLoginId(cleanId);
  if (!u) {
    return { success: false, message: 'Invalid or expired reset code.' };
  }

  const props = PropertiesService.getScriptProperties();
  const propKey = getResetPropertyKey(u.user_id);
  const raw = props.getProperty(propKey);
  if (!raw) {
    return { success: false, message: 'Invalid or expired reset code.' };
  }

  let rec;
  try {
    rec = JSON.parse(raw);
  } catch (e) {
    props.deleteProperty(propKey);
    return { success: false, message: 'Invalid or expired reset code.' };
  }

  if (!rec || !rec.exp || rec.exp <= Date.now() || (rec.attempts || 0) >= RESET_MAX_ATTEMPTS) {
    props.deleteProperty(propKey);
    return { success: false, message: 'Reset code expired. Please request a new code.' };
  }

  const computedHash = bytesToHex(Utilities.computeHmacSha256Signature(resetCode, getSessionSecret() + ':' + u.user_id, Utilities.Charset.UTF_8));
  if (!timingSafeEqual(computedHash, rec.codeHash)) {
    rec.attempts = (rec.attempts || 0) + 1;
    if (rec.attempts >= RESET_MAX_ATTEMPTS) {
      props.deleteProperty(propKey);
      return { success: false, message: 'Too many invalid attempts. Please request a new reset code.' };
    }
    props.setProperty(propKey, JSON.stringify(rec));
    return { success: false, message: 'Invalid reset code.' };
  }

  callSupabase(`users?user_id=eq.${encodeURIComponent(u.user_id)}`, 'PATCH', {
    password: hashPassword(newPassword)
  });
  props.deleteProperty(propKey);
  clearRateLimit('login', u.user_id);

  return { success: true, message: 'Password reset successfully! Please login with your new password.' };
}

function handleChangePassword(data) {
  const cleanId = String(data.userId || '').trim();
  const oldPassword = String(data.oldPassword || '');
  const newPassword = String(data.newPassword || '');

  if (!cleanId || !oldPassword || !newPassword) {
    return { success: false, message: 'All fields are required.' };
  }
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    return { success: false, message: `New password must be at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  if (isRateLimited('changepw', cleanId, 5)) {
    return { success: false, message: 'Too many failed attempts. Please wait 10 minutes.' };
  }

  const u = findUserByLoginId(cleanId);
  if (!u) {
    recordRateLimitHit('changepw', cleanId, 600);
    return { success: false, message: 'Invalid credentials.' };
  }

  const check = verifyPassword(oldPassword, u.password);
  if (!check.ok) {
    recordRateLimitHit('changepw', cleanId, 600);
    return { success: false, message: 'Incorrect Current Password.' };
  }

  clearRateLimit('changepw', cleanId);
  callSupabase(`users?user_id=eq.${encodeURIComponent(u.user_id)}`, 'PATCH', {
    password: hashPassword(newPassword)
  });

  return { success: true, message: 'Password Changed Successfully! Please Login.' };
}

// ==========================================
// SELF-REGISTRATION & APPROVAL
// ==========================================
function registerNewUser(data) {
  const name = String(data.name || '').trim();
  const email = String(data.email || '').trim().toLowerCase();
  const empId = String(data.empId || '').trim();
  const location = String(data.location || '').trim();
  const phone = String(data.phone || '').trim();

  if (!name || !isValidEmail(email) || !empId || !location || !phone) {
    return { success: false, message: 'Please fill in all fields with valid details.' };
  }
  if (isRateLimited('register', email, 5)) {
    return { success: false, message: 'Too many requests for this email. Please wait before retrying.' };
  }
  recordRateLimitHit('register', email, 600);

  const existingUsers = findUserByEmail(email);
  if (existingUsers) {
    return { success: false, message: 'User already exists in system!' };
  }

  const pendingRows = callSupabase(`new_users?email=ilike.${encodeURIComponent(escapeLikeVal(email))}&status=eq.Pending&select=id,email&limit=10`);
  if (Array.isArray(pendingRows) && pendingRows.some(function(r) { return r.email && String(r.email).toLowerCase() === email; })) {
    return { success: false, message: 'A registration request with this email is already pending.' };
  }

  callSupabase('new_users', 'POST', {
    name: name,
    email: email,
    emp_id: empId,
    location: location,
    phone: phone,
    status: 'Pending'
  });
  return { success: true, message: 'Request Sent to Admin!' };
}

function getPendingUsers() {
  const data = callSupabase('new_users?status=eq.Pending&order=created_at.desc');
  if (!Array.isArray(data)) return [];
  return data.map(function(u) {
    return {
      row: u.id,
      name: u.name || '',
      email: u.email || '',
      empId: u.emp_id || '',
      location: u.location || '',
      phone: u.phone || '',
      date: formatDisplayDate(u.created_at)
    };
  });
}

function processApproval(data) {
  const cfg = getConfig();
  const decision = String(data.decision || '');
  if (decision !== 'Approve' && decision !== 'Reject') {
    return { success: false, message: 'Invalid decision.' };
  }

  // Always read authoritative pending record from DB instead of trusting client fields
  let pendingRecords = [];
  if (data.row !== undefined && data.row !== null && data.row !== '') {
    pendingRecords = callSupabase(`new_users?id=eq.${encodeURIComponent(data.row)}&limit=1`);
  } else if (data.email && data.empId) {
    pendingRecords = callSupabase(
      `new_users?email=eq.${encodeURIComponent(data.email)}&emp_id=eq.${encodeURIComponent(data.empId)}&limit=1`
    );
  }
  if (!Array.isArray(pendingRecords) || pendingRecords.length === 0) {
    return { success: false, message: 'Registration request not found or already processed.' };
  }
  const req = pendingRecords[0];

  if (decision === 'Approve') {
    const existingEmail = findUserByEmail(req.email);
    if (existingEmail) {
      callSupabase(`new_users?id=eq.${encodeURIComponent(req.id)}`, 'DELETE');
      return { success: false, message: 'A user with this email already exists. Pending request cleared.' };
    }

    let chosenUserId = String(req.name || req.email).trim();
    const existingId = callSupabase(`users?user_id=eq.${encodeURIComponent(chosenUserId)}&select=user_id&limit=1`);
    if (Array.isArray(existingId) && existingId.length > 0) {
      chosenUserId = `${chosenUserId} (${req.emp_id || generateRandomToken(4)})`;
    }

    const tempPass = generateStrongPassword(12);
    callSupabase('users', 'POST', {
      user_id: chosenUserId,
      password: hashPassword(tempPass),
      role: 'User',
      email: req.email,
      name: req.name,
      emp_id: req.emp_id,
      phone: req.phone,
      status: 'Active'
    });

    const appLink = escapeHtml(cfg.appUrl);
    sendEmail(
      req.email,
      'Registration Approved - IT Ticket Hub',
      `
        <div style="font-family: Arial, sans-serif; color: #333;">
          <h2 style="color: #4f46e5;">Welcome to IT Ticket Hub!</h2>
          <p>Hi ${escapeHtml(req.name)},</p>
          <p>Your registration request has been <strong>APPROVED</strong> by Admin.</p>
          <hr>
          <p><strong>Your Login Credentials:</strong></p>
          <ul>
            <li><strong>User ID:</strong> ${escapeHtml(chosenUserId)}</li>
            <li><strong>Temporary Password:</strong> ${escapeHtml(tempPass)}</li>
          </ul>
          <p style="color: #dc2626;">Important: Please login and change your password immediately.</p>
          <br>
          <a href="${appLink}" style="background: #4f46e5; color: #fff; padding: 10px 15px; text-decoration: none; border-radius: 5px;">Login Now</a>
        </div>
      `
    );
  }

  callSupabase(`new_users?id=eq.${encodeURIComponent(req.id)}`, 'DELETE');
  return { success: true, message: decision === 'Approve' ? 'User Approved & Email Sent' : 'User Rejected' };
}

// ==========================================
// REOPEN & ESCALATION
// ==========================================
function reopenTicket(data, session) {
  const cfg = getConfig();
  const ticketId = String(data.ticketId || '').trim();
  const reason = String(data.reason || '').replace(/\r?\n/g, ' ').trim();

  if (!ticketId || !reason) {
    return { success: false, message: 'Ticket ID and reason are required.' };
  }

  const tickets = callSupabase(`tickets?id=eq.${encodeURIComponent(ticketId)}&limit=1`);
  if (!Array.isArray(tickets) || tickets.length === 0) {
    return { success: false, message: 'Ticket not found in records.' };
  }

  const ticket = tickets[0];
  if (String(ticket.user_id).toLowerCase() !== session.userId.toLowerCase()) {
    return { success: false, message: 'Forbidden: You can only reopen your own tickets.' };
  }
  if (ticket.status !== 'Resolved') {
    return { success: false, message: 'Only Resolved tickets can be reopened.' };
  }

  const timestamp = new Date();
  const timeString = formatLogTimestamp(timestamp);
  const currentLog = ticket.logs ? String(ticket.logs) : '';
  const reopenLog = `[${timeString}] [System]: TICKET REOPENED by ${ticket.user_id}. Escalated to Management. Reason: ${reason}`;

  callSupabase(`tickets?id=eq.${encodeURIComponent(ticketId)}`, 'PATCH', {
    status: 'Reopened',
    logs: currentLog ? (currentLog + '\n' + reopenLog) : reopenLog,
    updated_at: timestamp.toISOString()
  });

  if (cfg.hodEmail) {
    const appLink = escapeHtml(cfg.appUrl);
    const escalationHtml = `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; color: #1e293b; line-height: 1.6;">
        <h2 style="color: #dc2626; border-bottom: 2px solid #dc2626; padding-bottom: 10px;">High Priority: Ticket Escalation</h2>
        <p>Dear Management,</p>
        <p>A support ticket has been <b>Reopened</b> by the user, indicating the issue remains unresolved.</p>
        <div style="background-color: #f8fafc; padding: 15px; border-radius: 8px; border: 1px solid #e2e8f0; margin: 20px 0;">
          <p style="margin: 0;"><b>Ticket Details:</b></p>
          <ul style="list-style: none; padding-left: 0;">
            <li><b>Ticket ID:</b> #${escapeHtml(ticketId)}</li>
            <li><b>User:</b> ${escapeHtml(ticket.user_id)}</li>
            <li><b>Subject:</b> ${escapeHtml(ticket.subject)}</li>
            <li><b>Date Reopened:</b> ${escapeHtml(timeString)}</li>
          </ul>
        </div>
        <p><b>Reason provided by user:</b><br>
        <i style="color: #475569;">"${escapeHtml(reason)}"</i></p>
        <br>
        <div style="text-align: center;">
          <a href="${appLink}" style="background-color: #0f172a; color: #ffffff; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">Review in System</a>
        </div>
        <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">
        <p style="font-size: 12px; color: #64748b;">IT Ticket Hub - Automated Escalation System</p>
      </div>
    `;
    sendEmail(cfg.hodEmail, `[ESCALATION] Ticket #${ticketId} Reopened`, escalationHtml);
  }

  return { success: true, message: 'Ticket Reopened and Escalated to Management.' };
}

// ==========================================
// CATEGORY MANAGEMENT & SLA / ESCALATION ENGINE
// ==========================================
function isMissingColumnError(err) {
  if (!err) return false;
  const code = String(err.pgCode || '');
  const msg = String(err.message || '').toLowerCase();
  return code === 'PGRST204' || code === '42703' || msg.includes('could not find the') || msg.includes('column') && msg.includes('does not exist');
}

function addTatMinutes(startDate, minutes) {
  const mins = Math.max(0, Number(minutes) || 0);
  return new Date(startDate.getTime() + mins * 60000);
}

function normalizeEmailList(raw) {
  const text = String(raw || '').trim();
  if (!text) return { ok: true, value: '', list: [] };
  const parts = text.split(/[,;\n]+/).map(function(s) { return s.trim().toLowerCase(); }).filter(Boolean);
  const seen = {};
  const valid = [];
  const invalid = [];
  for (let i = 0; i < parts.length; i++) {
    const email = parts[i];
    if (!isValidEmail(email)) {
      invalid.push(email);
    } else if (!seen[email]) {
      seen[email] = true;
      valid.push(email);
    }
  }
  if (invalid.length > 0) {
    return { ok: false, message: 'Invalid email address(es): ' + invalid.join(', ') };
  }
  return { ok: true, value: valid.join(', '), list: valid };
}

function findCategoryByName(categoryName) {
  const clean = String(categoryName || '').trim();
  if (!clean) return null;
  try {
    const rows = callSupabase(`category?category_name=eq.${encodeURIComponent(clean)}&limit=1`);
    if (Array.isArray(rows) && rows.length > 0) return rows[0];
  } catch (e) {
    console.warn('Category lookup skipped: ' + e.message);
  }
  return null;
}

function getCategoriesData(isAdmin, includeInactive) {
  const filter = includeInactive ? '' : 'is_active=eq.true&';
  const rows = callSupabase(`category?${filter}order=sort_order.asc,id.asc`);
  if (!Array.isArray(rows)) return [];

  return rows.map(function(r) {
    const item = {
      id: r.id,
      sortOrder: r.sort_order || 0,
      categoryName: r.category_name || '',
      subcategories: r.subcategories || '',
      firstResponseTat: r.first_response_tat || '',
      firstResponseTatMinutes: Number(r.first_response_tat_minutes) || 0,
      resolutionTat: r.resolution_tat || '',
      resolutionTatMinutes: Number(r.resolution_tat_minutes) || 0,
      escalationDelayHours: Number(r.escalation_delay_hours) || 24,
      isActive: r.is_active !== false
    };
    // Only expose internal SLA & escalation email addresses to Admins
    if (isAdmin) {
      item.firstResponseEmails = r.first_response_emails || '';
      item.resolutionEmails = r.resolution_emails || '';
      item.escalationEmails = r.escalation_emails || '';
    }
    return item;
  });
}

function manageCategory(data) {
  const type = String(data.type || '');

  if (type === 'add' || type === 'update') {
    const categoryName = String(data.categoryName || '').trim();
    const subcategories = String(data.subcategories || '').split(',').map(function(s) { return s.trim(); }).filter(Boolean).join(', ');
    const firstResponseTat = String(data.firstResponseTat || '').trim();
    const firstResponseTatMinutes = parseInt(data.firstResponseTatMinutes, 10);
    const resolutionTat = String(data.resolutionTat || '').trim();
    const resolutionTatMinutes = parseInt(data.resolutionTatMinutes, 10);
    const escalationDelayHours = parseInt(data.escalationDelayHours, 10) || 24;
    const sortOrder = parseInt(data.sortOrder, 10) || 0;
    const isActive = data.isActive !== false && data.isActive !== 'false';

    if (!categoryName || !subcategories || !firstResponseTat || !resolutionTat) {
      return { success: false, message: 'Category name, subcategories, First Response TAT, and Resolution TAT are required.' };
    }
    if (isNaN(firstResponseTatMinutes) || firstResponseTatMinutes < 1) {
      return { success: false, message: 'First Response TAT minutes must be at least 1.' };
    }
    if (isNaN(resolutionTatMinutes) || resolutionTatMinutes < 1) {
      return { success: false, message: 'Resolution TAT minutes must be at least 1.' };
    }
    if (escalationDelayHours < 1) {
      return { success: false, message: 'Escalation delay hours must be at least 1.' };
    }

    const frEmails = normalizeEmailList(data.firstResponseEmails);
    if (!frEmails.ok) return { success: false, message: 'First Response Emails — ' + frEmails.message };
    const resEmails = normalizeEmailList(data.resolutionEmails);
    if (!resEmails.ok) return { success: false, message: 'Resolution Emails — ' + resEmails.message };
    const escEmails = normalizeEmailList(data.escalationEmails);
    if (!escEmails.ok) return { success: false, message: 'Escalation Emails — ' + escEmails.message };

    const payload = {
      sort_order: sortOrder,
      category_name: categoryName,
      subcategories: subcategories,
      first_response_tat: firstResponseTat,
      first_response_tat_minutes: firstResponseTatMinutes,
      first_response_emails: frEmails.value,
      resolution_tat: resolutionTat,
      resolution_tat_minutes: resolutionTatMinutes,
      resolution_emails: resEmails.value,
      escalation_delay_hours: escalationDelayHours,
      escalation_emails: escEmails.value,
      is_active: isActive
    };

    if (type === 'add') {
      const dup = callSupabase(`category?category_name=ilike.${encodeURIComponent(escapeLikeVal(categoryName))}&select=id,category_name&limit=5`);
      if (Array.isArray(dup) && dup.some(function(r) { return String(r.category_name).toLowerCase() === categoryName.toLowerCase(); })) {
        return { success: false, message: 'A category with this name already exists.' };
      }
      callSupabase('category', 'POST', payload);
      return { success: true, message: 'Category added successfully.' };
    }

    const id = data.id;
    if (id === undefined || id === null || id === '') {
      return { success: false, message: 'Category ID is required for update.' };
    }
    const dup = callSupabase(`category?category_name=ilike.${encodeURIComponent(escapeLikeVal(categoryName))}&select=id,category_name&limit=5`);
    if (Array.isArray(dup) && dup.some(function(r) { return String(r.id) !== String(id) && String(r.category_name).toLowerCase() === categoryName.toLowerCase(); })) {
      return { success: false, message: 'Another category already uses this name.' };
    }
    const updated = callSupabase(`category?id=eq.${encodeURIComponent(id)}`, 'PATCH', payload);
    if (!Array.isArray(updated) || updated.length === 0) {
      return { success: false, message: 'Category not found.' };
    }
    return { success: true, message: 'Category updated successfully.' };
  }

  if (type === 'toggle') {
    const id = data.id;
    if (id === undefined || id === null || id === '') return { success: false, message: 'Category ID is required.' };
    const isActive = data.isActive === true || data.isActive === 'true';
    const updated = callSupabase(`category?id=eq.${encodeURIComponent(id)}`, 'PATCH', { is_active: isActive });
    if (!Array.isArray(updated) || updated.length === 0) return { success: false, message: 'Category not found.' };
    return { success: true, message: isActive ? 'Category activated.' : 'Category deactivated.' };
  }

  if (type === 'delete') {
    const id = data.id;
    if (id === undefined || id === null || id === '') return { success: false, message: 'Category ID is required.' };
    const deleted = callSupabase(`category?id=eq.${encodeURIComponent(id)}`, 'DELETE');
    if (!Array.isArray(deleted) || deleted.length === 0) return { success: false, message: 'Category not found.' };
    return { success: true, message: 'Category deleted successfully.' };
  }

  return { success: false, message: 'Invalid category action.' };
}

function sendBulkEmail(emailListStr, subject, htmlBody) {
  const parsed = normalizeEmailList(emailListStr);
  if (!parsed.ok || parsed.list.length === 0) return false;
  try {
    MailApp.sendEmail({
      to: parsed.list.join(','),
      subject: String(subject || '').replace(/[\r\n]+/g, ' '),
      htmlBody: htmlBody
    });
    return true;
  } catch (e) {
    console.error('Bulk email failed to ' + parsed.value + ': ' + e);
    return false;
  }
}

function buildSlaEmailHtml(heading, accentColor, introText, ticket, categoryName, tatLabel, dueLabel, extraNote, appUrl) {
  return `
    <div style="font-family: 'Segoe UI', Arial, sans-serif; color: #1e293b; line-height: 1.6; max-width: 620px; margin: auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
      <div style="background-color: ${accentColor}; padding: 18px 24px;">
        <h2 style="color: #ffffff; margin: 0; font-size: 20px;">${escapeHtml(heading)}</h2>
      </div>
      <div style="padding: 24px;">
        <p>${escapeHtml(introText)}</p>
        <table style="width: 100%; border-collapse: collapse; margin: 16px 0; background: #f8fafc; border: 1px solid #e2e8f0;">
          <tr><td style="padding: 8px 12px;"><strong>Ticket ID:</strong></td><td style="padding: 8px 12px;">#${escapeHtml(ticket.id)}</td></tr>
          <tr><td style="padding: 8px 12px;"><strong>User:</strong></td><td style="padding: 8px 12px;">${escapeHtml(ticket.user_id)}</td></tr>
          <tr><td style="padding: 8px 12px;"><strong>Category:</strong></td><td style="padding: 8px 12px;">${escapeHtml(categoryName)}</td></tr>
          <tr><td style="padding: 8px 12px;"><strong>Subject:</strong></td><td style="padding: 8px 12px;">${escapeHtml(ticket.subject)}</td></tr>
          <tr><td style="padding: 8px 12px;"><strong>Priority / Status:</strong></td><td style="padding: 8px 12px;">${escapeHtml(ticket.priority)} / ${escapeHtml(ticket.status)}</td></tr>
          <tr><td style="padding: 8px 12px;"><strong>Created At:</strong></td><td style="padding: 8px 12px;">${escapeHtml(formatDisplayDate(ticket.created_at))}</td></tr>
          <tr><td style="padding: 8px 12px;"><strong>TAT Target:</strong></td><td style="padding: 8px 12px;">${escapeHtml(tatLabel)}</td></tr>
          ${dueLabel ? `<tr><td style="padding: 8px 12px;"><strong>Due / Breached:</strong></td><td style="padding: 8px 12px;">${escapeHtml(dueLabel)}</td></tr>` : ''}
        </table>
        ${extraNote ? `<p style="color: #475569; font-size: 14px;">${escapeHtml(extraNote)}</p>` : ''}
        <div style="text-align: center; margin-top: 24px;">
          <a href="${escapeHtml(appUrl)}" style="background-color: ${accentColor}; color: #ffffff; padding: 11px 24px; text-decoration: none; border-radius: 6px; font-weight: 600; display: inline-block;">Open IT Ticket Hub</a>
        </div>
      </div>
      <div style="background-color: #f8fafc; padding: 12px; text-align: center; border-top: 1px solid #e2e8f0; font-size: 12px; color: #64748b;">
        IT Ticket Hub - Automated SLA &amp; Escalation System
      </div>
    </div>
  `;
}

// Attach to Apps Script Time-Driven Trigger (e.g., every 10 minutes)
function checkTicketSlaAndEscalations() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    return { success: false, message: 'Another SLA check is already running.' };
  }

  try {
    const cfg = getConfig();
    const categories = callSupabase('category?order=sort_order.asc,id.asc');
    if (!Array.isArray(categories) || categories.length === 0) {
      return { success: true, checked: 0, firstResponseSent: 0, resolutionSent: 0, escalationSent: 0, message: 'No categories configured.' };
    }

    const catMap = {};
    categories.forEach(function(c) {
      if (c.category_name) catMap[String(c.category_name).trim().toLowerCase()] = c;
    });

    const openTickets = callSupabase('tickets?status=not.in.(Resolved,Closed)&order=created_at.asc');
    if (!Array.isArray(openTickets)) {
      return { success: true, checked: 0, firstResponseSent: 0, resolutionSent: 0, escalationSent: 0 };
    }

    const now = new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const timeString = formatLogTimestamp(now);
    let firstResponseSent = 0;
    let resolutionSent = 0;
    let escalationSent = 0;

    openTickets.forEach(function(ticket) {
      const rawCat = String(ticket.category || '').trim() || String(ticket.subject || '').split(' - ')[0].trim();
      const cat = catMap[rawCat.toLowerCase()];
      if (!cat) return;

      const createdMs = new Date(ticket.created_at).getTime();
      if (isNaN(createdMs)) return;

      const patch = {};
      const logAdds = [];

      // 1. First Response TAT Breach (ticket still 'New' and not responded yet)
      if (ticket.status === 'New' && !ticket.first_responded_at && !ticket.first_response_breach_sent_at && cat.first_response_emails) {
        const dueMs = ticket.first_response_due_at
          ? new Date(ticket.first_response_due_at).getTime()
          : createdMs + (Number(cat.first_response_tat_minutes) || 0) * 60000;
        if (!isNaN(dueMs) && nowMs >= dueMs && (Number(cat.first_response_tat_minutes) || 0) > 0) {
          const html = buildSlaEmailHtml(
            'First Response TAT Breached',
            '#f59e0b',
            'This ticket has not been acknowledged (status is still New) within the First Response TAT. Please review immediately.',
            ticket,
            cat.category_name,
            cat.first_response_tat,
            formatDisplayDate(new Date(dueMs).toISOString()),
            '',
            cfg.appUrl
          );
          if (sendBulkEmail(cat.first_response_emails, `[SLA ALERT - First Response] Ticket #${ticket.id} (${cat.category_name})`, html)) {
            patch.first_response_breach_sent_at = nowIso;
            logAdds.push(`[${timeString}] [System]: First Response TAT breached (${cat.first_response_tat}). Alert emailed.`);
            firstResponseSent++;
          }
        }
      }

      // 2. Resolution TAT Breach (not yet Resolved/Closed past Resolution TAT)
      if (!ticket.resolution_breach_sent_at && cat.resolution_emails) {
        const dueMs = ticket.resolution_due_at
          ? new Date(ticket.resolution_due_at).getTime()
          : createdMs + (Number(cat.resolution_tat_minutes) || 0) * 60000;
        if (!isNaN(dueMs) && nowMs >= dueMs && (Number(cat.resolution_tat_minutes) || 0) > 0) {
          const delayHrs = Number(cat.escalation_delay_hours) || 24;
          const html = buildSlaEmailHtml(
            'Resolution TAT Expired',
            '#ea580c',
            'The Resolution TAT for the ticket below has expired and the ticket is still unresolved. Please resolve it on priority.',
            ticket,
            cat.category_name,
            cat.resolution_tat,
            formatDisplayDate(new Date(dueMs).toISOString()),
            `If this ticket remains open for ${delayHrs} hours after this alert, it will automatically escalate.`,
            cfg.appUrl
          );
          if (sendBulkEmail(cat.resolution_emails, `[TAT EXPIRED] Ticket #${ticket.id} - ${ticket.subject}`, html)) {
            patch.resolution_breach_sent_at = nowIso;
            logAdds.push(`[${timeString}] [System]: Resolution TAT expired (${cat.resolution_tat}). Alert emailed.`);
            resolutionSent++;
          }
        }
      }

      // 3. Escalation (+24h after Resolution breach email was sent)
      if (ticket.resolution_breach_sent_at && !ticket.escalation_sent_at && cat.escalation_emails) {
        const breachMs = new Date(ticket.resolution_breach_sent_at).getTime();
        const delayHrs = Number(cat.escalation_delay_hours) || 24;
        const escalateAtMs = breachMs + delayHrs * 3600000;
        if (!isNaN(breachMs) && nowMs >= escalateAtMs) {
          const html = buildSlaEmailHtml(
            'SLA Escalation - Ticket Still Open',
            '#dc2626',
            `This ticket remains unresolved ${delayHrs} hours after the Resolution TAT breach alert was sent and is now escalated for immediate attention.`,
            ticket,
            cat.category_name,
            cat.resolution_tat,
            `TAT Alert Sent: ${formatDisplayDate(ticket.resolution_breach_sent_at)}`,
            '',
            cfg.appUrl
          );
          if (sendBulkEmail(cat.escalation_emails, `[ESCALATION] Ticket #${ticket.id} Open ${delayHrs}h Past TAT`, html)) {
            patch.escalation_sent_at = nowIso;
            logAdds.push(`[${timeString}] [System]: Ticket escalated after ${delayHrs}h post-Resolution TAT breach.`);
            escalationSent++;
          }
        }
      }

      if (Object.keys(patch).length > 0) {
        const existingLog = ticket.logs ? String(ticket.logs) : '';
        patch.logs = existingLog ? (existingLog + '\n' + logAdds.join('\n')) : logAdds.join('\n');
        try {
          callSupabase(`tickets?id=eq.${encodeURIComponent(ticket.id)}`, 'PATCH', patch);
        } catch (err) {
          console.error('Failed to stamp SLA alert on ' + ticket.id + ': ' + err.message);
        }
      }
    });

    return {
      success: true,
      checked: openTickets.length,
      firstResponseSent: firstResponseSent,
      resolutionSent: resolutionSent,
      escalationSent: escalationSent,
      message: `Checked ${openTickets.length} open ticket(s). Alerts sent — First Response: ${firstResponseSent}, Resolution: ${resolutionSent}, Escalation: ${escalationSent}.`
    };
  } catch (err) {
    console.error('checkTicketSlaAndEscalations error: ' + err);
    return { success: false, message: err.message };
  } finally {
    lock.releaseLock();
  }
}

// ==========================================
// DAILY PENDING (> 7 DAYS) EXECUTIVE EMAIL REPORT
// ==========================================
function formatReportDateShort(isoString) {
  if (!isoString) return '-';
  const d = new Date(isoString);
  if (isNaN(d.getTime())) return String(isoString);
  const tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  return Utilities.formatDate(d, tz, 'dd MMM yyyy, HH:mm');
}

function formatAgeDuration(createdIso, nowMs) {
  const createdMs = new Date(createdIso).getTime();
  if (isNaN(createdMs)) return { label: '-', days: 0, ms: 0 };
  const diffMs = Math.max(0, nowMs - createdMs);
  const totalMinutes = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  let label;
  if (days > 0) label = `${days}d ${hours}h`;
  else if (hours > 0) label = `${hours}h ${mins}m`;
  else label = `${Math.max(1, mins)}m`;
  return { label: label, days: days, ms: diffMs };
}

function getDailyReportRecipients(cfg) {
  const custom = cfg && cfg.dailyReportEmails ? normalizeEmailList(cfg.dailyReportEmails) : null;
  if (custom && custom.ok && custom.list.length > 0) {
    return custom.list;
  }
  return [DEFAULT_DAILY_REPORT_EMAIL];
}

function renderDailyReportStatusPill(status) {
  const s = String(status || '').toLowerCase();
  let bg = '#e2e8f0', fg = '#334155';
  if (s.includes('reopened')) { bg = '#fee2e2'; fg = '#b91c1c'; }
  else if (s.includes('new')) { bg = '#dbeafe'; fg = '#1d4ed8'; }
  else if (s.includes('progress')) { bg = '#fef3c7'; fg = '#b45309'; }
  else if (s.includes('pending')) { bg = '#ffedd5'; fg = '#c2410c'; }
  else if (s.includes('resolved')) { bg = '#dcfce7'; fg = '#15803d'; }
  return `<span style="display:inline-block;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;background:${bg};color:${fg};white-space:nowrap;">${escapeHtml(status || 'Unknown')}</span>`;
}

function renderDailyReportPriorityPill(priority) {
  const p = String(priority || '').toLowerCase();
  let dot = '#10b981', fg = '#047857';
  if (p === 'high') { dot = '#ef4444'; fg = '#b91c1c'; }
  else if (p === 'medium') { dot = '#f59e0b'; fg = '#b45309'; }
  return `<span style="font-size:12px;font-weight:700;color:${fg};white-space:nowrap;"><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${dot};margin-right:5px;vertical-align:middle;"></span>${escapeHtml(priority || 'Medium')}</span>`;
}

function renderDailyTicketRows(tickets, nowMs, highlightOverdue) {
  return tickets.map(function(t, idx) {
    const rowBg = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
    const age = formatAgeDuration(t.created_at, nowMs);
    const ageBg = highlightOverdue ? '#fee2e2' : '#fef3c7';
    const ageColor = highlightOverdue ? '#b91c1c' : '#92400e';
    const issueTitle = t.category
      ? `${t.category}${t.subcategory ? ' — ' + t.subcategory : ''}`
      : (t.subject || 'IT Issue');
    return `
      <tr style="background:${rowBg};">
        <td style="padding:11px 12px;border-bottom:1px solid #e2e8f0;font-family:Consolas,Menlo,monospace;font-size:12px;font-weight:700;color:#0f172a;white-space:nowrap;">#${escapeHtml(t.id)}</td>
        <td style="padding:11px 12px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#1e293b;">
          <div style="font-weight:600;">${escapeHtml(issueTitle)}</div>
          <div style="font-size:11px;color:#64748b;margin-top:2px;">Updated: ${escapeHtml(formatReportDateShort(t.updated_at || t.created_at))}</div>
        </td>
        <td style="padding:11px 12px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#334155;">${escapeHtml(t.user_id || '-')}</td>
        <td style="padding:11px 12px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#475569;white-space:nowrap;">${escapeHtml(formatReportDateShort(t.created_at))}</td>
        <td style="padding:11px 12px;border-bottom:1px solid #e2e8f0;white-space:nowrap;">
          <span style="display:inline-block;padding:3px 9px;border-radius:6px;font-size:11px;font-weight:700;background:${ageBg};color:${ageColor};">${escapeHtml(age.label)}</span>
        </td>
        <td style="padding:11px 12px;border-bottom:1px solid #e2e8f0;">${renderDailyReportPriorityPill(t.priority)}</td>
        <td style="padding:11px 12px;border-bottom:1px solid #e2e8f0;">${renderDailyReportStatusPill(t.status)}</td>
      </tr>`;
  }).join('');
}

function renderDailyTicketTable(tickets, nowMs, highlightOverdue) {
  return `
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
      <thead>
        <tr style="background:#0f172a;color:#e2e8f0;text-align:left;">
          <th style="padding:10px 12px;font-size:11px;letter-spacing:0.06em;text-transform:uppercase;">Ticket</th>
          <th style="padding:10px 12px;font-size:11px;letter-spacing:0.06em;text-transform:uppercase;">Pending Issue</th>
          <th style="padding:10px 12px;font-size:11px;letter-spacing:0.06em;text-transform:uppercase;">User</th>
          <th style="padding:10px 12px;font-size:11px;letter-spacing:0.06em;text-transform:uppercase;">Created Date</th>
          <th style="padding:10px 12px;font-size:11px;letter-spacing:0.06em;text-transform:uppercase;">Pending Since</th>
          <th style="padding:10px 12px;font-size:11px;letter-spacing:0.06em;text-transform:uppercase;">Priority</th>
          <th style="padding:10px 12px;font-size:11px;letter-spacing:0.06em;text-transform:uppercase;">Status</th>
        </tr>
      </thead>
      <tbody>
        ${renderDailyTicketRows(tickets, nowMs, highlightOverdue)}
      </tbody>
    </table>`;
}

function buildDailyPendingReportHtml(stats, overdueTickets, recentOpenTickets, now, appUrl) {
  const tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  const reportTimeStr = Utilities.formatDate(now, tz, 'dd MMM yyyy, hh:mm a');
  const nowMs = now.getTime();
  const hasOverdue = overdueTickets.length > 0;
  const hasRecentOpen = recentOpenTickets.length > 0;

  const badgeBg = hasOverdue ? '#dc2626' : (hasRecentOpen ? '#d97706' : '#059669');
  const badgeText = hasOverdue
    ? `ACTION REQUIRED · ${overdueTickets.length} OVERDUE > 7 DAYS`
    : (hasRecentOpen ? `NO >7D OVERDUE · ${recentOpenTickets.length} OPEN (< 7 DAYS)` : 'ALL CLEAR · ZERO PENDING TICKETS');

  const calloutHtml = hasOverdue
    ? (function() {
        const oldest = overdueTickets[0];
        const age = formatAgeDuration(oldest.created_at, nowMs);
        return `
          <div style="background:#fef2f2;border:1px solid #fecaca;border-left:5px solid #dc2626;border-radius:10px;padding:14px 18px;margin:20px 0;">
            <div style="font-size:12px;font-weight:700;color:#991b1b;text-transform:uppercase;letter-spacing:0.05em;">Attention Needed — Oldest Pending Ticket</div>
            <div style="font-size:14px;color:#7f1d1d;margin-top:4px;">
              <strong>#${escapeHtml(oldest.id)}</strong> (${escapeHtml(oldest.subject || 'IT Issue')}) raised by <strong>${escapeHtml(oldest.user_id)}</strong> on <strong>${escapeHtml(formatReportDateShort(oldest.created_at))}</strong> has been pending for <strong>${escapeHtml(age.label)}</strong>.
            </div>
          </div>`;
      })()
    : `
      <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-left:5px solid #059669;border-radius:10px;padding:14px 18px;margin:20px 0;">
        <div style="font-size:13px;font-weight:700;color:#065f46;text-transform:uppercase;letter-spacing:0.04em;">All Clear — Zero Tickets Pending &gt; 7 Days</div>
        <div style="font-size:13px;color:#047857;margin-top:4px;">
          ${hasRecentOpen
            ? `No ticket has exceeded 1 week. Below is the complete report of ${recentOpenTickets.length} open ticket(s) currently within 7 days, along with their exact created dates and pending duration.`
            : 'There are currently zero open or pending tickets in the entire IT Ticket Hub. Every ticket is Resolved or Closed.'}
        </div>
      </div>`;

  const overdueSection = hasOverdue
    ? `
      <div style="margin-top:24px;">
        <h3 style="margin:0 0 10px 0;font-size:15px;color:#991b1b;">Tickets Pending More Than 1 Week (&gt; 7 Days) — ${overdueTickets.length}</h3>
        ${renderDailyTicketTable(overdueTickets, nowMs, true)}
      </div>`
    : '';

  const recentSection = hasRecentOpen
    ? `
      <div style="margin-top:24px;">
        <h3 style="margin:0 0 10px 0;font-size:15px;color:#0f172a;">Other Active / Pending Tickets (&le; 7 Days) — ${recentOpenTickets.length}</h3>
        ${renderDailyTicketTable(recentOpenTickets, nowMs, false)}
      </div>`
    : (!hasOverdue ? `
      <div style="margin-top:22px;padding:24px;text-align:center;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:10px;">
        <div style="font-size:16px;font-weight:700;color:#059669;">100% Queue Cleared</div>
        <div style="font-size:13px;color:#64748b;margin-top:4px;">Koi bhi ticket pending nahi hai as of ${escapeHtml(reportTimeStr)}.</div>
      </div>` : '');

  const presUrl = String(appUrl || DEFAULT_APP_URL).replace(/\/+$/, '') + '/presentation.html';
  const statusCounts = stats.statusCounts;

  return `
  <!DOCTYPE html>
  <html lang="en">
  <body style="margin:0;padding:0;background:#eef2f7;font-family:'Segoe UI',Arial,sans-serif;color:#1e293b;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef2f7;padding:26px 12px;">
      <tr>
        <td align="center">
          <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:780px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #cbd5e1;">
            <!-- Top Accent Bar -->
            <tr>
              <td style="height:5px;background:linear-gradient(90deg,#22d3ee,#6366f1,#a855f7);background-color:#4f46e5;"></td>
            </tr>
            <!-- Hero Header -->
            <tr>
              <td style="background:#0b1224;padding:28px 30px;color:#f8fafc;">
                <table width="100%" cellpadding="0" cellspacing="0" border="0">
                  <tr>
                    <td>
                      <div style="font-family:Consolas,Menlo,monospace;font-size:11px;letter-spacing:0.14em;color:#22d3ee;text-transform:uppercase;">IT Ticket Hub &middot; Daily Executive Report</div>
                      <h1 style="margin:6px 0 4px 0;font-size:24px;color:#ffffff;font-weight:700;">Pending Issues &amp; Aging Digest</h1>
                      <div style="font-size:12px;color:#94a3b8;">Generated on ${escapeHtml(reportTimeStr)} (${escapeHtml(tz)})</div>
                    </td>
                    <td align="right" valign="top">
                      <span style="display:inline-block;padding:7px 14px;border-radius:999px;background:${badgeBg};color:#ffffff;font-size:11px;font-weight:700;letter-spacing:0.05em;">${escapeHtml(badgeText)}</span>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>

            <!-- Body -->
            <tr>
              <td style="padding:26px 30px;">
                <!-- KPI Cards -->
                <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;border-spacing:10px 0;margin:0 -10px;">
                  <tr>
                    <td width="25%" style="background:#f8fafc;border:1px solid #e2e8f0;border-top:3px solid #6366f1;border-radius:10px;padding:14px;text-align:center;">
                      <div style="font-size:10px;font-weight:700;text-transform:uppercase;color:#64748b;letter-spacing:0.06em;">Total Tickets</div>
                      <div style="font-size:26px;font-weight:800;color:#0f172a;margin-top:4px;">${stats.total}</div>
                    </td>
                    <td width="25%" style="background:#f8fafc;border:1px solid #e2e8f0;border-top:3px solid #f59e0b;border-radius:10px;padding:14px;text-align:center;">
                      <div style="font-size:10px;font-weight:700;text-transform:uppercase;color:#64748b;letter-spacing:0.06em;">Open / Pending</div>
                      <div style="font-size:26px;font-weight:800;color:#b45309;margin-top:4px;">${stats.open}</div>
                    </td>
                    <td width="25%" style="background:${hasOverdue ? '#fef2f2' : '#ecfdf5'};border:1px solid ${hasOverdue ? '#fecaca' : '#a7f3d0'};border-top:3px solid ${hasOverdue ? '#dc2626' : '#059669'};border-radius:10px;padding:14px;text-align:center;">
                      <div style="font-size:10px;font-weight:700;text-transform:uppercase;color:${hasOverdue ? '#991b1b' : '#065f46'};letter-spacing:0.06em;">Pending &gt; 7 Days</div>
                      <div style="font-size:26px;font-weight:800;color:${hasOverdue ? '#dc2626' : '#059669'};margin-top:4px;">${overdueTickets.length}</div>
                    </td>
                    <td width="25%" style="background:#f8fafc;border:1px solid #e2e8f0;border-top:3px solid #10b981;border-radius:10px;padding:14px;text-align:center;">
                      <div style="font-size:10px;font-weight:700;text-transform:uppercase;color:#64748b;letter-spacing:0.06em;">Resolution Rate</div>
                      <div style="font-size:26px;font-weight:800;color:#059669;margin-top:4px;">${stats.resolutionRate}%</div>
                    </td>
                  </tr>
                </table>

                ${calloutHtml}
                ${overdueSection}
                ${recentSection}

                <!-- Full Status Breakdown -->
                <div style="margin-top:26px;padding:16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;">
                  <div style="font-size:11px;font-weight:700;color:#475569;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:10px;">Complete Ticket Status Breakdown</div>
                  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="text-align:center;font-size:12px;">
                    <tr>
                      <td style="padding:6px;"><div style="color:#1d4ed8;font-weight:800;font-size:17px;">${statusCounts.New}</div><div style="color:#64748b;font-size:10px;text-transform:uppercase;">New</div></td>
                      <td style="padding:6px;"><div style="color:#b45309;font-weight:800;font-size:17px;">${statusCounts['In Progress']}</div><div style="color:#64748b;font-size:10px;text-transform:uppercase;">In Progress</div></td>
                      <td style="padding:6px;"><div style="color:#c2410c;font-weight:800;font-size:17px;">${statusCounts.Pending}</div><div style="color:#64748b;font-size:10px;text-transform:uppercase;">Pending</div></td>
                      <td style="padding:6px;"><div style="color:#dc2626;font-weight:800;font-size:17px;">${statusCounts.Reopened}</div><div style="color:#64748b;font-size:10px;text-transform:uppercase;">Reopened</div></td>
                      <td style="padding:6px;"><div style="color:#15803d;font-weight:800;font-size:17px;">${statusCounts.Resolved}</div><div style="color:#64748b;font-size:10px;text-transform:uppercase;">Resolved</div></td>
                      <td style="padding:6px;"><div style="color:#475569;font-weight:800;font-size:17px;">${statusCounts.Closed}</div><div style="color:#64748b;font-size:10px;text-transform:uppercase;">Closed</div></td>
                      <td style="padding:6px;border-left:1px solid #cbd5e1;"><div style="color:#6366f1;font-weight:800;font-size:17px;">${stats.avgRating}</div><div style="color:#64748b;font-size:10px;text-transform:uppercase;">Avg Rating</div></td>
                    </tr>
                  </table>
                </div>

                <!-- CTAs -->
                <div style="text-align:center;margin-top:26px;">
                  <a href="${escapeHtml(presUrl)}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:700;font-size:13px;margin:4px;">Open Live Presentation Slide</a>
                  <a href="${escapeHtml(appUrl)}" style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:700;font-size:13px;margin:4px;">Manage Tickets</a>
                </div>
              </td>
            </tr>

            <!-- Footer -->
            <tr>
              <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:16px 30px;text-align:center;font-size:11px;color:#64748b;">
                Automated Daily Circulation &middot; IT Ticket Hub &middot; Sent even when 0 tickets are pending &gt; 7 days so full status is always visible.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
  </html>`;
}

// Attach to Apps Script Time-Driven Trigger (Day timer -> Every morning e.g. 9am-10am)
function sendDailyOverduePendingReport() {
  const cfg = getConfig();
  const recipients = getDailyReportRecipients(cfg);
  if (!recipients || recipients.length === 0) {
    return { success: false, message: 'No report recipients configured.' };
  }

  const allTickets = fetchAllSupabaseRows('tickets?order=created_at.asc');
  const now = new Date();
  const nowMs = now.getTime();
  const weekMs = OVERDUE_PENDING_DAYS * 24 * 60 * 60 * 1000;

  const statusCounts = { New: 0, 'In Progress': 0, Pending: 0, Reopened: 0, Resolved: 0, Closed: 0 };
  const overdueTickets = [];
  const recentOpenTickets = [];
  let ratingSum = 0, ratingCount = 0;

  allTickets.forEach(function(t) {
    const st = String(t.status || 'New');
    if (statusCounts[st] !== undefined) statusCounts[st]++;

    const r = parseInt(t.rating, 10);
    if (!isNaN(r) && r > 0) {
      ratingSum += r;
      ratingCount++;
    }

    if (st !== 'Resolved' && st !== 'Closed') {
      const createdMs = new Date(t.created_at).getTime();
      const ageMs = isNaN(createdMs) ? 0 : Math.max(0, nowMs - createdMs);
      if (ageMs >= weekMs) overdueTickets.push(t);
      else recentOpenTickets.push(t);
    }
  });

  // Sort oldest first
  const byOldest = function(a, b) {
    return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
  };
  overdueTickets.sort(byOldest);
  recentOpenTickets.sort(byOldest);

  const total = allTickets.length;
  const open = overdueTickets.length + recentOpenTickets.length;
  const closedOrResolved = total - open;
  const stats = {
    total: total,
    open: open,
    overdue: overdueTickets.length,
    resolutionRate: total > 0 ? Math.round((closedOrResolved / total) * 100) : 100,
    avgRating: ratingCount > 0 ? (ratingSum / ratingCount).toFixed(1) : 'N/A',
    statusCounts: statusCounts
  };

  const tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  const dateLabel = Utilities.formatDate(now, tz, 'dd MMM yyyy');
  const subject = overdueTickets.length > 0
    ? `[IT Ticket Hub] Daily Alert: ${overdueTickets.length} Ticket(s) Pending > 7 Days (${dateLabel})`
    : `[IT Ticket Hub] Daily Report: No Tickets Pending > 7 Days (${dateLabel})`;

  const html = buildDailyPendingReportHtml(stats, overdueTickets, recentOpenTickets, now, cfg.appUrl);
  const sent = sendBulkEmail(recipients.join(', '), subject, html);
  if (!sent) {
    return { success: false, message: 'Failed to send daily report email. Check Apps Script logs.' };
  }

  return {
    success: true,
    recipients: recipients,
    totalTickets: total,
    openTickets: open,
    overdueCount: overdueTickets.length,
    message: `Daily report sent to ${recipients.join(', ')} — Total: ${total}, Open: ${open}, Pending > 7d: ${overdueTickets.length}.`
  };
}
