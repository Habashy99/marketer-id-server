import express from "express";
import processedMealsSellingPricesController from "../controllers/processedMealsSellingPricesController.js";
import processedMealsSellingExecutionController from "../controllers/processedMealsSellingExecutionController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

router.use(authMiddleware);

router.get("/categories", processedMealsSellingPricesController.getCategories);
router.get("/products", processedMealsSellingPricesController.getProducts);
router.get("/costs", processedMealsSellingPricesController.getProductCosts);
router.get("/margins", processedMealsSellingPricesController.getMargins);
router.post("/margins", processedMealsSellingPricesController.createMargins);
router.put("/margins/:id", processedMealsSellingPricesController.updateMargin);
router.delete("/margins/:id", processedMealsSellingPricesController.deleteMargin);
router.get("/history", processedMealsSellingPricesController.getMarginHistory);

// تنفيذ بيع الالمنتجات المصنعه في Controller منفصل.
router.get("/execute-sale/export", processedMealsSellingExecutionController.exportExcel);

export default router;
