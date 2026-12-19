import express from "express";
import fishPricingController from "../controllers/fishPricingController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

router.use(authMiddleware);

// اختيار الباركودات المفتوحة للبيع لحساب التكلفة
router.get(
    "/cost-selection/:itemean",
    fishPricingController.getCostSelection
);

// حفظ دفعة تكاليف
router.post(
    "/cost-batches",
    fishPricingController.saveCostBatch
);

// سجل تكاليف الكارتة
router.get(
    "/cost-batches/:itemean",
    fishPricingController.getCostHistory
);

// كروت السمك العادية
router.get(
    "/cost-cards",
    fishPricingController.getCostCards
);

export default router;