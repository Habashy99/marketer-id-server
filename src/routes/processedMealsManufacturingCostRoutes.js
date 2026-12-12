import express from "express";
import PizzaManufacturingCostController from "../controllers/processedMealsManufacturingCostController.js";
import PizzaDailyExchangeCostExportController from "../controllers/processedMealsDailyExchangeCostExportController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

router.use(authMiddleware);

/* Export pizza costs for selected exchange date */
router.get(
  "/daily-exchange-cost/export",
  PizzaDailyExchangeCostExportController.exportExcel,
);

/* Shared data */
router.get(
  "/shared-data",
  PizzaManufacturingCostController.getSharedData,
);

/* Pizza manufactured products */
router.get(
  "/products",
  PizzaManufacturingCostController.getManufacturedProducts,
);

router.get(
  "/products/:id",
  PizzaManufacturingCostController.getManufacturedProductById,
);

router.post(
  "/products",
  PizzaManufacturingCostController.saveManufacturedProduct,
);

router.put(
  "/products/:id",
  PizzaManufacturingCostController.saveManufacturedProduct,
);

router.delete(
  "/products/:id",
  PizzaManufacturingCostController.deleteManufacturedProduct,
);

/* Retail product lookup */
router.get(
  "/product/:barcode",
  PizzaManufacturingCostController.getProductByBarcode,
);

/* Retail materials search */
router.get(
  "/materials/search/:keyword",
  PizzaManufacturingCostController.searchManufacturingMaterials,
);

export default router;
