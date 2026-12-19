
import express from "express";
import authMiddleware from "../middlewares/auth.js";
import fishProfitMarginsController from "../controllers/fishProfitMarginsController.js";
import fishSellingExportController from "../controllers/fishSellingExportController.js";

const router = express.Router();

router.use(authMiddleware);

// تصدير أسعار البيع المتغيرة لكل الكارتات التي دخلت تكلفتها اليوم.
router.get(
  "/export-today",
  fishSellingExportController.exportChangedPrices,
);

router.get(
  "/:itemean/barcodes",
  fishProfitMarginsController.getAllBarcodes,
);

router.get(
  "/:itemean",
  fishProfitMarginsController.getMargins,
);

router.post(
  "/:itemean",
  fishProfitMarginsController.saveMargins,
);

export default router;
