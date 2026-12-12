import express from "express";
import pizzaSellingPricesController from "../controllers/processedMealsSellingPricesController.js";
import pizzaSellingExecutionController from "../controllers/processedMealsSellingExecutionController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

router.use(authMiddleware);

router.get("/categories", pizzaSellingPricesController.getCategories);
router.get("/products", pizzaSellingPricesController.getProducts);
router.get("/costs", pizzaSellingPricesController.getProductCosts);
router.get("/margins", pizzaSellingPricesController.getMargins);
router.post("/margins", pizzaSellingPricesController.createMargins);
router.put("/margins/:id", pizzaSellingPricesController.updateMargin);
router.delete("/margins/:id", pizzaSellingPricesController.deleteMargin);
router.get("/history", pizzaSellingPricesController.getMarginHistory);

// تنفيذ بيع البيتزا في Controller منفصل.
router.get("/execute-sale/export", pizzaSellingExecutionController.exportExcel);

export default router;
