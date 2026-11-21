/**
 * LabMana — GAS Config & Response Envelope (Config.gs)
 * Quản lý toàn bộ cấu hình qua Script Properties (không hard-code khóa/ID nhạy cảm)
 * và chuẩn hóa phong bì phản hồi JSON để không bao giờ lộ lỗi thô ra client.
 */

const BUILD_VERSION_ = "2026-11-22-t1";

const ERROR_CODES_ = Object.freeze({
  BAD_REQUEST: "BAD_REQUEST",
  UNAUTHORIZED: "UNAUTHORIZED",
  RATE_LIMITED: "RATE_LIMITED",
  TOO_LARGE: "TOO_LARGE",
  BAD_MIME: "BAD_MIME",
  NOT_FOUND: "NOT_FOUND",
  FORBIDDEN_FOLDER: "FORBIDDEN_FOLDER",
  UPSTREAM: "UPSTREAM",
  INTERNAL: "INTERNAL"
});

const DEFAULT_GEMINI_MODELS_ = Object.freeze([
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3-flash-preview",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite"
]);

const DEFAULT_MAX_UPLOAD_BYTES_ = 8388608; // 8 MB
const DEFAULT_DAILY_GEMINI_CAP_ = 500;

/**
 * Tạo đối tượng lỗi nghiệp vụ có kiểm soát.
 * Chỉ `userMessage` ở đây mới được phép trả ra client; mọi ngoại lệ khác đều bị ẩn thành INTERNAL.
 */
function AppError_(code, userMessage, extra) {
  const safeCode = ERROR_CODES_[code] || ERROR_CODES_.INTERNAL;
  const err = new Error(String(userMessage || "Yêu cầu không hợp lệ."));
  err.name = "AppError";
  err.isAppError = true;
  err.code = safeCode;
  err.userMessage = String(userMessage || "Yêu cầu không hợp lệ.");
  err.extra = extra && typeof extra === "object" ? extra : null;
  return err;
}

function getScriptProps_() {
  return PropertiesService.getScriptProperties();
}

function getConfig_() {
  const props = getScriptProps_();
  const raw = props ? props.getProperties() : {};

  const parsePositiveInt = (val, fallback) => {
    if (val === undefined || val === null || String(val).trim() === "") return fallback;
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };

  let geminiModels = DEFAULT_GEMINI_MODELS_.slice();
  const rawModels = String(raw.GEMINI_MODELS || "").trim();
  if (rawModels) {
    try {
      const parsed = JSON.parse(rawModels);
      if (Array.isArray(parsed)) {
        const cleaned = parsed.map(item => String(item || "").trim()).filter(Boolean);
        if (cleaned.length) geminiModels = cleaned;
      } else {
        console.error("[LabMana GAS] GEMINI_MODELS không phải mảng JSON; dùng danh sách mặc định.");
      }
    } catch (err) {
      console.error("[LabMana GAS] Không đọc được JSON của GEMINI_MODELS:", err);
    }
  }

  const rawAuthMode = String(raw.AUTH_MODE || "firebase").trim().toLowerCase();
  const authMode = rawAuthMode === "off" ? "off" : "firebase";
  const requireAuthForDrive = String(raw.REQUIRE_AUTH_FOR_DRIVE || "false").trim().toLowerCase() === "true";

  return {
    rootFolderId: String(raw.ROOT_FOLDER_ID || "").trim(),
    geminiApiKey: String(raw.GEMINI_API_KEY || "").trim(),
    firebaseApiKey: String(raw.FIREBASE_API_KEY || "").trim(),
    geminiModels: geminiModels,
    dailyGeminiCap: parsePositiveInt(raw.DAILY_GEMINI_CAP, DEFAULT_DAILY_GEMINI_CAP_),
    maxUploadBytes: parsePositiveInt(raw.MAX_UPLOAD_BYTES, DEFAULT_MAX_UPLOAD_BYTES_),
    requireAuthForDrive: requireAuthForDrive,
    authMode: authMode
  };
}

function requireRootFolderId_(cfg) {
  const active = cfg || getConfig_();
  if (!active.rootFolderId || active.rootFolderId.indexOf("DÁN_") === 0 || active.rootFolderId.indexOf("YOUR_") === 0) {
    console.error("[LabMana GAS] Chưa cấu hình ROOT_FOLDER_ID hợp lệ trong Script Properties.");
    throw AppError_(ERROR_CODES_.INTERNAL, "Máy chủ chưa cấu hình thư mục lưu trữ Google Drive.");
  }
  return active.rootFolderId;
}

/**
 * Chạy MỘT LẦN trong Apps Script Editor để khởi tạo khung Script Properties.
 * Không ghi đè các khóa đã được người dùng điền từ trước.
 */
function setupProperties() {
  const props = getScriptProps_();
  const existing = props.getProperties();
  const defaults = {
    ROOT_FOLDER_ID: "",
    GEMINI_API_KEY: "",
    FIREBASE_API_KEY: "",
    GEMINI_MODELS: JSON.stringify(DEFAULT_GEMINI_MODELS_),
    DAILY_GEMINI_CAP: String(DEFAULT_DAILY_GEMINI_CAP_),
    MAX_UPLOAD_BYTES: String(DEFAULT_MAX_UPLOAD_BYTES_),
    REQUIRE_AUTH_FOR_DRIVE: "false",
    AUTH_MODE: "firebase"
  };

  const toWrite = {};
  Object.keys(defaults).forEach(key => {
    if (!Object.prototype.hasOwnProperty.call(existing, key)) {
      toWrite[key] = defaults[key];
    }
  });
  if (Object.keys(toWrite).length) {
    props.setProperties(toWrite, false);
  }

  const after = props.getProperties();
  const missingSecrets = ["ROOT_FOLDER_ID", "GEMINI_API_KEY", "FIREBASE_API_KEY"]
    .filter(key => !String(after[key] || "").trim());

  console.info(
    "[LabMana GAS] setupProperties hoàn tất. Cần điền trong Project Settings -> Script Properties: " +
    (missingSecrets.length ? missingSecrets.join(", ") : "(đã điền đủ)")
  );
  return {
    initialized: Object.keys(toWrite),
    missing_required: missingSecrets
  };
}

/**
 * Chạy một lần trong Apps Script Editor để cấp quyền OAuth (Drive, Docs, UrlFetchApp).
 */
function authorizeAll() {
  const cfg = getConfig_();
  const token = ScriptApp.getOAuthToken();
  let folderName = "(chưa đặt ROOT_FOLDER_ID)";
  if (cfg.rootFolderId) {
    folderName = DriveApp.getFolderById(cfg.rootFolderId).getName();
  }
  return { ok: Boolean(token), folder: folderName, v: BUILD_VERSION_ };
}

function authorizeDrive() {
  return authorizeAll();
}

/**
 * Phong bì thành công: giữ ĐỦ các trường phẳng ở top-level để tương thích ngược
 * với client cũ (js/drive.js, js/tabs/settings.js), đồng thời trả kèm `data` và `v`.
 */
function okEnvelope_(data, flatExtras) {
  const payload = data && typeof data === "object" ? data : {};
  return Object.assign({}, payload, flatExtras || {}, {
    ok: true,
    data: payload,
    v: BUILD_VERSION_
  });
}

/**
 * Phong bì lỗi thống nhất: ghi chi tiết thật vào console.error trên server,
 * tuyệt đối không trả String(err) hay stack trace ra client.
 */
function errEnvelope_(err, contextLabel) {
  const tag = contextLabel ? "[LabMana GAS][" + contextLabel + "]" : "[LabMana GAS]";
  console.error(tag, err && err.stack ? err.stack : err);

  if (err && err.isAppError) {
    const errorObj = {
      code: ERROR_CODES_[err.code] || ERROR_CODES_.INTERNAL,
      message: String(err.userMessage || "Yêu cầu không hợp lệ.")
    };
    if (err.extra && typeof err.extra.upstream_status === "number") {
      errorObj.upstream_status = err.extra.upstream_status;
    }
    return {
      ok: false,
      error: errorObj,
      v: BUILD_VERSION_
    };
  }

  return {
    ok: false,
    error: {
      code: ERROR_CODES_.INTERNAL,
      message: "Máy chủ gặp lỗi nội bộ khi xử lý yêu cầu. Vui lòng thử lại sau."
    },
    v: BUILD_VERSION_
  };
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
