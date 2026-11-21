// Kiểm thử toàn diện logic GAS (T1) và tương thích ngược với client js/drive.js.
// Chạy trực tiếp bằng Node (không cần npm package ngoài): node tests/gas-logic.test.mjs

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GAS_DIR = path.join(ROOT, "GAS");

/**
 * Quét các khai báo mức cao nhất (depth ngoặc nhọn = 0) trong từng file .gs
 * để phát hiện trùng lặp function / const / let / var / class giữa các file trong cùng project GAS.
 */
function extractTopLevelDeclarations(source, fileName) {
  const decls = [];
  let cleaned = "";
  let i = 0;
  let mode = "code";
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1] || "";
    if (mode === "code") {
      if (ch === "/" && next === "/") { mode = "line_comment"; cleaned += "  "; i += 2; continue; }
      if (ch === "/" && next === "*") { mode = "block_comment"; cleaned += "  "; i += 2; continue; }
      if (ch === "'") { mode = "single"; cleaned += " "; i++; continue; }
      if (ch === "\"") { mode = "double"; cleaned += " "; i++; continue; }
      if (ch === "`") { mode = "template"; cleaned += " "; i++; continue; }
      cleaned += ch;
      i++;
    } else if (mode === "line_comment") {
      if (ch === "\n") { mode = "code"; cleaned += "\n"; } else cleaned += " ";
      i++;
    } else if (mode === "block_comment") {
      if (ch === "*" && next === "/") { mode = "code"; cleaned += "  "; i += 2; }
      else { cleaned += ch === "\n" ? "\n" : " "; i++; }
    } else if (mode === "single") {
      if (ch === "\\") { cleaned += "  "; i += 2; continue; }
      if (ch === "'") mode = "code";
      cleaned += ch === "\n" ? "\n" : " ";
      i++;
    } else if (mode === "double") {
      if (ch === "\\") { cleaned += "  "; i += 2; continue; }
      if (ch === "\"") mode = "code";
      cleaned += ch === "\n" ? "\n" : " ";
      i++;
    } else if (mode === "template") {
      if (ch === "\\") { cleaned += "  "; i += 2; continue; }
      if (ch === "`") mode = "code";
      cleaned += ch === "\n" ? "\n" : " ";
      i++;
    }
  }

  let depth = 0;
  const lines = cleaned.split(/\r?\n/);
  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const line = lines[lineNo];
    if (depth === 0) {
      const fnMatch = line.match(/^\s*function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/);
      if (fnMatch) decls.push({ name: fnMatch[1], kind: "function", file: fileName, line: lineNo + 1 });
      const varMatch = line.match(/^\s*(const|let|var|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/);
      if (varMatch) decls.push({ name: varMatch[2], kind: varMatch[1], file: fileName, line: lineNo + 1 });
    }
    for (const c of line) {
      if (c === "{") depth++;
      else if (c === "}") depth = Math.max(0, depth - 1);
    }
  }
  return decls;
}

function checkDuplicateDeclarations(fileEntries) {
  const seen = new Map();
  const duplicates = [];
  for (const { fileName, code } of fileEntries) {
    for (const d of extractTopLevelDeclarations(code, fileName)) {
      if (seen.has(d.name)) {
        const prev = seen.get(d.name);
        duplicates.push(`${d.name} (${prev.kind} tại ${prev.file}:${prev.line} trùng với ${d.kind} tại ${d.file}:${d.line})`);
      } else {
        seen.set(d.name, d);
      }
    }
  }
  if (duplicates.length) {
    throw new Error("Phát hiện khai báo toàn cục trùng lặp giữa các file GAS: " + duplicates.join("; "));
  }
  return seen;
}

function loadGasVm(initialProps = {}) {
  const gsFiles = fs.readdirSync(GAS_DIR).filter(f => f.endsWith(".gs")).sort();
  const entries = gsFiles.map(fileName => ({
    fileName,
    code: fs.readFileSync(path.join(GAS_DIR, fileName), "utf8")
  }));

  const declaredSymbols = checkDuplicateDeclarations(entries);

  const propsStore = new Map(Object.entries(initialProps));
  const cacheMap = new Map();
  const driveFolders = new Map();
  const driveFiles = new Map();
  const createdDocs = [];
  const fetchCalls = [];
  let lockActive = 0;
  let lockHistory = 0;
  let failWaitLock = false;
  let failSetSharing = false;
  let parentTraversalCount = 0;
  let fetchResponder = () => ({ status: 200, body: "{}" });

  const makeIter = arr => {
    let idx = 0;
    return { hasNext: () => idx < arr.length, next: () => arr[idx++] };
  };

  function createBlob(bytes, contentType, name) {
    const arr = Array.isArray(bytes) ? bytes : [...Buffer.from(bytes)];
    return {
      getBytes: () => arr,
      getContentType: () => contentType || "application/octet-stream",
      getName: () => name || "blob"
    };
  }

  function addFolder(id, name, parentId = null, trashed = false) {
    const folder = {
      id, name, parentId, trashed,
      getId: () => id,
      getName: () => name,
      isTrashed: () => folder.trashed,
      getParents: () => {
        parentTraversalCount++;
        return makeIter(folder.parentId ? [driveFolders.get(folder.parentId)].filter(Boolean) : []);
      },
      getFoldersByName: childName => makeIter([...driveFolders.values()].filter(f => f.parentId === id && f.name === childName)),
      createFolder: childName => addFolder("fld_" + (driveFolders.size + 1) + "_" + childName.slice(0, 10), childName, id, false),
      createFile: blob => addFile("file_" + String(driveFiles.size + 1).padStart(8, "0"), blob.getName(), id, blob, false)
    };
    driveFolders.set(id, folder);
    return folder;
  }

  function addFile(id, name, parentId, blob = null, trashed = false, throwOnGet = false) {
    const actualBlob = blob || createBlob([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70], "image/jpeg", name);
    const file = {
      id, name, parentId, trashed, throwOnGet, shared: false,
      getId: () => id,
      getName: () => name,
      isTrashed: () => file.trashed,
      setTrashed: v => { file.trashed = Boolean(v); },
      getBlob: () => actualBlob,
      moveTo: target => { file.parentId = target.getId(); },
      setSharing: () => {
        if (failSetSharing) throw new Error("Workspace policy blocks external link on secret-org.edu");
        file.shared = true;
      },
      getParents: () => {
        parentTraversalCount++;
        return makeIter(file.parentId ? [driveFolders.get(file.parentId)].filter(Boolean) : []);
      }
    };
    driveFiles.set(id, file);
    return file;
  }

  addFolder("root_labmana_12345", "LabMana Root", null, false);
  addFolder("outside_folder_99999", "Outside Folder", null, false);

  const textStyleStub = () => {
    const self = {
      setFontFamily: () => self, setFontSize: () => self, setBold: () => self,
      setLinkUrl: () => self, getText: () => "Mở ảnh trên Google Drive"
    };
    return self;
  };
  const paraStub = text => ({
    text, editAsText: textStyleStub, setAlignment: () => {},
    appendInlineImage: () => ({ getWidth: () => 160, getHeight: () => 120, setWidth: () => {}, setHeight: () => {} })
  });
  const makeCell = () => ({
    setBackgroundColor: () => {}, editAsText: textStyleStub,
    appendParagraph: t => paraStub(t),
    appendTable: rows => makeTable(rows)
  });
  const makeTable = rows => ({
    getRow: () => ({ getCell: () => makeCell(), getNumCells: () => (rows[0]?.length || 1) }),
    getNumRows: () => rows.length,
    setColumnWidth: () => {},
    appendTableRow: () => ({ appendTableCell: () => makeCell() })
  });
  const sandbox = {
    console: { info: () => {}, warn: () => {}, error: () => {}, log: () => {} },
    Date, Math, Number, String, Boolean, Array, Object, RegExp, JSON, Error, TypeError, encodeURIComponent,
    PropertiesService: {
      getScriptProperties: () => ({
        getProperties: () => Object.fromEntries(propsStore.entries()),
        getProperty: k => (propsStore.has(k) ? propsStore.get(k) : null),
        setProperty: (k, v) => { propsStore.set(k, String(v)); },
        setProperties: obj => { for (const [k, v] of Object.entries(obj)) propsStore.set(k, String(v)); }
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: k => (cacheMap.has(k) ? cacheMap.get(k).val : null),
        put: (k, v, ttl) => { cacheMap.set(k, { val: String(v), ttl }); }
      })
    },
    LockService: {
      getScriptLock: () => ({
        waitLock: () => { if (failWaitLock) throw new Error("Lock wait failed internal_trace_xyz"); lockActive++; lockHistory++; },
        tryLock: () => { if (failWaitLock) return false; lockActive++; lockHistory++; return true; },
        releaseLock: () => { lockActive = Math.max(0, lockActive - 1); }
      })
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: "SHA_256" },
      Charset: { UTF_8: "UTF_8" },
      computeDigest: (_alg, str) => [...crypto.createHash("sha256").update(String(str), "utf8").digest()],
      base64Decode: b64 => [...Buffer.from(String(b64), "base64")],
      newBlob: (bytes, mime, name) => createBlob(bytes, mime, name),
      formatDate: (d, tz, fmt) => {
        const shifted = new Date(d.getTime() + (tz === "Asia/Ho_Chi_Minh" || tz === "GMT+7" ? 7 * 3600000 : 0));
        const pad = n => String(n).padStart(2, "0");
        const Y = shifted.getUTCFullYear(), M = pad(shifted.getUTCMonth() + 1), D = pad(shifted.getUTCDate());
        const h = pad(shifted.getUTCHours()), m = pad(shifted.getUTCMinutes()), s = pad(shifted.getUTCSeconds());
        return fmt === "yyyy-MM-dd" ? `${Y}-${M}-${D}` : `${Y}${M}${D}_${h}${m}${s}`;
      }
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        fetchCalls.push({ url, opts });
        const r = fetchResponder(url, opts);
        if (r instanceof Error) throw r;
        const bodyBuf = r.bytes ? Buffer.from(r.bytes) : Buffer.from(String(r.body ?? "{}"), "utf8");
        return {
          getResponseCode: () => r.status ?? 200,
          getContentText: () => bodyBuf.toString("utf8"),
          getContent: () => [...bodyBuf]
        };
      }
    },
    DriveApp: {
      Access: { ANYONE_WITH_LINK: "ANYONE_WITH_LINK" },
      Permission: { VIEW: "VIEW" },
      getFolderById: id => {
        const f = driveFolders.get(id);
        if (!f) throw new Error("Drive folder not found secret_folder_trace_" + id);
        return f;
      },
      getFileById: id => {
        const f = driveFiles.get(id);
        if (!f || f.throwOnGet) throw new Error("Drive file inaccessible SECRET_RAW_ERR_" + id);
        return f;
      }
    },
    DocumentApp: {
      HorizontalAlignment: { CENTER: "CENTER" },
      create: title => {
        const docId = "doc_" + String(createdDocs.length + 1).padStart(8, "0");
        addFile(docId, title, "root_labmana_12345");
        const body = {
          clear: () => {}, setPageWidth: () => body, setPageHeight: () => body,
          setMarginTop: () => body, setMarginBottom: () => body, setMarginLeft: () => body, setMarginRight: () => body,
          appendParagraph: t => paraStub(t), appendTable: rows => makeTable(rows)
        };
        const doc = { getId: () => docId, getName: () => title, getUrl: () => `https://docs.google.com/document/d/${docId}/edit`, getBody: () => body, saveAndClose: () => {} };
        createdDocs.push(doc);
        return doc;
      }
    },
    ContentService: {
      MimeType: { JSON: "application/json" },
      createTextOutput: txt => ({ _kind: "json", text: txt, setMimeType() { return this; } })
    },
    HtmlService: {
      createHtmlOutput: html => ({ _kind: "html", html: String(html) })
    },
    ScriptApp: { getOAuthToken: () => "mock_oauth_token" }
  };

  const context = vm.createContext(sandbox);
  for (const { fileName, code } of entries) {
    vm.runInContext(code, context, { filename: fileName });
  }

  const post = obj => JSON.parse(context.doPost({ postData: { contents: typeof obj === "string" ? obj : JSON.stringify(obj) } }).text);
  const get = params => context.doGet({ parameter: params });

  return {
    gsFiles, declaredSymbols, context, post, get,
    propsStore, cacheMap, driveFolders, driveFiles, fetchCalls,
    addFolder, addFile, createBlob,
    getStats: () => ({ lockActive, lockHistory, parentTraversalCount }),
    resetParentTraversalCount: () => { parentTraversalCount = 0; },
    setFailWaitLock: v => { failWaitLock = Boolean(v); },
    setFailSetSharing: v => { failSetSharing = Boolean(v); },
    setFetchResponder: fn => { fetchResponder = fn; }
  };
}
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}\n        ${err.stack || err.message}`);
  }
}

const VALID_JWT = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VyX2lkIjoidWlkX3N0dWRlbnRfMDEifQ.c2lnbmF0dXJlX3BhcnRfMTIzNDU2";
const TINY_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]).toString("base64");

function defaultProps(overrides = {}) {
  return {
    ROOT_FOLDER_ID: "root_labmana_12345",
    GEMINI_API_KEY: "AIzaSy_SERVER_ONLY_GEMINI_SECRET_999",
    FIREBASE_API_KEY: "AIzaSy_FIREBASE_WEB_KEY_111",
    GEMINI_MODELS: JSON.stringify([
      "gemini-3.8-flash",
      "gemini-3.6-flash",
      "gemini-3-flash-preview",
      "gemini-3.1-flash-lite",
      "gemini-3.5-flash-lite"
    ]),
    DAILY_GEMINI_CAP: "500",
    MAX_UPLOAD_BYTES: "8388608",
    REQUIRE_AUTH_FOR_DRIVE: "false",
    AUTH_MODE: "firebase",
    ...overrides
  };
}

await test("1. Nạp toàn bộ GAS/*.gs vào cùng vm context và bắt lỗi trùng khai báo hàm/const", () => {
  const gas = loadGasVm(defaultProps());
  assert.deepEqual(gas.gsFiles, [
    "AiProxy.gs", "Auth.gs", "Config.gs", "Drive.gs", "MathRender.gs", "Report.gs", "Router.gs"
  ]);
  assert.ok(!fs.existsSync(path.join(GAS_DIR, "code.gs")), "code.gs cũ phải được xóa hẳn");
  assert.ok(gas.declaredSymbols.has("doPost") && gas.declaredSymbols.has("doGet"));

  assert.throws(() => checkDuplicateDeclarations([
    { fileName: "A.gs", code: "const DUP_X_ = 1;\nfunction foo_() { return 1; }" },
    { fileName: "B.gs", code: "function foo_() { return 2; }" }
  ]), /Phát hiện khai báo toàn cục trùng lặp.*foo_/);

  assert.throws(() => checkDuplicateDeclarations([
    { fileName: "A.gs", code: "const SHARED_CONST_ = 1;" },
    { fileName: "B.gs", code: "const SHARED_CONST_ = 2;" }
  ]), /SHARED_CONST_/);
});

await test("2. setupProperties() điền đúng mặc định (8 MB, 5 model, cap 500) và không ghi đè khóa cũ", () => {
  const gas = loadGasVm({ GEMINI_API_KEY: "EXISTING_SECRET" });
  const res = gas.context.setupProperties();
  assert.equal(gas.propsStore.get("GEMINI_API_KEY"), "EXISTING_SECRET");
  assert.equal(gas.propsStore.get("MAX_UPLOAD_BYTES"), "8388608");
  assert.equal(gas.propsStore.get("DAILY_GEMINI_CAP"), "500");
  assert.equal(gas.propsStore.get("REQUIRE_AUTH_FOR_DRIVE"), "false");
  assert.equal(gas.propsStore.get("AUTH_MODE"), "firebase");
  assert.deepEqual(JSON.parse(gas.propsStore.get("GEMINI_MODELS")), [
    "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3-flash-preview", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"
  ]);
  assert.ok(res.missing_required.includes("ROOT_FOLDER_ID"));
  assert.ok(!res.missing_required.includes("GEMINI_API_KEY"));
});

await test("3. Router allowlist: cho phép ping, từ chối list_files và hành động lạ bằng BAD_REQUEST", () => {
  const gas = loadGasVm(defaultProps());
  const ping = gas.post({ action: "ping" });
  assert.equal(ping.ok, true);
  assert.equal(typeof ping.v, "string");
  assert.equal(typeof ping.build, "string");
  assert.equal(ping.data.status, "ok");

  const listFiles = gas.post({ action: "list_files" });
  assert.equal(listFiles.ok, false);
  assert.equal(listFiles.error.code, "BAD_REQUEST");

  const unknown = gas.post({ action: "exec_shell" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "BAD_REQUEST");

  const badJson = gas.post("{not-valid-json");
  assert.equal(badJson.ok, false);
  assert.equal(badJson.error.code, "BAD_REQUEST");
  assert.ok(!JSON.stringify(badJson).includes("SyntaxError"));
});

await test("4. Hàm thuần validateUploadInput_, sanitize_, validateFileId_ (8 MB, allowlist MIME, cắt meta)", () => {
  const gas = loadGasVm(defaultProps());
  const { validateUploadInput_, sanitize_, validateFileId_ } = gas.context;

  assert.throws(() => validateUploadInput_({ kind: "avatar", mime: "image/jpeg", base64: TINY_JPEG_B64 }, 8388608),
    err => err.code === "BAD_REQUEST");

  assert.throws(() => validateUploadInput_({ kind: "log", mime: "image/svg+xml", base64: TINY_JPEG_B64 }, 8388608),
    err => err.code === "BAD_MIME");

  const overB64 = Buffer.alloc(24, 7).toString("base64");
  assert.throws(() => validateUploadInput_({ kind: "plan", mime: "image/png", base64: overB64 }, 16),
    err => err.code === "TOO_LARGE");

  const longStr = "Bài thí nghiệm Hóa Vô Cơ ".repeat(15);
  const valid = validateUploadInput_({
    kind: "log",
    mime: "image/heic",
    base64: TINY_JPEG_B64,
    upload_id: "uuid-1234-abcd",
    meta: { expTitle: longStr, sectionName: longStr, stepLabel: "1.123456789012345678901234567890_extra", runName: longStr }
  }, 8388608);
  assert.equal(valid.meta.expTitle.length, 120);
  assert.equal(valid.meta.stepLabel.length, 32);
  assert.equal(sanitize_("Thí nghiệm 1: Muối <BaSO4>?").includes("<"), false);
  assert.ok(sanitize_("Định lượng kết tủa").length <= 60);

  assert.equal(validateFileId_("163F-EZ36tJ7qc9J9NTvIipvQWxOWEtJi"), "163F-EZ36tJ7qc9J9NTvIipvQWxOWEtJi");
  assert.throws(() => validateFileId_("short"), err => err.code === "BAD_REQUEST");
  assert.throws(() => validateFileId_("../etc/passwd_12345"), err => err.code === "BAD_REQUEST");
});
await test("5. Auth, REQUIRE_AUTH_FOR_DRIVE, AUTH_MODE, Rate Limit (CacheService giả) và DAILY_GEMINI_CAP", () => {
  const gas = loadGasVm(defaultProps({ DAILY_GEMINI_CAP: "2" }));
  gas.setFetchResponder(url => {
    if (url.includes("accounts:lookup")) {
      return { status: 200, body: JSON.stringify({ users: [{ localId: "user_anon_abc" }] }) };
    }
    return {
      status: 200,
      body: JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Chào bạn" }] } }] })
    };
  });

  // ai_chat LUÔN bắt buộc id_token dù REQUIRE_AUTH_FOR_DRIVE = "false"
  const noTokAi = gas.post({
    action: "ai_chat", model: "gemini-3.6-flash",
    contents: [{ role: "user", parts: [{ text: "Hỏi" }] }]
  });
  assert.equal(noTokAi.ok, false);
  assert.equal(noTokAi.error.code, "UNAUTHORIZED");

  // Có id_token -> gọi accounts:lookup lần 1, lần 2 dùng cache không gọi lại lookup
  const ai1 = gas.post({
    action: "ai_chat", id_token: VALID_JWT, model: "gemini-3.6-flash",
    contents: [{ role: "user", parts: [{ text: "Câu 1" }] }]
  });
  assert.equal(ai1.ok, true);
  assert.equal(ai1.text, "Chào bạn");
  assert.equal(gas.fetchCalls.filter(c => c.url.includes("accounts:lookup")).length, 1);

  const ai2 = gas.post({
    action: "ai_chat", id_token: VALID_JWT, model: "gemini-3.6-flash",
    contents: [{ role: "user", parts: [{ text: "Câu 2" }] }]
  });
  assert.equal(ai2.ok, true);
  assert.equal(gas.fetchCalls.filter(c => c.url.includes("accounts:lookup")).length, 1, "Phải lấy uid từ cache");

  // Lần gọi thứ 3 vượt DAILY_GEMINI_CAP = 2 -> RATE_LIMITED
  const ai3 = gas.post({
    action: "ai_chat", id_token: VALID_JWT, model: "gemini-3.6-flash",
    contents: [{ role: "user", parts: [{ text: "Câu 3" }] }]
  });
  assert.equal(ai3.ok, false);
  assert.equal(ai3.error.code, "RATE_LIMITED");

  // Rate-limit theo giờ với hàm enforceRateLimit_ (upload tối đa 30/giờ)
  const fixedNow = 1795286400000;
  for (let i = 0; i < 30; i++) {
    gas.context.enforceRateLimit_("uid_rate_test", "upload", fixedNow);
  }
  assert.throws(() => gas.context.enforceRateLimit_("uid_rate_test", "upload", fixedNow),
    err => err.code === "RATE_LIMITED");

  // Khi REQUIRE_AUTH_FOR_DRIVE = "true", upload không có id_token bị chặn UNAUTHORIZED
  gas.propsStore.set("REQUIRE_AUTH_FOR_DRIVE", "true");
  const blockedUpload = gas.post({ action: "upload", kind: "plan", mime: "image/jpeg", base64: TINY_JPEG_B64 });
  assert.equal(blockedUpload.ok, false);
  assert.equal(blockedUpload.error.code, "UNAUTHORIZED");

  // Khi accounts:lookup bị 403 (HTTP referrer restriction / Identity Toolkit chưa bật) -> trả UPSTREAM, không lộ chi tiết thô
  const gas403 = loadGasVm(defaultProps({ REQUIRE_AUTH_FOR_DRIVE: "true" }));
  gas403.setFetchResponder(() => ({
    status: 403,
    body: JSON.stringify({ error: { message: "API_KEY_HTTP_REFERRER_BLOCKED_SECRET_DETAIL" } })
  }));
  const res403 = gas403.post({ action: "delete", id_token: VALID_JWT, file_id: "163F-EZ36tJ7qc9J9NTvIipvQWxOWEtJi" });
  assert.equal(res403.ok, false);
  assert.equal(res403.error.code, "UPSTREAM");
  assert.equal(res403.error.upstream_status, 403);
  assert.ok(!JSON.stringify(res403).includes("API_KEY_HTTP_REFERRER_BLOCKED_SECRET_DETAIL"));

  // Token hết hạn từ client (HTTP 400 TOKEN_EXPIRED) -> UNAUTHORIZED
  const gasExp = loadGasVm(defaultProps({ REQUIRE_AUTH_FOR_DRIVE: "true" }));
  gasExp.setFetchResponder(() => ({
    status: 400,
    body: JSON.stringify({ error: { message: "TOKEN_EXPIRED" } })
  }));
  const resExp = gasExp.post({ action: "delete", id_token: VALID_JWT, file_id: "163F-EZ36tJ7qc9J9NTvIipvQWxOWEtJi" });
  assert.equal(resExp.error.code, "UNAUTHORIZED");

  // AUTH_MODE = "off": bỏ qua accounts:lookup nhưng ai_chat vẫn bắt buộc có id_token hợp khuôn dạng
  const gasOff = loadGasVm(defaultProps({ AUTH_MODE: "off" }));
  gasOff.setFetchResponder(() => ({
    status: 200,
    body: JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "OK off mode" }] } }] })
  }));
  const resOffNoTok = gasOff.post({ action: "ai_chat", model: "gemini-3.6-flash", contents: [{ role: "user", parts: [{ text: "Hi" }] }] });
  assert.equal(resOffNoTok.error.code, "UNAUTHORIZED");
  const resOffOk = gasOff.post({ action: "ai_chat", id_token: VALID_JWT, model: "gemini-3.6-flash", contents: [{ role: "user", parts: [{ text: "Hi" }] }] });
  assert.equal(resOffOk.ok, true);
  assert.equal(gasOff.fetchCalls.filter(c => c.url.includes("accounts:lookup")).length, 0);
});
await test("6. Drive upload (idempotent upload_id, khóa thư mục, ẩn lỗi setSharing), delete và doGet (cache isInRootFolder_)", () => {
  const gas = loadGasVm(defaultProps());
  gas.setFailSetSharing(true);

  const up1 = gas.post({
    action: "upload",
    upload_id: "same_upload_001",
    kind: "log",
    mime: "image/jpeg",
    base64: TINY_JPEG_B64,
    meta: { expTitle: "Bài 1", sectionName: "TN 1", stepLabel: "1.1", runName: "Nhóm 2" }
  });
  assert.equal(up1.ok, true);
  assert.equal(up1.file_id, up1.data.file_id);
  assert.equal(up1.url, up1.data.url);
  assert.equal(up1.name, up1.data.name);
  assert.ok(up1.share_error.length > 0 && !up1.share_error.includes("secret-org.edu"), "Không lộ chuỗi lỗi setSharing thô");
  assert.ok(gas.getStats().lockHistory >= 1 && gas.getStats().lockActive === 0, "Phải lấy và nhả LockService");

  // Thử lại cùng upload_id -> trả về đúng file cũ, không tạo thêm file mới
  const countBeforeRetry = gas.driveFiles.size;
  const up2 = gas.post({
    action: "upload",
    upload_id: "same_upload_001",
    kind: "log",
    mime: "image/jpeg",
    base64: TINY_JPEG_B64,
    meta: { expTitle: "Bài 1", sectionName: "TN 1", stepLabel: "1.1", runName: "Nhóm 2" }
  });
  assert.equal(up2.file_id, up1.file_id);
  assert.equal(gas.driveFiles.size, countBeforeRetry);

  // doGet không cần id_token, bắt buộc validateFileId_ + isInRootFolder_ có cache, không lộ String(err) ở check=1
  const badGet = JSON.parse(gas.get({ id: "bad!", check: "1" }).text);
  assert.equal(badGet.ok, false);
  assert.equal(badGet.error.code, "BAD_REQUEST");

  const notFoundGet = JSON.parse(gas.get({ id: "missing_file_12345", check: "1" }).text);
  assert.equal(notFoundGet.ok, false);
  assert.equal(notFoundGet.error.code, "NOT_FOUND");
  assert.ok(!JSON.stringify(notFoundGet).includes("SECRET_RAW_ERR_"));

  const outsideFile = gas.addFile("outside_file_12345", "secret.jpg", "outside_folder_99999");
  gas.resetParentTraversalCount();
  const forbidGet1 = JSON.parse(gas.get({ id: outsideFile.id, check: "1" }).text);
  assert.equal(forbidGet1.ok, false);
  assert.equal(forbidGet1.error.code, "FORBIDDEN_FOLDER");
  const traversals1 = gas.getStats().parentTraversalCount;
  assert.ok(traversals1 >= 1);

  // Lần kiểm tra thứ 2 phải trúng cache của isInRootFolder_, không duyệt lại cây cha
  gas.resetParentTraversalCount();
  const forbidDel2 = gas.post({ action: "delete", file_id: outsideFile.id });
  assert.equal(forbidDel2.ok, false);
  assert.equal(forbidDel2.error.code, "FORBIDDEN_FOLDER");
  assert.equal(gas.getStats().parentTraversalCount, 0, "isInRootFolder_ phải dùng CacheService ở lần gọi kế tiếp");

  // doGet hợp lệ với check=1 và không check=1
  const okCheck = JSON.parse(gas.get({ id: up1.file_id, check: "1" }).text);
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.file_id, up1.file_id);
  const okHtml = gas.get({ id: up1.file_id });
  assert.equal(okHtml._kind, "html");
  assert.ok(okHtml.html.includes(up1.file_id));

  // Xóa file hợp lệ + xóa file đã mất (idempotent)
  const delOk = gas.post({ action: "delete", file_id: up1.file_id });
  assert.equal(delOk.ok, true);
  assert.equal(gas.driveFiles.get(up1.file_id).isTrashed(), true);

  const delGone = gas.post({ action: "delete", file_id: "already_deleted_12345" });
  assert.equal(delGone.ok, true);
  assert.equal(delGone.already_gone, true);
});

await test("7. Report.gs + MathRender.gs: giữ đủ trường phẳng cho settings.js và không lộ lỗi thô ở skip_reasons", () => {
  const gas = loadGasVm(defaultProps());
  const validPhoto = gas.addFile("photo_inside_12345", "ket-tua.jpg", "root_labmana_12345");
  const brokenPhoto = gas.addFile("photo_broken_12345", "loi.jpg", "root_labmana_12345", null, false, true);

  const res = gas.post({
    action: "create_report",
    report: {
      experimentTitle: "Bài 1: Phân nhóm $\\ce{BaSO4}$",
      reportTitle: "Bài 1: Phân nhóm $\\ce{BaSO4}$",
      date: "2026-11-22",
      semester: "HK1 2026-2027",
      group: "Nhóm 3",
      people: [{ name: "Nguyễn Văn A", studentId: "2212345" }],
      imagesSkipped: 1,
      steps: [{
        section: "1. Thí nghiệm kết tủa",
        label: "1.1",
        action: "Nhỏ $\\ce{H2SO4}$ vào ống nghiệm\n| Ống | Hiện tượng |\n| --- | --- |\n| 1 | Tủa trắng |",
        measurement: "5 mL",
        observation: "Xuất hiện kết tủa trắng [[IMG_KET_TUA_1]]\n[[IMG_LOI_2]]",
        explanation: "$\\ce{Ba^2+ + SO4^2- -> BaSO4v}$",
        photos: [
          { file_id: validPhoto.id, name: "ket-tua.jpg", code: "[[IMG_KET_TUA_1]]" },
          { file_id: brokenPhoto.id, name: "loi.jpg", code: "[[IMG_LOI_2]]" }
        ]
      }]
    }
  });

  assert.equal(res.ok, true);
  for (const field of [
    "document_id", "name", "url", "build",
    "images_skipped", "images_skipped_client", "images_skipped_server",
    "photos_received", "photos_embedded", "skip_reasons"
  ]) {
    assert.ok(field in res, `Thiếu trường phẳng ${field} ở top-level`);
    assert.deepEqual(res[field], res.data[field], `Trường ${field} giữa top-level và data phải khớp`);
  }
  assert.equal(res.photos_received, 2);
  assert.equal(res.photos_embedded, 1);
  assert.equal(res.images_skipped_server, 1);
  assert.equal(res.images_skipped, 2);
  assert.ok(!JSON.stringify(res).includes("SECRET_RAW_ERR_"), "skip_reasons tuyệt đối không chứa lỗi thô");
  assert.equal(gas.context.compileFormulas_("Dung dịch $\\ce{H2SO4}$"), "Dung dịch H₂SO₄");
});
await test("8. AiProxy.gs: allowlist GEMINI_MODELS, giới hạn 60k ký tự & 8192 token, header x-goog-api-key, 404/429/500/503 -> UPSTREAM", () => {
  const gas = loadGasVm(defaultProps({ AUTH_MODE: "off" }));

  const badModel = gas.post({
    action: "ai_chat", id_token: VALID_JWT, model: "gemini-99-ultra",
    contents: [{ role: "user", parts: [{ text: "Xin chào" }] }]
  });
  assert.equal(badModel.error.code, "BAD_REQUEST");

  const huge = gas.post({
    action: "ai_chat", id_token: VALID_JWT, model: "gemini-3.6-flash",
    contents: [{ role: "user", parts: [{ text: "a".repeat(60010) }] }]
  });
  assert.equal(huge.error.code, "TOO_LARGE");

  const overTok = gas.post({
    action: "ai_chat", id_token: VALID_JWT, model: "gemini-3.6-flash",
    contents: [{ role: "user", parts: [{ text: "Hỏi" }] }],
    generationConfig: { maxOutputTokens: 9000 }
  });
  assert.equal(overTok.error.code, "BAD_REQUEST");

  for (const upstreamCode of [404, 429, 500, 503]) {
    gas.fetchCalls.length = 0;
    gas.setFetchResponder(() => ({
      status: upstreamCode,
      body: JSON.stringify({ error: { message: `Google internal upstream detail ${upstreamCode} RAW_TRACE` } })
    }));
    const r = gas.post({
      action: "ai_chat", id_token: VALID_JWT, model: "gemini-3.8-flash",
      contents: [{ role: "user", parts: [{ text: "Thử model" }] }]
    });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "UPSTREAM");
    assert.equal(r.error.upstream_status, upstreamCode);
    assert.ok(!JSON.stringify(r).includes("RAW_TRACE"));
    const call = gas.fetchCalls[0];
    assert.ok(!call.url.includes("key=") && !call.url.includes("AIzaSy_SERVER_ONLY_GEMINI_SECRET_999"));
    assert.equal(call.opts.headers["x-goog-api-key"], "AIzaSy_SERVER_ONLY_GEMINI_SECRET_999");
  }
});
await test("9. Client js/drive.js: giữ nguyên export, gửi id_token mềm, đọc cả data/phẳng và không bao giờ ném '[object Object]'", async () => {
  const firebaseUrl = pathToFileURL(path.join(ROOT, "js", "firebase.js")).href;
  const utilsUrl = pathToFileURL(path.join(ROOT, "js", "utils.js")).href;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "./firebase.js" && context.parentURL?.endsWith("/js/drive.js")) {
        return { url: firebaseUrl, shortCircuit: true };
      }
      if (specifier === "./utils.js" && context.parentURL?.endsWith("/js/drive.js")) {
        return { url: utilsUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === firebaseUrl) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            export const ready = Promise.resolve();
            export const auth = {
              currentUser: {
                async getIdToken() {
                  if (globalThis.__testTokenMode === "fail") throw new Error("offline");
                  return globalThis.__testTokenValue || "";
                }
              }
            };
          `
        };
      }
      if (url === utilsUrl) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            export async function blobToBase64() { return "${TINY_JPEG_B64}"; }
            export async function blobToDataUrl() { return "data:image/jpeg;base64,${TINY_JPEG_B64}"; }
          `
        };
      }
      return nextLoad(url, context);
    }
  });

  const driveMod = await import(pathToFileURL(path.join(ROOT, "js", "drive.js")).href);
  assert.deepEqual(Object.keys(driveMod).sort(), [
    "GAS_URL", "driveCreateReport", "driveDelete", "driveFileUrl", "driveImageUrl", "driveUpload", "isDriveConfigured"
  ]);

  const sentBodies = [];
  let mockJsonResponse = { ok: true, data: { file_id: "only_in_data_12345", url: "https://img/1", name: "a.jpg" }, v: "2026-11-22-t1" };
  globalThis.__testTokenValue = VALID_JWT;
  globalThis.__testTokenMode = "ok";
  globalThis.fetch = async (_url, opts) => {
    sentBodies.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => mockJsonResponse };
  };

  const uploaded = await driveMod.driveUpload({ type: "image/jpeg", size: 100 }, "plan", { expTitle: "Bài 1" });
  assert.equal(sentBodies.at(-1).id_token, VALID_JWT);
  assert.equal(uploaded.file_id, "only_in_data_12345");

  globalThis.__testTokenMode = "fail";
  mockJsonResponse = { ok: true, deleted: true, v: "2026-11-22-t1" };
  await driveMod.driveDelete("file_1234567890");
  assert.equal("id_token" in sentBodies.at(-1), false);

  for (const errPayload of [
    { ok: false, error: { code: "BAD_MIME", message: "Định dạng ảnh không được hỗ trợ." } },
    { ok: false, error: { code: "TOO_LARGE" } },
    { ok: false, error: {} },
    { ok: false, error: "Chuỗi lỗi kiểu cũ" }
  ]) {
    mockJsonResponse = errPayload;
    await assert.rejects(
      () => driveMod.driveDelete("file_1234567890"),
      err => {
        assert.ok(!err.message.includes("[object Object]"), `Lỗi bị biến thành [object Object]: ${err.message}`);
        assert.equal(err.code, undefined);
        return true;
      }
    );
  }
});

await test("10. Script deploy dừng ngay với thông báo rõ ràng khi thiếu .clasp.json hoặc DEPLOYMENT_ID", () => {
  const scriptPath = path.join(ROOT, "scripts", "deploy-gas.ps1");
  const missingClasp = spawnSync("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath
  ], { encoding: "utf8", windowsHide: true, env: { ...process.env, DEPLOYMENT_ID: "" } });
  assert.equal(missingClasp.status, 1);
  assert.ok(((missingClasp.stdout || "") + (missingClasp.stderr || "")).includes(".clasp.json"));

  const tmpClasp = path.join(process.env.TEMP || ROOT, `labmana_test_clasp_${Date.now()}.json`);
  fs.writeFileSync(tmpClasp, JSON.stringify({ scriptId: "1abcDEF_valid_test_script_id_123", rootDir: "GAS" }), "utf8");
  try {
    const missingDepId = spawnSync("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-ClaspFile", tmpClasp
    ], { encoding: "utf8", windowsHide: true, env: { ...process.env, DEPLOYMENT_ID: "" } });
    assert.equal(missingDepId.status, 1);
    assert.ok(((missingDepId.stdout || "") + (missingDepId.stderr || "")).includes("DEPLOYMENT_ID"));
  } finally {
    fs.unlinkSync(tmpClasp);
  }
});

console.log(`\nKết quả gas-logic.test.mjs: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
