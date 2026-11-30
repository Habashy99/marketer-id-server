
import express from "express";
import ManufacturingCostController from "../controllers/manufacturingCostController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

router.use(authMiddleware);

/* Shared data */
router.get(
  "/shared-data",
  ManufacturingCostController.getSharedData,
);

/* Manufactured products */
router.get(
  "/products",
  ManufacturingCostController.getManufacturedProducts,
);

router.get(
  "/products/:id",
  ManufacturingCostController.getManufacturedProductById,
);

router.post(
  "/products",
  ManufacturingCostController.saveManufacturedProduct,
);

router.put(
  "/products/:id",
  ManufacturingCostController.saveManufacturedProduct,
);

router.delete(
  "/products/:id",
  ManufacturingCostController.deleteManufacturedProduct,
);

/* Retail product lookup */
router.get(
  "/product/:barcode",
  ManufacturingCostController.getProductByBarcode,
);

/* Retail materials search */
router.get(
  "/materials/search/:keyword",
  ManufacturingCostController.searchManufacturingMaterials,
);

export default router;
