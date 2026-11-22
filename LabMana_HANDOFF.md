# LabMana · Bàn giao cho agent mới

Soạn bởi orchestrator sau khi rà thật nhánh `kohi-ng-friendly-broccoli` (đã kéo code về, chạy test, đọc `Auth.gs`, `Router.gs`, `Config.gs`, `AiProxy.gs`, `appsscript.json` và diff `js/drive.js`).
**Chưa rà kỹ:** `Drive.gs`, `Report.gs`, `MathRender.gs`, hai script deploy. Chưa có gì được chạy trên Apps Script thật.

Đọc theo thứ tự: mục 1 → 2 → 3 → 4. Mục 5 là quy tắc làm việc. Sau đó đọc `docs/` trong repo (tài liệu `AGENT_BRIEF` đã được commit ở `6c9c596`; xác nhận đường dẫn bằng `git show --stat 6c9c596`).

---

## 1. Dự án và hiện trạng

**LabMana**: web app quản lý thực hành Hóa Vô Cơ. SPA thuần HTML/CSS/ES Modules, **không có build step**, chạy bằng `python -m http.server 8080`.
Backend: Firestore (dữ liệu chữ/số, đăng nhập ẩn danh), Google Apps Script Web App (ảnh Drive, xuất Google Docs, và từ giờ là proxy Gemini). Chat AI dùng Gemini.

- Repo: `github.com/kohi-ng/LabMana`. Nhánh gốc làm việc: `Simple-Version`. Nhánh hiện tại: `kohi-ng-friendly-broccoli`.
- Máy người dùng: Windows, thư mục `d:\Projects\copilot-worktrees\LabMana\kohi-ng-friendly-broccoli`. Dùng PowerShell. Ngôn ngữ giao tiếp: tiếng Việt.
- Điểm quay lại: tag `pre-hardening` tại `6702cb8`.
- Commit đã có: `deb8375` (T0), `0206c7d` (T1), `6c9c596` (thêm tài liệu brief).
- `.env` đã được chuyển ra gốc repo và được `.gitignore` bỏ qua. Mình đã kiểm tra: `.env` chưa từng nằm trong lịch sử git. **Không mở, không đọc, không in `.env`.**

**Mục tiêu tổng thể** (yêu cầu gốc của người dùng): làm dự án chặt chẽ hơn; thêm hệ plugin (skill, tool, mode) bật/tắt ở Cài đặt để AI gọi hàm; viết thêm hàm tính, truy xuất, tải thư viện; nạp lại GAS cho chặt chẽ; khung hình không vỡ khi chữ dài và giao diện đẹp hơn; lưu lịch sử phiên chat AI.

### Đã làm
- **T0:** `docs/BASELINE.md` (19/19 file JS qua `node --check`; test 3D ghi "chưa chạy" vì thiếu `puppeteer-core`).
- **T1:** tách `GAS/` thành `Config.gs, Auth.gs, Drive.gs, AiProxy.gs, Router.gs, Report.gs, MathRender.gs, appsscript.json`; xóa `code.gs`; thêm `scripts/deploy-gas.sh` và `.ps1`; thêm `tests/gas-logic.test.mjs`; sửa `js/drive.js`.

### Chưa làm
T2 → T7 (mục 4). **Client chưa gọi proxy Gemini**, nên `ai.js` vẫn đọc API key từ Firestore `config/gemini`. Lỗ hổng lớn nhất vẫn còn cho tới khi T2 xong.

---

## 2. Các quyết định đã chốt (không hỏi lại)

1. **Phong bì GAS** khi `ok:true`: giữ **trường phẳng cũ ở top-level** + `data` + `v`. Cần giữ đủ `build, document_id, name, url, images_skipped*, photos_received, photos_embedded, skip_reasons, file_id, share_error`, vì `js/tabs/settings.js` (dòng ~308–320) kiểm tra `result.build` để cảnh báo "Apps Script chạy bản cũ".
2. **Lỗi**: `{ ok:false, error:{ code, message, upstream_status? }, v }`. Client không bao giờ được ra `[object Object]`.
3. **Allowlist hành động** chỉ gồm `upload, delete, create_report, ai_chat, ping`. **Không có `list_files`** (liệt kê file sẽ phá lời hứa "ảnh chỉ xem được khi có đúng link").
4. **Xác thực**: client gửi `id_token` (mềm: lỗi lấy token thì vẫn gửi không token). `ai_chat` luôn bắt buộc token. Với `upload/delete/create_report`, cờ Script Property `REQUIRE_AUTH_FOR_DRIVE` mặc định `"false"` (giai đoạn chuyển tiếp), đặt `"true"` sau khi client mới đã chạy ổn. `AUTH_MODE` = `"firebase"` hoặc `"off"` (chỉ dùng khẩn cấp).
5. `MAX_UPLOAD_BYTES` = 8 388 608 (8 MB). `DAILY_GEMINI_CAP` = 500. `GEMINI_MODELS` mặc định là 5 model có sẵn trong `ai.js`, sửa được qua Script Properties. Model không tồn tại phía Google thì proxy trả `UPSTREAM` + `upstream_status` để client hạ model theo cascade.
6. `doGet` không yêu cầu token; bắt buộc `validateFileId_` + `isInRootFolder_` (cache 10 phút); không trả `String(err)`.
7. Giữ nguyên chữ ký mọi hàm export của `js/drive.js`.
8. Plugin = **khai báo dữ liệu + handler dựng sẵn**, không `eval`, không nạp mã/URL từ ngoài.

### Hợp đồng `ai_chat` (T2 phải khớp)
Request: `{ action:"ai_chat", id_token, model, system_instruction, contents, tools?, generationConfig }`.
- `model` phải thuộc `GEMINI_MODELS`.
- `contents[].role` ∈ `user | model | function`. `parts` chỉ nhận `text`, `functionCall`, `functionResponse`. Tối đa 60 lượt, 60 000 ký tự.
- `tools` tối đa 16 mục, ≤ 30 000 ký tự. `maxOutputTokens` 1–8192 (mặc định 2048). `temperature` 0–2. `thinkingBudget` 0–24576.

Response `ok:true`: `{ model, text, finishReason, functionCalls[], candidates[], promptFeedback, usageMetadata }`.
Khi dựng vòng lặp function calling, phải đưa lại `candidates[0].content` (nguyên các part `functionCall`) vào `contents` trước khi gửi `functionResponse`.
Lỗi quá tải/không khả dụng (404/429/500/502/503/504) → `error.code = "UPSTREAM"` kèm `upstream_status`; client cascade dựa vào trường này, **không** dựa vào `error.message`.

---

## 3. Lỗi tìm thấy khi rà T1 (làm trước, gọi là T1.1, một commit)

Agent trước báo "10/10 PASS". Khi chạy lại trên Linux: **9 PASS, 1 FAIL**. Luôn tự chạy lại, không tin báo cáo.

| # | Vấn đề | Cách sửa |
|---|---|---|
| a | Test 10 gọi cứng `powershell.exe`, fail trên Linux/macOS/CI (`null !== 1`). Không phải lỗi sản phẩm | Bỏ qua test có ghi rõ lý do khi `process.platform !== "win32"`, hoặc chạy `deploy-gas.sh` bằng `bash` khi có. Báo "SKIP", không báo PASS |
| b | **Lách giới hạn tần suất**: ở nhánh `AUTH_MODE="off"` và nhánh chuyển tiếp (`trans_`), `uid` được sinh từ hash của chuỗi token **chưa xác minh**. Kẻ gọi chỉ cần gửi mỗi lần một chuỗi có hình dạng JWT khác nhau là mỗi lần một bộ đếm mới | Hai nhánh này dùng **một bucket chung cố định** (ví dụ uid `"shared"`), không băm token. Ghi chú trong code và báo cáo |
| c | Khi `REQUIRE_AUTH_FOR_DRIVE="false"` và request không có token, **không có giới hạn tần suất nào** cho `upload/delete/create_report` | Đây là hệ quả của giai đoạn chuyển tiếp. Thêm một bucket chung theo hành động cho request không token (giới hạn rộng), và giữ việc "đặt `true`" trong danh sách người dùng phải làm |
| d | `enforceRateLimit_`: nếu `tryLock` thất bại thì **vẫn tăng bộ đếm** (fail-open) | Giữ fail-open cho Drive, nhưng với `ai_chat` thì fail-closed (trả `RATE_LIMITED`/thử lại). Thêm test |
| e | `ping` trả `auth_mode` và `require_auth_for_drive` cho người ẩn danh | Rút gọn: chỉ `status` và `build` |

Ghi nhận không cần sửa: bộ đếm trong `CacheService` là giới hạn mềm (cache có thể bị đẩy ra); `appsscript.json` có scope `drive`, `documents`, `script.external_request` là hợp lý, các dịch vụ Cache/Lock/Properties không cần khai scope; `.env` không bị git theo dõi.

**Nên kiểm tra thêm khi rà:** `Drive.gs` (khóa thư mục `LockService`, idempotency `upload_id`, kiểm tra mime/kích thước base64) và `Report.gs` (đã bỏ `ROOT_FOLDER_ID` cứng, vẫn trả đủ trường phẳng).

---

## 4. Nhiệm vụ còn lại (thứ tự và phụ thuộc)

```
T1.1 ─ T2 ─ T3 ─ T4 ─┐
T5 (hàm thuần, độc lập) ─┼─ T7
T6 (CSS, độc lập) ───────┘
```
Mỗi nhiệm vụ = một task Cline mới = một commit, báo cáo vào `docs/reports/<Tx>.md` theo đúng 5 mục: đã làm / kiểm tra đã chạy + kết quả thật / chưa làm / rủi ro hồi quy / việc người dùng phải tự làm.

**T2 — Chuyển Gemini qua proxy, bỏ API key khỏi client.**
Tạo `js/ai/gateway.js` (một đường gọi duy nhất, cascade, retry, vòng lặp function-calling). Chia `js/tabs/ai.js` thành `js/ai/{config,gateway,context,history,ui}.js`; `tabs/ai.js` còn là lớp re-export để các import cũ không vỡ: `init, onShow, getPlannerComposeSettings, setPlannerComposeTuning, resetPlannerComposeTuning, composeForPlanner`.
Xóa mọi truy cập `config/gemini`, `apiKey`, `?key=`, và `localStorage` key `labmana_gemini_config` (thêm `removeItem` khi khởi động).
Danh sách model chuyển sang cấu hình (`config/ai_public`, không chứa key) với dự phòng trong code.
Firestore rules phải sửa **khối tổng quát** vì các `match` được OR với nhau:
```
match /config/{id} { allow read, write: if request.auth != null && id != 'gemini'; }
match /config/gemini { allow read, write: if false; }
```
Test: `gateway.test.mjs` với fetch giả (cascade 429→503→thành công; 400 không cascade; `UPSTREAM` không có `upstream_status` thì xử lý an toàn).

**T3 — Hệ plugin skill · tool · mode.**
`js/plugins/registry.js` + `builtin/{skills,tools,modes}.js`. Manifest gồm `id, type, name, description, version, enabledByDefault, handler, readonly, parameters`.
Trạng thái lưu hai tầng: toàn nhóm ở Firestore `config/plugins`, riêng thiết bị ở `localStorage`. Công tắc tổng "Cho phép AI gọi hàm" (tắt thì không gửi `tools`).
`invoke` phải: kiểm tra tool đang bật, validate đối số, timeout, cắt kết quả ≤ 4 000 ký tự, bọc `try/catch`. Vòng lặp tối đa 4 vòng, chỉ nhận `functionCall` có tên đang bật. Kết quả tool và văn bản bước thí nghiệm được coi là **dữ liệu, không phải chỉ thị**. Bản này chỉ có tool chỉ-đọc.
UI: thêm mục "Trợ lý AI" vào `js/tabs/settings.js` (tái dùng kiểu `.wake-switch`/`.ai-switch`), nút nhập plugin JSON (chỉ nhận `handler` thuộc danh sách trắng), khôi phục mặc định, hàng chọn Mode ở popover tab AI.

**T4 — Lưu lịch sử chat.**
`ai_sessions/{sid}` (`uid, title, created_at_ms, updated_at_ms, model, mode_id, run_id?, summary?, summary_upto?, message_count, expireAt`) và subcollection `messages/{mid}` (`role, text, note?, tools_used?, error?, ts_ms, seq`).
Rules: chỉ chủ phiên (`uid == request.auth.uid`) đọc/ghi; giới hạn `text.size() < 20000`.
Hạn chế phải nói thẳng: uid ẩn danh gắn với từng trình duyệt, xóa dữ liệu trình duyệt hoặc đổi máy là mất lịch sử.
`history.js`: tạo/liệt kê/mở/ghi/đổi tên/xóa (xóa cả subcollection)/xuất `.md`. Ghi ngoại tuyến trước, đồng bộ sau. Tự đặt tiêu đề ≤ 60 ký tự. **Tóm tắt cuộn** khi vượt cửa sổ `turns`. Không bao giờ gửi tin `error`/`failed` lên model (giữ đúng hành vi `buildContents` hiện tại). Lưu cả danh sách bước đã chọn làm ngữ cảnh.
UI: ngăn trượt "Cuộc trò chuyện", tiêu đề dài `line-clamp: 2`.

**T5 — Hàm tính, truy xuất, tải thư viện.**
Đọc `js/chem-logic.js` trước và **tái dùng** (`computeMix`, danh mục hóa chất), không viết lại. Thêm `js/lib/{units,stats,retrieve,lib-loader}.js`.
`lib-loader`: chỉ nạp từ danh sách đã ghim phiên bản; SRI phải tự tính từ file thật (`curl … | openssl dgst -sha384 -binary | openssl base64 -A`), **không bịa hash**, không tính được thì để trống và ghi trong báo cáo. Chuyển Three.js và GSAP sang nạp lười (bỏ hai thẻ `<script defer>` trong `index.html`, `calc.js` gọi `await loadLib(...)` khi vào bước 3D). Giữ pre-cache trong `sw.js`. Dữ liệu thử cho hồi quy: `examples/chuan-do-mau.json`.
Test: unit test thuần; chạy lại `tests/lab3d.test.mjs`.

**T6 — Giao diện.**
Đọc `:root` trong `css/style.css` rồi mở rộng token (không đổi tên biến cũ). Quy tắc chống vỡ: `min-width:0` cho con flex/grid chứa chữ; `overflow-wrap:anywhere`; tiện ích `.ellipsis`, `.clamp-2/.clamp-3`; `white-space:nowrap` chỉ giữ khi có `max-width` + ellipsis. Rà tối thiểu: `.sec-no`, `.step-tags`, `.bt-row b`, `.bt-live-ok b`, và đặt `max-width` cho `.ai-model`. Bọc `.katex-display` và `pre` trong vùng `overflow-x:auto`. Modal/popover dùng `dvh`. Thêm `prefers-reduced-motion`.
Test: `tests/overflow.test.mjs` (Puppeteer) ở viewport 320/375/768 với bộ chữ dài (300 ký tự không khoảng trắng, tên bài 120 ký tự, `\ce{}` rất dài, tên thành viên 80 ký tự, bảng 8 cột).

**T7 — Hoàn thiện.**
Cập nhật `sw.js` (thêm module mới vào `SHELL`, tăng `VERSION`), `README.md` (Script Properties, clasp, deploy giữ URL; bỏ chỗ nhắc `config/gemini`), `SCHEMA.md` (`ai_sessions`, `config/ai_public`, `config/plugins`), `firestore.rules`. Chạy lại toàn bộ kiểm tra; `git grep` tìm secret; rà mọi `innerHTML` mới đều đã qua `esc`/`richHtml`.

---

## 5. Quy tắc làm việc (bất biến)

1. Một nhiệm vụ mỗi lượt, một commit mỗi nhiệm vụ, message dạng `T3: plugin registry + function calling`.
2. **Plan mode trước, Act mode sau.** Ở Plan mode chỉ đọc, đưa ra: danh sách file, thứ tự, điểm chưa rõ, rủi ro hồi quy. Dừng chờ người dùng duyệt.
3. Không thêm bundler/framework/npm runtime. Không đụng `js/lab-animator.js` và phần 3D trong `calc.js` trừ khi T5 nêu rõ; chạy lại test 3D sau mỗi nhiệm vụ.
4. Mọi chuỗi người dùng vào HTML phải qua `esc()` hoặc `richHtml()` (`js/utils.js`). Không `eval`, không `new Function`, không nạp script từ nguồn ngoài.
5. Sau mỗi nhiệm vụ chạy `node --check` cho mọi file JS và các test liên quan. **Báo kết quả thật**; nếu không chạy được thì ghi "chưa chạy" và lý do. Không tự báo xanh.
6. Điểm chưa rõ (tên trường Firestore, hành vi hàm chưa đọc): **đọc code trước**, vẫn mơ hồ thì dừng và hỏi.
7. **Không tự deploy GAS, không tự đổi Firestore rules trên console, không in key/token/secret ra log, commit hay báo cáo, không đọc `.env`.**
8. Người dùng nên tắt auto-approve `Commands` và `Edit` ở T1.1 và T2.

---

## 6. Việc người dùng phải tự làm (cập nhật theo tiến độ)

| Khi nào | Việc |
|---|---|
| Sau T1/T1.1 | Cài/đăng nhập `clasp`; tạo `.clasp.json` từ `GAS/.clasp.json.example` (điền `scriptId`); lấy `DEPLOYMENT_ID` bằng `clasp deployments`; chạy `.\scripts\deploy-gas.ps1 -DeploymentId "<ID>"` (giữ nguyên URL) |
| Sau T1/T1.1 | Trên Apps Script: chạy `setupProperties()`, điền `ROOT_FOLDER_ID`, `GEMINI_API_KEY`, `FIREBASE_API_KEY` ở Script Properties; chạy `authorizeAll()`; deploy lại |
| Sau T1/T1.1 | Trên Google Cloud Console: bật **Identity Toolkit API**; nếu `FIREBASE_API_KEY` bị giới hạn theo HTTP referrer thì lookup từ GAS sẽ 403, khi đó tạo khóa phụ chỉ mở cho Identity Toolkit |
| Kiểm tra | Gọi `ping`; upload thử một ảnh; thử `ai_chat` để biết lookup token có chạy |
| Sau khi client mới chạy ổn | Đặt `REQUIRE_AUTH_FOR_DRIVE` = `"true"` |
| Sau T2 chạy ổn | **Thu hồi (rotate) key Gemini cũ** trong Google AI Studio/Cloud Console (key cũ từng đọc được bởi mọi phiên ẩn danh); xóa tài liệu `config/gemini`; dán Firestore rules mới |
| Sau T4 | Bật TTL cho `ai_sessions.expireAt` trên console |
| Tùy chọn | Bật Firebase App Check nếu cần chặt hơn. Lớp xác thực ở GAS chỉ chặn lạm dụng hàng loạt và giới hạn chi phí, không phải khóa tuyệt đối vì ai cũng đăng nhập ẩn danh được |

---

## 7. Câu lệnh mở đầu cho agent mới (Plan mode)

```
Đọc docs/ (tài liệu AGENT_BRIEF) và docs/HANDOFF.md. Đây là bàn giao từ agent trước.
Việc đầu tiên là T1.1 (mục 3 của HANDOFF). Chỉ đọc, chưa sửa gì.
Đọc tối thiểu: GAS/Auth.gs, GAS/Router.gs, GAS/Drive.gs, GAS/Report.gs, tests/gas-logic.test.mjs.
Đưa ra kế hoạch: file sẽ sửa, thứ tự, điểm chưa rõ, rủi ro hồi quy, và cách bạn sẽ chứng minh
từng lỗi a–e đã được sửa. Không mở .env. Dừng chờ tôi duyệt.
```
