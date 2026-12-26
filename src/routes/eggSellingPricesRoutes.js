import express from "express";
import EggSellingPricesController from "../controllers/eggSellingPricesController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

router.use(authMiddleware);

router.get("/categories", EggSellingPricesController.getCategories);
router.get("/products", EggSellingPricesController.getProducts);
router.get("/costs", EggSellingPricesController.getProductCosts);
router.get("/margins", EggSellingPricesController.getMargins);
router.post("/margins", EggSellingPricesController.createMargins);
router.put("/margins/:id", EggSellingPricesController.updateMargin);
router.delete("/margins/:id", EggSellingPricesController.deleteMargin);
router.get("/history", EggSellingPricesController.getMarginHistory);

export default router;
