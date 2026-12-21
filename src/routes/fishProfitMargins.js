
import express from "express";
import authMiddleware from "../middlewares/auth.js";
import fishProfitMarginsController from "../controllers/fishProfitMarginsController.js";
import fishSellingExportController from "../controllers/fishSellingExportController.js";

const router = express.Router();

router.use(authMiddleware);

// ------------------------------------------------------------
// تصدير أسعار البيع المتغيرة لكل الكارتات التي دخلت تكلفتها اليوم
// ------------------------------------------------------------

router.get(
  "/export-today",
  fishSellingExportController.exportChangedPrices,
);

// ------------------------------------------------------------
// معاينة التعديلات الجماعية
//
// تعديل هامش الربح:
// GET /bulk-update-preview?operation=margin&fromMargin=30
//
// تعديل مبلغ فئة:
// GET /bulk-update-preview?operation=additional&category=القاهرة
// ------------------------------------------------------------

router.get(
  "/bulk-update-preview",
  fishProfitMarginsController.getBulkMarginsPreview,
);

// ------------------------------------------------------------
// تنفيذ التعديلات الجماعية
//
// تعديل هامش الربح:
// POST /bulk-update
// { operation, fromMargin, toMargin }
//
// تعديل مبلغ فئة:
// POST /bulk-update
// { operation, category, newAmount }
// ------------------------------------------------------------

router.post(
  "/bulk-update",
  fishProfitMarginsController.updateBulkMargins,
);

// ------------------------------------------------------------
// جلب الباركودات المفتوحة للبيع للكارتة
// ------------------------------------------------------------

router.get(
  "/:itemean/barcodes",
  fishProfitMarginsController.getAllBarcodes,
);

// ------------------------------------------------------------
// جلب هوامش الربح للكارتة
// ------------------------------------------------------------

router.get(
  "/:itemean",
  fishProfitMarginsController.getMargins,
);

// ------------------------------------------------------------
// حفظ هوامش الربح للكارتة
// ------------------------------------------------------------

router.post(
  "/:itemean",
  fishProfitMarginsController.saveMargins,
);

export default router;
