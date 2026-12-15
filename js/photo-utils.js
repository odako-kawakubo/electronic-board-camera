/*
 * ============================================================
 * photo-utils.js - 写真共通ルール
 * ============================================================
 * 責務: 撮影区分、試料No.解析、ファイル名規則、保存写真の初回読込など複数機能で共有する写真ルールを担当する。
 *
 * 保守上の注意:
 * - ファイル名規則は業務運用に直結する。capturedPhotosは画面側共有配列で、正本はIndexedDB。
 * ============================================================
 */

    // v65.13: このモジュールだけが所有する定数・DOM参照・実行状態。
    const DEFAULT_POINT_NO = "1";


    function updatePhotoCount() {
      photoCount.textContent = `撮影済み\n${capturedPhotos.length}枚`;
      updateSelectAllButton();
    }

    // IndexedDBの写真一覧を保持するPhotoStateから、枚数表示を一元的に更新する。
    // 案件整理を含むすべての削除経路からdeleteが通知される。
    PhotoState.subscribe((change) => {
      if (["add", "delete", "reload", "selection", "selection-many"].includes(change?.type)) {
        updatePhotoCount();
      }
    });

    function getStatusLabel(value) {
      if (value === SECTION_PHOTO_TYPE.value) return SECTION_PHOTO_TYPE.label;
      const found = STATUS_LIST.find(item => item.value === value);
      return found ? found.label : value;
    }

    /**

     * 現在の通常撮影区分または断面区分を返す。

     */

    function getCurrentPhotoType() {
      if (isSectionMode) return SECTION_PHOTO_TYPE;
      return STATUS_LIST.find((item) => item.value === selectedStatus) || STATUS_LIST[0];
    }

    function getStatusCode(value) {
      if (value === SECTION_PHOTO_TYPE.value) return SECTION_PHOTO_TYPE.code;
      const found = STATUS_LIST.find((item) => item.value === value);
      return found ? found.code : "0";
    }

    function normalizeFilePart(value) {
      const text = normalizeFullWidthText(String(value || "").trim());
      return text ? text.replace(/[^0-9A-Za-z_-]/g, "") : "1";
    }

    /*
     * 看板表示用の「試料No.」には、現場運用上「1-①」のような表記が入る想定。
     * ファイル名では丸数字を半角数字に直し、「1-①」も「1-1」も同じ 1-1 として扱う。
     */
    /**
     * 看板表示の「1-①」等をファイル名用sampleNo / pointNoへ正規化する。
     */
    function parseSampleAndPoint(value) {
      const rawText = String(value || "").trim() || POINT_DISPLAY_DEFAULT;
      const normalized = normalizeFullWidthText(rawText)
        .replace(/[−ー―‐]/g, "-")
        .replace(/[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]/g, (char) => String("①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳".indexOf(char) + 1));

      const parts = normalized.split("-").filter(Boolean);

      return {
        sampleNo: normalizeFilePart(parts[0] || normalized || "1"),
        pointNo: normalizeFilePart(parts[1] || DEFAULT_POINT_NO)
      };
    }

    function normalizeFullWidthText(value) {
      return String(value || "").replace(/[！-～]/g, (char) => {
        return String.fromCharCode(char.charCodeAt(0) - 0xFEE0);
      }).replace(/　/g, " ");
    }

    /**

     * 同名写真を上書きしないよう_02、_03…を付けて業務用ファイル名を生成する。

     */

    function generatePhotoFileName(sampleNo, pointNo, statusCode, excludePhotoId = "", caseId = "") {
      const baseName = `${sampleNo}-${pointNo}-${statusCode}`;
      const excludedPhoto = excludePhotoId
        ? capturedPhotos.find((photo) => photo && photo.id === excludePhotoId)
        : null;
      const activeCaseId = window.CaseSession
        ? String(CaseSession.getCurrentSession()?.id || "")
        : "";
      const targetCaseId = String(caseId || excludedPhoto?.caseId || activeCaseId || "");
      const used = new Set();

      capturedPhotos.forEach((photo) => {
        if (!photo || photo.id === excludePhotoId) return;
        if (targetCaseId && String(photo.caseId || "") !== targetCaseId) return;
        if (String(photo.sampleNo) !== String(sampleNo) || String(photo.pointNo) !== String(pointNo) || String(photo.statusCode) !== String(statusCode)) return;

        const file = String(photo.fileName || "");
        if (file === `${baseName}.jpg`) {
          used.add(1);
          return;
        }
        if (file.startsWith(`${baseName}_`) && file.endsWith(".jpg")) {
          const suffix = file.slice(baseName.length + 1, -4);
          if (/^\d{2,}$/.test(suffix)) used.add(Math.max(2, Number(suffix) || 0));
        }
      });

      if (!used.has(1)) return `${baseName}.jpg`;
      let next = 2;
      while (used.has(next)) next += 1;
      return `${baseName}_${String(next).padStart(2, "0")}.jpg`;
    }

    /**
     * 写真右上のOneDrive状態●で使う3状態を返す。
     * uploaded = original/completedとも送信・実在確認済み
     * working  = 送信中または保存確認中
     * pending  = 未送信/再送待ち
     */
    function getPhotoOneDriveIndicatorState(photo) {
      if (!photo) return "pending";

      const liveState = window.PhotoOneDriveSync?.getLiveState?.(photo.id) || "";
      if (liveState === "uploading" || liveState === "verifying") return "working";

      const originalRequired = photo.originalRequired !== false;
      const originalDone = !originalRequired || String(photo.originalUploadStatus || "") === "uploaded";
      const completedDone = String(photo.completedUploadStatus || "") === "uploaded";

      if (originalDone && completedDone) return "uploaded";
      return "pending";
    }
    /**

     * 起動時に保存写真を読み込み、撮影順へ整列してcapturedPhotosを復元する。

     */

    async function loadPhotosFromIndexedDB() {
      try {
        await PhotoState.reload();

        capturedPhotos.forEach((photo) => {
          if (!photo.subjectName) photo.subjectName = getPhotoSubject(photo);
        });

        if (capturedPhotos.length) {
          previewIndex = capturedPhotos.length - 1;
        }

      } catch (error) {
        console.error(error);
        showToast("端末内保存の読込に失敗しました");
      }
    }


