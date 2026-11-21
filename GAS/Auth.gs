/**
 * LabMana — GAS Auth & Rate Limiting (Auth.gs)
 * - Xác minh Firebase ID Token qua Identity Toolkit `accounts:lookup` (cache 5 phút theo SHA-256).
 * - Hỗ trợ cờ chuyển tiếp `REQUIRE_AUTH_FOR_DRIVE` ("false" | "true") và `AUTH_MODE` ("firebase" | "off").
 * - `ai_chat` LUÔN bắt buộc `id_token`.
 * - Giới hạn tần suất theo uid trên CacheService + khóa ngắn LockService, và trần ngày `DAILY_GEMINI_CAP`.
 */

const AUTH_TOKEN_CACHE_TTL_SEC_ = 300; // 5 phút
const RATE_LIMIT_WINDOW_SEC_ = 3600;   // 1 giờ

const RATE_LIMITS_ = Object.freeze({
  upload: 30,
  ai_chat: 60,
  create_report: 10,
  delete: 60
});

function sha256Hex_(input) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(input || ""), Utilities.Charset.UTF_8);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += (b < 16 ? "0" : "") + b.toString(16);
  }
  return hex;
}

function isJwtShape_(token) {
  if (typeof token !== "string") return false;
  const trimmed = token.trim();
  if (trimmed.length < 20 || trimmed.length > 4096) return false;
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed);
}

/**
 * Xác minh Firebase ID token và trả về `localId` (uid).
 * - Lỗi do token của client (hết hạn / sai chữ ký) -> UNAUTHORIZED.
 * - Lỗi do cấu hình máy chủ (API key bị chặn HTTP referrer 403, chưa bật Identity Toolkit API, thiếu FIREBASE_API_KEY, mạng) -> UPSTREAM.
 */
function verifyFirebaseToken_(idToken, cfg) {
  if (!isJwtShape_(idToken)) {
    throw AppError_(ERROR_CODES_.UNAUTHORIZED, "Phiên xác thực không hợp lệ. Vui lòng tải lại trang.");
  }
  const cleanToken = idToken.trim();
  const cache = CacheService.getScriptCache();
  const cacheKey = "auth:" + sha256Hex_(cleanToken);
  if (cache) {
    const cachedUid = cache.get(cacheKey);
    if (cachedUid) return cachedUid;
  }

  if (!cfg.firebaseApiKey || cfg.firebaseApiKey.indexOf("YOUR_") === 0 || cfg.firebaseApiKey.indexOf("DÁN_") === 0) {
    console.error("[LabMana GAS][Auth] Thiếu FIREBASE_API_KEY trong Script Properties.");
    throw AppError_(
      ERROR_CODES_.UPSTREAM,
      "Máy chủ chưa hoàn tất cấu hình xác thực Firebase. Quản trị viên hãy kiểm tra Script Properties.",
      { upstream_status: 500 }
    );
  }

  let resp;
  try {
    resp = UrlFetchApp.fetch(
      "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(cfg.firebaseApiKey),
      {
        method: "post",
        contentType: "application/json",
        payload: JSON.stringify({ idToken: cleanToken }),
        muteHttpExceptions: true
      }
    );
  } catch (fetchErr) {
    console.error("[LabMana GAS][Auth] Không kết nối được Identity Toolkit:", fetchErr);
    throw AppError_(
      ERROR_CODES_.UPSTREAM,
      "Không kết nối được dịch vụ xác thực. Vui lòng thử lại sau.",
      { upstream_status: 503 }
    );
  }

  const status = resp.getResponseCode();
  const rawBody = resp.getContentText() || "";
  let parsed = null;
  try { parsed = JSON.parse(rawBody); } catch (e) { parsed = null; }

  if (status === 200) {
    const uid = parsed && Array.isArray(parsed.users) && parsed.users[0] && parsed.users[0].localId
      ? String(parsed.users[0].localId).trim()
      : "";
    if (!uid) {
      throw AppError_(ERROR_CODES_.UNAUTHORIZED, "Không xác minh được phiên đăng nhập. Vui lòng tải lại trang.");
    }
    if (cache) {
      try { cache.put(cacheKey, uid, AUTH_TOKEN_CACHE_TTL_SEC_); } catch (e) { /* bỏ qua lỗi cache */ }
    }
    return uid;
  }

  const reason = String((parsed && parsed.error && parsed.error.message) || "");
  console.error("[LabMana GAS][Auth] accounts:lookup trả HTTP " + status + " | reason=" + reason);

  const isClientTokenError = status === 400 && (
    reason.indexOf("INVALID_ID_TOKEN") === 0 ||
    reason.indexOf("TOKEN_EXPIRED") === 0 ||
    reason.indexOf("USER_DISABLED") === 0 ||
    reason.indexOf("USER_NOT_FOUND") === 0 ||
    reason.indexOf("MISSING_ID_TOKEN") === 0 ||
    reason.indexOf("CREDENTIAL_TOO_OLD_LOGIN_AGAIN") === 0
  );

  if (isClientTokenError) {
    throw AppError_(ERROR_CODES_.UNAUTHORIZED, "Phiên đăng nhập đã hết hạn hoặc không hợp lệ. Vui lòng tải lại trang.");
  }

  throw AppError_(
    ERROR_CODES_.UPSTREAM,
    "Dịch vụ xác thực đang gián đoạn hoặc chưa cho phép gọi từ máy chủ Apps Script.",
    { upstream_status: status }
  );
}

/**
 * Hàm thuần tăng bộ đếm cửa sổ cố định trên bộ nhớ cache được truyền vào (dễ kiểm thử bằng Node).
 */
function incrementWindowCounter_(cacheStore, bucketKey, maxAllowed, ttlSec) {
  const currentRaw = cacheStore.get(bucketKey);
  const current = currentRaw ? Number(currentRaw) : 0;
  const safeCurrent = Number.isFinite(current) && current > 0 ? Math.floor(current) : 0;
  if (safeCurrent >= maxAllowed) {
    return { allowed: false, count: safeCurrent, limit: maxAllowed };
  }
  const next = safeCurrent + 1;
  cacheStore.put(bucketKey, String(next), ttlSec);
  return { allowed: true, count: next, limit: maxAllowed };
}

function enforceRateLimit_(uid, action, nowMs) {
  const limit = RATE_LIMITS_[action];
  if (!limit || !uid) return;

  const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
  const hourBucket = Math.floor(ts / (RATE_LIMIT_WINDOW_SEC_ * 1000));
  const key = "rl:" + action + ":" + uid + ":" + hourBucket;
  const cache = CacheService.getScriptCache();
  if (!cache) return;

  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    locked = lock.tryLock(5000);
    const check = incrementWindowCounter_(cache, key, limit, RATE_LIMIT_WINDOW_SEC_ + 120);
    if (!check.allowed) {
      throw AppError_(
        ERROR_CODES_.RATE_LIMITED,
        "Bạn đã vượt giới hạn số lần thao tác trong giờ. Vui lòng đợi ít phút rồi thử lại."
      );
    }
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (e) { /* ignore */ }
    }
  }
}

/**
 * Trần toàn cục số lượt gọi Gemini trong ngày (theo múi giờ Asia/Ho_Chi_Minh), lưu ở PropertiesService.
 */
function consumeDailyGeminiCap_(cfg, nowDate) {
  const cap = cfg.dailyGeminiCap;
  if (!(cap > 0)) return;

  const today = Utilities.formatDate(nowDate || new Date(), "Asia/Ho_Chi_Minh", "yyyy-MM-dd");
  const props = getScriptProps_();
  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    lock.waitLock(5000);
    locked = true;
  } catch (lockErr) {
    console.error("[LabMana GAS][Auth] Không lấy được khóa cho DAILY_GEMINI_CAP:", lockErr);
    throw AppError_(ERROR_CODES_.INTERNAL, "Hệ thống AI đang bận, vui lòng thử lại sau giây lát.");
  }

  try {
    const state = { date: today, count: 0 };
    const raw = props.getProperty("GEMINI_DAILY_USAGE");
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.date === today && Number.isFinite(Number(parsed.count))) {
          state.count = Math.max(0, Math.floor(Number(parsed.count)));
        }
      } catch (e) { /* reset nếu hỏng */ }
    }
    if (state.count >= cap) {
      throw AppError_(
        ERROR_CODES_.RATE_LIMITED,
        "Đã đạt giới hạn lượt gọi AI trong ngày của lớp học. Vui lòng thử lại vào ngày mai."
      );
    }
    state.count += 1;
    props.setProperty("GEMINI_DAILY_USAGE", JSON.stringify(state));
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (e) { /* ignore */ }
    }
  }
}

/**
 * Xác thực & áp giới hạn tần suất theo từng hành động.
 * Trả về `{ uid, authenticated }`.
 */
function authenticateAndRateLimit_(action, req, cfg, nowMs) {
  if (action === "ping") {
    return { uid: "", authenticated: false };
  }

  const rawToken = req && typeof req.id_token === "string" ? req.id_token.trim() : "";
  const isAi = action === "ai_chat";
  const mustHaveToken = isAi || (cfg.requireAuthForDrive && cfg.authMode !== "off");

  if (mustHaveToken && !rawToken) {
    throw AppError_(
      ERROR_CODES_.UNAUTHORIZED,
      "Thiếu xác thực phiên làm việc. Vui lòng tải lại ứng dụng rồi thử lại."
    );
  }

  if (!rawToken) {
    return { uid: "", authenticated: false };
  }

  let uid = "";
  if (cfg.authMode === "off") {
    if (!isJwtShape_(rawToken)) {
      throw AppError_(ERROR_CODES_.UNAUTHORIZED, "Phiên xác thực không hợp lệ. Vui lòng tải lại trang.");
    }
    uid = "off_" + sha256Hex_(rawToken).slice(0, 24);
  } else if (!isAi && !cfg.requireAuthForDrive && !cfg.firebaseApiKey) {
    if (isJwtShape_(rawToken)) {
      uid = "trans_" + sha256Hex_(rawToken).slice(0, 24);
    }
  } else {
    uid = verifyFirebaseToken_(rawToken, cfg);
  }

  if (uid) {
    enforceRateLimit_(uid, action, nowMs);
  }
  return { uid: uid, authenticated: Boolean(uid) };
}
