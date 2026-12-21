
import express from "express";
import fishBarcodeGroupsController from "../controllers/fishBarcodeGroupsController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

router.use(authMiddleware);

// عرض جميع روابط السمك الكامل والجزل بدون الحاجة لرقم كارتة
router.get(
    "/",
    fishBarcodeGroupsController.getAllGroups
);

// عرض الباركودات المفتوحة للبيع لاختيار روابط الكامل والجزل
router.get(
    "/:itemean/selection",
    fishBarcodeGroupsController.getSelection
);

// عرض روابط السمك الكامل والجزل المحفوظة لكارتة واحدة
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
