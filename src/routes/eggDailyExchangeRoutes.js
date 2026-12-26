
import express from "express";
import authMiddleware from "../middlewares/auth.js";
import EggDailyExchangeController from "../controllers/eggDailyExchangeController.js";

const router = express.Router();

router.use(authMiddleware);

// البورصات
router.get(
  "/exchanges",
  EggDailyExchangeController.getExchanges
);

router.post(
  "/exchanges",
  EggDailyExchangeController.addExchange
);

router.put(
  "/exchanges/:id",
  EggDailyExchangeController.updateExchange
);

router.delete(
  "/exchanges/:id",
  EggDailyExchangeController.deleteExchange
);

// تخصيص البورصات لأنواع البيض
router.get(
  "/assignments",
  EggDailyExchangeController.getAssignments
);

router.put(
  "/assignments",
  EggDailyExchangeController.saveAssignments
);

// أسعار البورصة
router.get(
  "/prices",
  EggDailyExchangeController.getPrices
);

router.post(
  "/prices",
  EggDailyExchangeController.savePrices
);

// السجل التاريخي للأسعار - عرض فقط
router.get(
  "/history",
  EggDailyExchangeController.getHistory
);

// البحث عن المنتج
router.get(
  "/products/search",
  EggDailyExchangeController.searchProduct
);

// سجل المنتجات المرتبطة بأنواع البيض
router.get(
  "/products/linked",
  EggDailyExchangeController.getLinkedProducts
);

// إضافة المنتج إلى نظام التكلفة بتصنيف EGG
router.post(
  "/products",
  EggDailyExchangeController.addProductToCostProducts
);

// تحديد نوع البيض للمنتج
router.put(
  "/products/type",
  EggDailyExchangeController.saveProductType
);

export default router;
