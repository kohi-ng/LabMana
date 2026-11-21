# LabMana — Baseline (T0)

- **Commit gốc (`pre-hardening`):** `6702cb8`
- **Nhánh làm việc:** `kohi-ng-friendly-broccoli` (từ `origin/Simple-Version`)
- **Node.js:** `v22.23.2` (win32)

## 1. Kết quả `node --check` trên toàn bộ file JS / MJS

Chạy `node --check` cho toàn bộ 19 file `.js`/`.mjs` đang được theo dõi trong Git:

1. `js/ai-compose.js` — OK
2. `js/app.js` — OK
3. `js/chem-logic.js` — OK
4. `js/drive.js` — OK
5. `js/firebase.js` — OK
6. `js/intro.js` — OK
7. `js/lab-animator.js` — OK
8. `js/plan-logic.js` — OK
9. `js/step-editor.js` — OK
10. `js/store.js` — OK
11. `js/tabs/ai.js` — OK
12. `js/tabs/calc.js` — OK
13. `js/tabs/planner.js` — OK
14. `js/tabs/settings.js` — OK
15. `js/tabs/sop.js` — OK
16. `js/utils.js` — OK
17. `js/wake-lock.js` — OK
18. `sw.js` — OK
19. `tests/lab3d.test.mjs` — OK

**Tổng kết:** `19/19` hợp lệ cú pháp (`exit code 0`).

## 2. Kết quả `tests/lab3d.test.mjs`

- **Trạng thái:** **Chưa chạy**
- **Lệnh đã chạy:** `node tests/lab3d.test.mjs all`
- **Lý do thực tế:** Môi trường hiện tại thiếu gói phụ thuộc ngoài (`puppeteer-core`, `@sparticuz/chromium@123`, `three@0.149.0`, `gsap@3.12.5`), báo lỗi `Error: Cannot find module 'puppeteer-core'`. Theo Quy tắc cứng số 2, không tự cài thêm npm runtime và không báo xanh giả.

## 3. Bảng Export / Import chéo giữa các Module

| Module xuất | Định danh `export` | Nơi nhập (`import`) và định danh sử dụng |
|---|---|---|
| `js/firebase.js` | `firebaseConfig`, `isConfigured`, `app`, `auth`, `db`, `ready` | `store.js` (`db, ready, isConfigured`); `tabs/planner.js` (`db`); `tabs/sop.js` (`db`); `tabs/settings.js` (`auth, db`); `tabs/ai.js` (`db, ready, isConfigured`) |
| `js/utils.js` | `$`, `$$`, `esc`, `uid`, `snippet`, `richInline`, `richHtml`, `renderMath`, `toast`, `fmtTime`, `downloadFile`, `blobToBase64`, `blobToDataUrl`, `openModal`, `confirmBox`, `promptBox`, `pickName`, `statusCard` | `app.js` (`$, $$, esc, richHtml, snippet, renderMath`); `store.js` (`toast`); `drive.js` (`blobToBase64, blobToDataUrl`); `plan-logic.js` (`uid`); `step-editor.js` (`esc, openModal, richHtml, renderMath`); `ai-compose.js` (`esc, openModal, richHtml, renderMath`); `tabs/planner.js` (`esc, uid, snippet, richHtml, renderMath, toast, openModal, confirmBox, statusCard, downloadFile, $$`); `tabs/sop.js` (`esc, richHtml, richInline, renderMath, toast, openModal, confirmBox, pickName, statusCard, fmtTime, downloadFile`); `tabs/calc.js` (`esc, renderMath, toast`); `tabs/ai.js` (`esc, snippet, richHtml, renderMath`); `tabs/settings.js` (`esc, richHtml, toast, confirmBox, promptBox, openModal, statusCard, renderMath`) |
| `js/store.js` | `state`, `on`, `setActiveRun`, `startStore` | `app.js` (`startStore, on, state`); `tabs/planner.js` (`state, on`); `tabs/sop.js` (`state, on, setActiveRun`); `tabs/calc.js` (`on`); `tabs/ai.js` (`state`); `tabs/settings.js` (`state, on`) |
| `js/drive.js` | `GAS_URL`, `isDriveConfigured`, `driveUpload`, `driveCreateReport`, `driveDelete`, `driveImageUrl`, `driveFileUrl` | `tabs/planner.js` (`driveUpload, driveDelete, driveImageUrl, driveFileUrl, isDriveConfigured`); `tabs/sop.js` (`driveUpload, driveDelete, driveImageUrl, driveFileUrl, isDriveConfigured`); `tabs/settings.js` (`driveCreateReport, isDriveConfigured`) |
| `js/plan-logic.js` | `END`, `OPS`, `OP_LABELS`, `parseNum`, `newStep`, `newSection`, `newExperiment`, `normalizeExperiment`, `serializeExperiment`, `secTag`, `secTagSp`, `photoLabel`, `photoCaption`, `observationWithNotes`, `flatten`, `validatePlan`, `resolveBranch`, `computeFlow` | `app.js` (`normalizeExperiment, secTagSp`); `chem-logic.js` (`parseNum`); `ai-compose.js` (`flatten, secTagSp`); `tabs/planner.js` (`secTagSp, OPS, OP_LABELS, END, newStep, newSection, newExperiment, normalizeExperiment, serializeExperiment, validatePlan, flatten`); `tabs/sop.js` (`photoLabel, observationWithNotes, secTagSp, computeFlow, resolveBranch, normalizeExperiment, parseNum, END`); `tabs/ai.js` (`normalizeExperiment, secTagSp`); `tabs/settings.js` (`normalizeExperiment, flatten, secTagSp, photoCaption, parseNum`) |
| `js/chem-logic.js` | `KIND_LABEL`, `CHEMS`, `CUSTOM_PREFIX`, `setCustomChems`, `EQ_HINTS`, `safetyItems`, `UNITS`, `UNIT_ORDER`, `MASS_UNITS`, `MOL_UNITS`, `NEED_MSG`, `fmt`, `fmtVol`, `fmtMass`, `field`, `parseConc`, `fromConc`, `computeConvert`, `fieldPlan`, `computeMix` | `store.js` (`setCustomChems`); `tabs/calc.js` (`CHEMS, KIND_LABEL, EQ_HINTS, UNITS, UNIT_ORDER, MASS_UNITS, fieldPlan, computeMix, computeConvert, safetyItems, fmt`); `tabs/settings.js` (`KIND_LABEL, CUSTOM_PREFIX`); `tests/lab3d.test.mjs` (`* as C`) |
| `js/lab-animator.js` | `createSim`, `mount` | `tabs/calc.js` (dynamic `import("../lab-animator.js")` → `mount`); `tests/lab3d.test.mjs` (`* as L`) |
| `js/step-editor.js` | `openStepEditor` | `tabs/planner.js` (`openStepEditor`) |
| `js/ai-compose.js` | `openAICompose` | `tabs/planner.js` (`openAICompose`) |
| `js/wake-lock.js` | `wakeSupported`, `wakeIsOn`, `restoreWake`, `setWake` | `app.js` (`restoreWake`); `tabs/settings.js` (`wakeSupported, wakeIsOn, setWake`) |
| `js/tabs/planner.js` | `init`, `onShow` | `app.js` (`* as planner`) |
| `js/tabs/sop.js` | `init`, `onShow`, `isExperimentOpen`, `getSelection`, `isStepProgressDone`, `goToProgress`, `canExportCurrentCsv`, `exportCurrentCsv` | `app.js` (`* as sop`); `tabs/ai.js` (`* as sop`: `isExperimentOpen, getSelection`) |
| `js/tabs/calc.js` | `init`, `onShow`, `getContextText` | `app.js` (`* as calc`); `tabs/ai.js` (`* as calc`: `getContextText`) |
| `js/tabs/ai.js` | `getPlannerComposeSettings`, `setPlannerComposeTuning`, `resetPlannerComposeTuning`, `composeForPlanner`, `init`, `onShow` | `app.js` (`* as ai`: `init, onShow`); `ai-compose.js` (`* as ai`: `getPlannerComposeSettings, setPlannerComposeTuning, resetPlannerComposeTuning, composeForPlanner`) |
| `js/tabs/settings.js` | `init`, `onShow` | `app.js` (`* as settings`) |
| `js/app.js` | *(entry module)* | `index.html` (`<script type="module" src="js/app.js">`) |
| `js/intro.js` | *(classic script: `window.__intro`, `window.__introAppReady`)* | `index.html` + `app.js` |
