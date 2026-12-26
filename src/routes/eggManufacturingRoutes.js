
import express from "express";
import authMiddleware from "../middlewares/auth.js";
import EggManufacturingController from "../controllers/eggManufacturingController.js";

const router = express.Router();

router.use(authMiddleware);

router.get("/products", EggManufacturingController.listProducts);

// البحث عن مكونات البيض الأساسية.
router.get(
  "/egg-product/:barcode",
  EggManufacturingController.getEggProduct,
);

// البحث عن المنتج الناتج من التصنيع.
router.get(
  "/manufactured-product/:barcode",
  EggManufacturingController.getManufacturedProduct,
);

router.post("/products", EggManufacturingController.saveProduct);
router.put("/products/:id", EggManufacturingController.updateProduct);
router.delete("/products/:id", EggManufacturingController.deleteProduct);

export default router;