
import express from "express";

import DailyExchangeController from "../controllers/dailyExchange.js";
import DailyExchangeExportController from "../controllers/dailyExchangeExport.js";
import DailyExchangeCostExportController from "../controllers/DailyExchangeCostExportController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

// البحث عن منتج في قاعدة retail
router.get(
  "/product/:barcode",
  authMiddleware,
  DailyExchangeController.getProductByBarcode
);

// جلب جميع البورصات اليومية
router.get(
  "/",
  authMiddleware,
  DailyExchangeController.getExchanges
);

// إضافة بورصة أو تحديث أسعار بورصة موجودة
router.post(
  "/",
  authMiddleware,
  DailyExchangeController.saveExchange
);

router.post(
  "/products",
  authMiddleware,
  DailyExchangeController.addProduct
);

router.put(
  "/products/:id",
  authMiddleware,
  DailyExchangeController.updateProduct
);

router.delete(
  "/products/:id",
  authMiddleware,
  DailyExchangeController.deleteProduct
);

// تصدير تقرير البورصة الحالي
router.get(
  "/export",
  authMiddleware,
  DailyExchangeExportController.exportExcel
);

// تصدير تقرير التكلفة فقط
router.get(
  "/export-cost",
  authMiddleware,
  DailyExchangeCostExportController.exportExcel
);

export default router;
