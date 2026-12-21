import express from "express";
import fishPricingController from "../controllers/fishPricingController.js";
import fishCostHistoryController from "../controllers/fishCostHistoryController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

router.use(authMiddleware);

// اختيار الباركودات المفتوحة للبيع لحساب التكلفة
router.get(
  "/cost-selection/:itemean",
  fishPricingController.getCostSelection
);

// البحث عن الكروت التي لها هوامش ربح محفوظة
router.get(
  "/cost-cards/search",
  fishPricingController.searchMarginCards
);

// حفظ دفعة تكاليف
router.post(
  "/cost-batches",
  fishPricingController.saveCostBatch
);

// سجل جميع تكاليف السمك مع الفلاتر
router.get(
  "/cost-batches/history",
  fishCostHistoryController.getAllCostHistory
);

// سجل تكاليف كارتة محددة
router.get(
  "/cost-batches/:itemean",
  fishPricingController.getCostHistory
);

// كروت السمك العادية
router.get(
  "/cost-cards",
  fishPricingController.getCostCards
);

// حذف دفعة تكاليف بالكامل
router.delete(
  "/cost-batches/:batchId",
  fishPricingController.deleteCostBatch
);

export default router;
