import express from "express";
import fishBarcodeGroupsController from "../controllers/fishBarcodeGroupsController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

router.use(authMiddleware);

// عرض الباركودات المفتوحة للبيع لاختيار روابط الكامل والجزل
router.get(
    "/:itemean/selection",
    fishBarcodeGroupsController.getSelection
);

// عرض روابط السمك الكامل والجزل المحفوظة
router.get(
    "/:itemean",
    fishBarcodeGroupsController.getGroups
);

// حفظ روابط السمك الكامل والجزل
router.post(
    "/:itemean",
    fishBarcodeGroupsController.saveGroups
);

// حذف مجموعة ربط
router.delete(
    "/:itemean/:groupId",
    fishBarcodeGroupsController.deleteGroup
);

export default router;