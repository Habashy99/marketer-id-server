import express from "express";
import processedMealsManufacturingCostController from "../controllers/processedMealsManufacturingCostController.js";
import processedMealsDailyExchangeCostExportController from "../controllers/processedMealsDailyExchangeCostExportController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

router.use(authMiddleware);

/* Export processedMeals costs for selected exchange date */
router.get(
  "/daily-exchange-cost/export",
  processedMealsDailyExchangeCostExportController.exportExcel,
);

/* Shared data */
router.get(
  "/shared-data",
  processedMealsManufacturingCostController.getSharedData,
);

/* Processed meals manufactured products */
router.get(
  "/products",
  processedMealsManufacturingCostController.getManufacturedProducts,
);

router.get(
  "/products/:id",
  processedMealsManufacturingCostController.getManufacturedProductById,
);

router.post(
  "/products",
  processedMealsManufacturingCostController.saveManufacturedProduct,
);

router.put(
  "/products/:id",
  processedMealsManufacturingCostController.saveManufacturedProduct,
);

router.delete(
  "/products/:id",
  processedMealsManufacturingCostController.deleteManufacturedProduct,
);

/* Retail product lookup */
router.get(
  "/product/:barcode",
  processedMealsManufacturingCostController.getProductByBarcode,
);

/* Retail materials search */
router.get(
  "/materials/search/:keyword",
  processedMealsManufacturingCostController.searchManufacturingMaterials,
);
router.post(
  "/products/bulk-tax",
  processedMealsManufacturingCostController.bulkUpdateManufacturedTaxPercentage
);
export default router;
